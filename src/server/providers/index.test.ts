import { afterEach, describe, expect, it, mock } from "bun:test";
import { createProviders, PageError } from "./index";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
type Respond = (...args: Parameters<typeof fetch>) => Promise<Response>;
const useFetch = (respond: Respond) => {
  const fetcher = mock(respond);
  globalThis.fetch = fetcher as unknown as typeof fetch;
  return fetcher;
};
const pages = () => createProviders({ FIRECRAWL_API_KEY: "test-key" }).pages;
const scraped = (data: object) => async () =>
  Response.json({ success: true, data });
const failure = (respond: Respond) => {
  useFetch(respond);
  return pages()
    .scrape("https://example.com/page")
    .then(
      () => {
        throw new Error("expected a failure");
      },
      (error: unknown) => {
        expect(error).toBeInstanceOf(PageError);
        const { reason, retryable, status, statusSource } = error as PageError;
        return { reason, retryable, status, statusSource };
      },
    );
};

describe("page provider", () => {
  it("sends the whole request in the format of Firecrawl", async () => {
    // The provider is created first: fetch must be looked up at request time.
    const provider = pages();
    const fetcher = useFetch(scraped({ markdown: "# Page" }));
    await provider.scrape("https://example.com/page");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe("https://api.firecrawl.dev/v2/scrape");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      Authorization: "Bearer test-key",
      "Content-Type": "application/json",
    });
    // Written by hand on purpose: a changed option must fail here.
    expect(JSON.parse(String(init?.body))).toEqual({
      url: "https://example.com/page",
      formats: ["markdown"],
      onlyMainContent: true,
    });
  });

  it("returns the content without Firecrawl's own field names", async () => {
    useFetch(
      scraped({
        markdown: "# Page",
        metadata: {
          title: "Title",
          description: null,
          ogImage: "/image.png",
          statusCode: 200,
          language: "en",
        },
      }),
    );
    expect(await pages().scrape("https://example.com/page")).toEqual({
      markdown: "# Page",
      title: "Title",
      description: null,
      image: "/image.png",
    });
    useFetch(scraped({ markdown: "# Page" }));
    expect(await pages().scrape("https://example.com/page")).toEqual({
      markdown: "# Page",
    });
  });

  it("is configured only with an API key and sends nothing without one", async () => {
    const fetcher = useFetch(scraped({ markdown: "# Page" }));
    expect(pages().configured).toBe(true);
    for (const key of [undefined, ""]) {
      const provider = createProviders({ FIRECRAWL_API_KEY: key }).pages;
      expect(provider.configured).toBe(false);
      await expect(
        provider.scrape("https://example.com/page"),
      ).rejects.toBeInstanceOf(PageError);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("says whether Firecrawl or the page answered with an error status", async () => {
    for (const [status, retryable] of [
      [400, false],
      [403, false],
      [404, false],
      [408, true],
      [429, true],
      [500, true],
      [503, true],
    ] as const) {
      expect(await failure(async () => new Response(null, { status }))).toEqual(
        {
          reason: "request_failed",
          retryable,
          status,
          statusSource: "firecrawl",
        },
      );
      expect(
        await failure(
          scraped({ markdown: "", metadata: { statusCode: status } }),
        ),
      ).toEqual({
        reason: status === 404 ? "page_not_found" : "page_unavailable",
        retryable,
        status,
        statusSource: "target_page",
      });
    }
    expect(
      await failure(scraped({ markdown: "", metadata: { statusCode: 410 } })),
    ).toEqual({
      reason: "page_not_found",
      retryable: false,
      status: 410,
      statusSource: "target_page",
    });
  });

  it("reports a failure without an answer or with an unreadable one without a status", async () => {
    const none = { status: undefined, statusSource: undefined };
    expect(
      await failure(async () => {
        throw new TypeError("connection failed");
      }),
    ).toEqual({ reason: "request_failed", retryable: true, ...none });
    expect(await failure(async () => new Response("<html>"))).toEqual({
      reason: "invalid_response",
      retryable: true,
      ...none,
    });
  });
});
