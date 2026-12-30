import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { R2Bucket } from "@cloudflare/workers-types";
import { useTestDatabase } from "../../../test/database";
import { getDb } from "../db/db";
import { firecrawlReservations, links, linkScrapes } from "../db/schema";
import { PageError } from "../providers";
import { classifyScrapeError, ScrapeError } from "./errors";
import { processScrape } from "./service";

const testDb = useTestDatabase();
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Runs one scrape and returns its only failure log. */
async function failedScrape(
  respond: () => Response,
  settings: Partial<Parameters<typeof processScrape>[1]> = {},
) {
  const db = getDb(testDb.database);
  const [link] = await db
    .insert(links)
    .values({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
    })
    .returning();
  await db
    .insert(linkScrapes)
    .values({ linkId: link.id, scrapeStatus: "pending", scrapeKey: "job" });
  const request = mock(async () => respond());
  globalThis.fetch = request as unknown as typeof fetch;
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    await processScrape(
      { linkId: link.id, userId: "user_a", key: "job" },
      {
        DB: testDb.database,
        SCRAPE_CONTENT: {} as R2Bucket,
        FIRECRAWL_API_KEY: "test",
        metadataFetch: Object.assign(async () => new Response(null), {
          preconnect: originalFetch.preconnect,
        }),
        ...settings,
      },
    );
    expect(spy).toHaveBeenCalledTimes(1);
    return { log: spy.mock.calls[0][0] as Record<string, unknown>, request };
  } finally {
    spy.mockRestore();
  }
}
const pageAnswer = (statusCode = 200) =>
  Response.json({
    success: true,
    data: { markdown: "# Page", metadata: { statusCode } },
  });

describe("scrape failure logs by source", () => {
  it("names Firecrawl as the source of its own error status", async () => {
    const { log } = await failedScrape(
      () => new Response(null, { status: 503 }),
    );
    expect(log).toMatchObject({
      phase: "provider_request",
      reason: "request_failed",
      message: "The Firecrawl request failed or returned an error status.",
      statusSource: "firecrawl",
      httpStatus: 503,
    });
  });

  it("names the target page as the source of an error status in the answer", async () => {
    const { log } = await failedScrape(() => pageAnswer(503));
    expect(log).toMatchObject({
      phase: "provider_request",
      reason: "page_unavailable",
      message: "The target page returned an error status.",
      statusSource: "target_page",
      httpStatus: 503,
    });
  });

  for (const [name, settings] of [
    ["a missing key", { FIRECRAWL_API_KEY: "" }],
    ["a malformed limit", { FIRECRAWL_MAX_CONCURRENCY: "" }],
  ] as const) {
    it(`explains ${name} without a reservation or request`, async () => {
      const { log, request } = await failedScrape(() => pageAnswer(), settings);
      expect(log).toMatchObject({
        phase: "configuration",
        reason: "configuration_error",
        retryable: false,
        message:
          "The page provider's credentials or request limits are not configured correctly.",
      });
      expect(log.statusSource).toBeUndefined();
      expect(request).not.toHaveBeenCalled();
      expect(
        await getDb(testDb.database).select().from(firecrawlReservations),
      ).toHaveLength(0);
    });
  }

  it("names the phase when the database cannot reserve capacity", async () => {
    await testDb.database.prepare("DROP TABLE firecrawl_reservations").run();
    const { log, request } = await failedScrape(() => pageAnswer());
    expect(log).toMatchObject({
      phase: "provider_quota",
      reason: "internal_error",
      retryable: true,
      message: "Reserving page provider capacity in the database failed.",
    });
    expect(request).not.toHaveBeenCalled();
  });
});

describe("scrape failure classification", () => {
  it("keeps the details of the page provider", () => {
    const details = {
      status: 429,
      statusSource: "firecrawl",
      retryAfterSeconds: 900,
    } as const;
    expect(
      classifyScrapeError(
        new PageError("request_failed", true, details),
        "provider_request",
      ),
    ).toEqual({
      reason: "request_failed",
      retryable: true,
      message: "The Firecrawl request failed or returned an error status.",
      ...details,
    });
  });

  it("keeps the reason and retry of scraping's own failures", () => {
    for (const [reason, message] of [
      ["unsafe_redirect", "The page redirected to a non-public URL."],
      ["metadata_page_not_found", "The target page was not found or is gone."],
      [
        "metadata_fetch_failed",
        "Fetching page metadata or following redirects failed.",
      ],
    ] as const)
      for (const retryable of [true, false])
        expect(
          classifyScrapeError(
            new ScrapeError(reason, retryable),
            "metadata_fetch",
          ),
        ).toEqual({ reason, retryable, message });
  });

  it("stores an unknown failure as internal_error without its text", () => {
    expect(
      classifyScrapeError(new TypeError("unknown secret"), "content_storage"),
    ).toEqual({
      reason: "internal_error",
      retryable: true,
      message: "Saving scraped content or its cleanup record failed.",
    });
  });
});
