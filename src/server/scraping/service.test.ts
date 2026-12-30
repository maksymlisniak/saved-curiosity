import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { R2Bucket } from "@cloudflare/workers-types";
import { eq } from "drizzle-orm";
import { useTestDatabase } from "../../../test/database";
import { getDb } from "../db/db";
import {
  firecrawlReservations,
  links,
  linkScrapes,
  scrapeCleanup,
} from "../db/schema";
import {
  cleanupScrapeObjects,
  processScrape as processScrapeImplementation,
  recoverPendingScrapes,
} from "./service";
import worker from "../index";
import type { MessageBatch } from "@cloudflare/workers-types";
import type { AppEnv } from "../middlewares/auth";
import type { ScrapeJob } from "./service";

const testDb = useTestDatabase();
async function createLink(
  input: typeof links.$inferInsert & Partial<typeof linkScrapes.$inferInsert>,
) {
  const {
    scrapeStatus,
    scrapeKey,
    scrapeLease,
    scrapeLeaseUntil,
    scrapeContentKey,
    ...value
  } = input;
  const db = getDb(testDb.database);
  const [link] = await db.insert(links).values(value).returning();
  await db.insert(linkScrapes).values({
    linkId: link.id,
    scrapeStatus,
    scrapeKey,
    scrapeLease,
    scrapeLeaseUntil,
    scrapeContentKey,
  });
  return link;
}
const metadataFetch = Object.assign(
  async () => new Response(null, { status: 200 }),
  { preconnect: globalThis.fetch.preconnect },
);
const processScrape = (
  job: Parameters<typeof processScrapeImplementation>[0],
  env: Parameters<typeof processScrapeImplementation>[1],
) => processScrapeImplementation(job, { ...env, metadataFetch });
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("scrape processing", () => {
  for (const change of ["delete", "replace lease"] as const) {
    it(`does not start Firecrawl when ${change} occurs during metadata fetch`, async () => {
      const db = getDb(testDb.database);
      const link = await createLink({
        userId: "user_a",
        url: "https://example.com",
        title: "Example",
        host: "example.com",
        scrapeStatus: "pending",
        scrapeKey: "scrapes/test.md",
      });
      const provider = mock(async () => new Response(null, { status: 500 }));
      globalThis.fetch = provider as unknown as typeof fetch;
      const fetchMetadata = Object.assign(
        async () => {
          if (change === "delete")
            await db.delete(links).where(eq(links.id, link.id));
          else
            await db
              .update(linkScrapes)
              .set({ scrapeLease: "new-owner" })
              .where(eq(linkScrapes.linkId, link.id));
          return new Response(null, { status: 200 });
        },
        { preconnect: originalFetch.preconnect },
      );

      await processScrapeImplementation(
        { linkId: link.id, userId: "user_a", key: "scrapes/test.md" },
        {
          DB: testDb.database,
          SCRAPE_CONTENT: {} as R2Bucket,
          FIRECRAWL_API_KEY: "test",
          metadataFetch: fetchMetadata,
        },
      );
      expect(provider).not.toHaveBeenCalled();
      const stored = await db.select().from(links).where(eq(links.id, link.id));
      expect(stored).toHaveLength(change === "delete" ? 0 : 1);
    });
  }
  it("sends Firecrawl the address after redirects", async () => {
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com/start",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
    });
    const sent: unknown[] = [];
    const fetcher = async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)).url);
      return new Response(null, { status: 503 });
    };
    globalThis.fetch = fetcher as unknown as typeof fetch;
    const redirect = Object.assign(
      async (input: Parameters<typeof fetch>[0]) =>
        String(input) === "https://example.com/start"
          ? new Response(null, {
              status: 302,
              headers: { Location: "https://www.example.com/final" },
            })
          : new Response(null, { status: 200 }),
      { preconnect: originalFetch.preconnect },
    );
    await processScrapeImplementation(
      { linkId: link.id, userId: "user_a", key: "scrapes/test.md" },
      {
        DB: testDb.database,
        SCRAPE_CONTENT: {} as R2Bucket,
        FIRECRAWL_API_KEY: "test",
        metadataFetch: redirect,
      },
    );
    expect(sent).toEqual(["https://www.example.com/final"]);
  });
  it("recovers pending jobs from D1 after an enqueue failure", async () => {
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
    });
    const send = mock(async () => {});
    await recoverPendingScrapes({
      DB: testDb.database,
      SCRAPE_QUEUE: { send },
    });
    expect(send).toHaveBeenCalledWith({
      linkId: link.id,
      userId: "user_a",
      key: "scrapes/test.md",
    });
  });
  it("automatically recovers transient failures after the retry delay", async () => {
    const db = getDb(testDb.database);
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
    });
    const fetcher = mock(async () => new Response(null, { status: 429 }));
    globalThis.fetch = fetcher as unknown as typeof fetch;
    const ack = mock(() => {}),
      retry = mock(() => {});
    const job = { linkId: link.id, userId: "user_a", key: "scrapes/test.md" };
    const env = {
      DB: testDb.database,
      SCRAPE_CONTENT: {} as R2Bucket,
      FIRECRAWL_API_KEY: "test",
    } as AppEnv["Bindings"];
    const batch = {
      messages: [{ body: job, attempts: 4, ack, retry }],
    } as unknown as MessageBatch<ScrapeJob>;
    await worker.queue(batch, { ...env, metadataFetch } as AppEnv["Bindings"]);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    const stored = await db
      .select()
      .from(linkScrapes)
      .where(eq(linkScrapes.linkId, link.id))
      .get();
    expect(stored).toMatchObject({
      scrapeStatus: "pending",
      scrapeAttempts: 1,
      scrapedAt: null,
    });
    expect(stored!.scrapeRetryAt!).toBeGreaterThan(
      Math.floor(Date.now() / 1000),
    );
    const send = mock(async () => {});
    await recoverPendingScrapes({
      DB: testDb.database,
      SCRAPE_QUEUE: { send },
    });
    await worker.queue(batch, { ...env, metadataFetch } as AppEnv["Bindings"]);
    expect(send).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await db
      .update(linkScrapes)
      .set({ scrapeRetryAt: 0 })
      .where(eq(linkScrapes.linkId, link.id));
    await recoverPendingScrapes({
      DB: testDb.database,
      SCRAPE_QUEUE: { send },
    });
    expect(send).toHaveBeenCalledWith(job);
    globalThis.fetch = mock(async () =>
      Response.json({ success: true, data: { markdown: "# Page" } }),
    ) as unknown as typeof fetch;
    env.SCRAPE_CONTENT = { put: mock(async () => null) } as unknown as R2Bucket;
    await worker.queue(batch, { ...env, metadataFetch } as AppEnv["Bindings"]);
    expect(
      await db
        .select()
        .from(linkScrapes)
        .where(eq(linkScrapes.linkId, link.id))
        .get(),
    ).toMatchObject({ scrapeStatus: "complete", scrapeRetryAt: null });
  });

  it("increases retry delays and caps them at six hours", async () => {
    const db = getDb(testDb.database);
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
    });
    globalThis.fetch = mock(
      async () => new Response(null, { status: 503 }),
    ) as unknown as typeof fetch;
    const env = {
      DB: testDb.database,
      SCRAPE_CONTENT: {} as R2Bucket,
      FIRECRAWL_API_KEY: "test",
    };
    const job = { linkId: link.id, userId: "user_a", key: "scrapes/test.md" };
    for (const [attempts, delay] of [
      [0, 60],
      [1, 120],
      [3, 480],
    ] as const) {
      await db
        .update(linkScrapes)
        .set({ scrapeAttempts: attempts, scrapeRetryAt: 0 })
        .where(eq(linkScrapes.linkId, link.id));
      const before = Math.floor(Date.now() / 1000);
      await processScrape(job, env);
      const after = Math.floor(Date.now() / 1000);
      const stored = await db
        .select()
        .from(linkScrapes)
        .where(eq(linkScrapes.linkId, link.id))
        .get();
      expect(stored!.scrapeRetryAt!).toBeGreaterThanOrEqual(before + delay);
      expect(stored!.scrapeRetryAt!).toBeLessThan(after + delay * 2);
    }
  });

  it("recovers an abandoned lease after it expires", async () => {
    const db = getDb(testDb.database);
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
      scrapeLease: "abandoned",
      scrapeLeaseUntil: Math.floor(Date.now() / 1000) + 60,
    });
    const send = mock(async () => {});
    await recoverPendingScrapes({
      DB: testDb.database,
      SCRAPE_QUEUE: { send },
    });
    expect(send).not.toHaveBeenCalled();
    await db
      .update(linkScrapes)
      .set({ scrapeLeaseUntil: 0 })
      .where(eq(linkScrapes.linkId, link.id));
    await recoverPendingScrapes({
      DB: testDb.database,
      SCRAPE_QUEUE: { send },
    });
    expect(send).toHaveBeenCalledWith({
      linkId: link.id,
      userId: "user_a",
      key: "scrapes/test.md",
    });
  });

  it("asks the queue to retry if D1 cannot claim a job", async () => {
    const ack = mock(() => {}),
      retry = mock(() => {});
    const db = new Proxy(testDb.database, {
      get(target, prop) {
        if (prop === "prepare")
          return () => {
            throw new Error("D1 unavailable");
          };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const env = {
      DB: db,
      SCRAPE_CONTENT: {} as R2Bucket,
      FIRECRAWL_API_KEY: "test",
    } as AppEnv["Bindings"];
    const batch = {
      messages: [
        {
          body: { linkId: 1, userId: "user_a", key: "scrapes/test.md" },
          attempts: 1,
          ack,
          retry,
        },
      ],
    } as unknown as MessageBatch<ScrapeJob>;
    await worker.queue(batch, { ...env, metadataFetch } as AppEnv["Bindings"]);
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 60 });
  });

  it("recovers after D1 fails to persist the result and the lease expires", async () => {
    const db = getDb(testDb.database);
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
    });
    let updates = 0;
    const unavailable = new Proxy(testDb.database, {
      get(target, prop) {
        if (prop === "prepare")
          return (query: string) => {
            if (query.startsWith('update "link_scrapes"') && ++updates === 2)
              throw new Error("D1 unavailable");
            return target.prepare(query);
          };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    globalThis.fetch = mock(
      async () => new Response(null, { status: 503 }),
    ) as unknown as typeof fetch;
    const ack = mock(() => {}),
      retry = mock(() => {});
    const job = { linkId: link.id, userId: "user_a", key: "scrapes/test.md" };
    const env = {
      DB: unavailable,
      SCRAPE_CONTENT: {} as R2Bucket,
      FIRECRAWL_API_KEY: "test",
    } as AppEnv["Bindings"];
    const batch = {
      messages: [{ body: job, attempts: 1, ack, retry }],
    } as unknown as MessageBatch<ScrapeJob>;
    await worker.queue(batch, { ...env, metadataFetch } as AppEnv["Bindings"]);
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalled();
    expect(
      (
        await db
          .select()
          .from(linkScrapes)
          .where(eq(linkScrapes.linkId, link.id))
          .get()
      )?.scrapeLease,
    ).toBeTruthy();
    await db
      .update(linkScrapes)
      .set({ scrapeLeaseUntil: 0 })
      .where(eq(linkScrapes.linkId, link.id));
    const send = mock(async () => {});
    await recoverPendingScrapes({
      DB: testDb.database,
      SCRAPE_QUEUE: { send },
    });
    expect(send).toHaveBeenCalledWith(job);
    globalThis.fetch = mock(async () =>
      Response.json({ success: true, data: { markdown: "# Page" } }),
    ) as unknown as typeof fetch;
    await processScrape(job, {
      DB: testDb.database,
      SCRAPE_CONTENT: { put: mock(async () => null) } as unknown as R2Bucket,
      FIRECRAWL_API_KEY: "test",
    });
    expect(
      (
        await db
          .select()
          .from(linkScrapes)
          .where(eq(linkScrapes.linkId, link.id))
          .get()
      )?.scrapeStatus,
    ).toBe("complete");
  });

  it("cleans up content when a link is deleted during the R2 write", async () => {
    const db = getDb(testDb.database);
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
    });
    const remove = mock(async () => {});
    const bucket = {
      put: mock(async () => {
        await db.delete(links).where(eq(links.id, link.id));
        return null;
      }),
      delete: remove,
    } as unknown as R2Bucket;
    globalThis.fetch = mock(async () =>
      Response.json({ success: true, data: { markdown: "# Page" } }),
    ) as unknown as typeof fetch;
    await processScrape(
      { linkId: link.id, userId: "user_a", key: "scrapes/test.md" },
      {
        DB: testDb.database,
        SCRAPE_CONTENT: bucket,
        FIRECRAWL_API_KEY: "test",
      },
    );
    expect(await db.select().from(scrapeCleanup)).toHaveLength(1);
    await db.update(scrapeCleanup).set({ notBefore: 0 });
    await cleanupScrapeObjects({ DB: testDb.database, SCRAPE_CONTENT: bucket });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await db.select().from(scrapeCleanup)).toHaveLength(0);
  });

  it("limits simultaneous Firecrawl requests across jobs", async () => {
    const first = await createLink({
      userId: "user_a",
      url: "https://example.com/1",
      title: "One",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "one",
    });
    const second = await createLink({
      userId: "user_a",
      url: "https://example.com/2",
      title: "Two",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "two",
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetcher = mock(async () => {
      await gate;
      return Response.json({ success: true, data: { markdown: "# Page" } });
    });
    globalThis.fetch = fetcher as unknown as typeof fetch;
    const env = {
      DB: testDb.database,
      SCRAPE_CONTENT: { put: mock(async () => null) } as unknown as R2Bucket,
      FIRECRAWL_API_KEY: "test",
      FIRECRAWL_MAX_CONCURRENCY: "1",
    };
    const task = processScrape(
      { linkId: first.id, userId: "user_a", key: "one" },
      env,
    );
    while (fetcher.mock.calls.length === 0)
      await new Promise((resolve) => setTimeout(resolve, 5));
    await processScrape(
      { linkId: second.id, userId: "user_a", key: "two" },
      env,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    const state = await getDb(testDb.database)
      .select()
      .from(linkScrapes)
      .where(eq(linkScrapes.linkId, second.id))
      .get();
    expect(state).toMatchObject({ scrapeStatus: "pending", scrapeAttempts: 0 });
    expect(state!.scrapeRetryAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    release();
    await task;
  });

  it("defers requests when the configured minute limit is reached", async () => {
    const env = {
      DB: testDb.database,
      SCRAPE_CONTENT: { put: mock(async () => null) } as unknown as R2Bucket,
      FIRECRAWL_API_KEY: "test",
      FIRECRAWL_REQUESTS_PER_MINUTE: "1",
    };
    const first = await createLink({
      userId: "user_a",
      url: "https://example.com/1",
      title: "One",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "one",
    });
    const second = await createLink({
      userId: "user_a",
      url: "https://example.com/2",
      title: "Two",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "two",
    });
    const fetcher = mock(async () =>
      Response.json({ success: true, data: { markdown: "# Page" } }),
    );
    globalThis.fetch = fetcher as unknown as typeof fetch;
    await processScrape(
      { linkId: first.id, userId: "user_a", key: "one" },
      env,
    );
    await processScrape(
      { linkId: second.id, userId: "user_a", key: "two" },
      env,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(
      await getDb(testDb.database)
        .select()
        .from(linkScrapes)
        .where(eq(linkScrapes.linkId, second.id))
        .get(),
    ).toMatchObject({ scrapeStatus: "pending", scrapeAttempts: 0 });
  });

  it("stops retrying permanent failures", async () => {
    const db = getDb(testDb.database);
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
    });
    globalThis.fetch = mock(
      async () => new Response(null, { status: 403 }),
    ) as unknown as typeof fetch;
    const job = { linkId: link.id, userId: "user_a", key: "scrapes/test.md" };
    await processScrape(job, {
      DB: testDb.database,
      SCRAPE_CONTENT: {} as R2Bucket,
      FIRECRAWL_API_KEY: "test",
    });
    expect(
      await db
        .select()
        .from(linkScrapes)
        .where(eq(linkScrapes.linkId, link.id))
        .get(),
    ).toMatchObject({ scrapeStatus: "failed", scrapeRetryAt: null });
    const send = mock(async () => {});
    await recoverPendingScrapes({
      DB: testDb.database,
      SCRAPE_QUEUE: { send },
    });
    expect(send).not.toHaveBeenCalled();
  });
  it("stores markdown in R2 and metadata in D1", async () => {
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "example.com",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
    });
    const put = mock(async () => null);
    const bucket = { put, delete: mock(async () => {}) } as unknown as R2Bucket;
    globalThis.fetch = mock(async () =>
      Response.json({
        success: true,
        data: {
          markdown: "# Page",
          metadata: { title: "Page", description: "Summary" },
        },
      }),
    ) as unknown as typeof fetch;
    const before = Math.floor(Date.now() / 1000) * 1000;
    await processScrape(
      { linkId: link.id, userId: "user_a", key: "scrapes/test.md" },
      {
        DB: testDb.database,
        SCRAPE_CONTENT: bucket,
        FIRECRAWL_API_KEY: "test",
      },
    );
    const after = Date.now();
    const saved = await getDb(testDb.database)
      .select()
      .from(linkScrapes)
      .where(eq(linkScrapes.linkId, link.id))
      .get();
    expect(saved?.scrapedAt).toBeInstanceOf(Date);
    expect(saved!.scrapedAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(saved!.scrapedAt!.getTime()).toBeLessThanOrEqual(after);
    expect(put).toHaveBeenCalledWith(
      expect.stringMatching(/^scrapes\/test\.md\//),
      "# Page",
      { httpMetadata: { contentType: "text/markdown; charset=utf-8" } },
    );
    expect(
      await getDb(testDb.database)
        .select()
        .from(links)
        .where(eq(links.id, link.id))
        .get(),
    ).toMatchObject({ title: "Page", description: "Summary" });
    expect(
      await getDb(testDb.database)
        .select()
        .from(linkScrapes)
        .where(eq(linkScrapes.linkId, link.id))
        .get(),
    ).toMatchObject({ scrapeStatus: "complete" });
    await processScrape(
      { linkId: link.id, userId: "user_a", key: "scrapes/test.md" },
      {
        DB: testDb.database,
        SCRAPE_CONTENT: bucket,
        FIRECRAWL_API_KEY: "test",
      },
    );
    expect(put).toHaveBeenCalledTimes(1);
    expect(
      await getDb(testDb.database).select().from(scrapeCleanup),
    ).toHaveLength(0);
  });

  it("does not process simultaneous deliveries of the same job twice", async () => {
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
    });
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let duplicate!: () => void;
    const duplicated = new Promise<void>((resolve) => {
      duplicate = resolve;
    });
    const fetcher = mock(async () => {
      if (fetcher.mock.calls.length > 1) duplicate();
      await wait;
      return Response.json({ success: true, data: { markdown: "# Page" } });
    });
    globalThis.fetch = fetcher as unknown as typeof fetch;
    const put = mock(async () => null);
    const env = {
      DB: testDb.database,
      SCRAPE_CONTENT: { put } as unknown as R2Bucket,
      FIRECRAWL_API_KEY: "test",
    };
    const job = { linkId: link.id, userId: "user_a", key: "scrapes/test.md" };
    const first = processScrape(job, env);
    while (fetcher.mock.calls.length === 0)
      await new Promise((resolve) => setTimeout(resolve, 5));
    const second = processScrape(job, env);
    await Promise.race([second, duplicated]);
    const callsBeforeRelease = fetcher.mock.calls.length;
    release();
    await Promise.all([first, second]);
    expect(callsBeforeRelease).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("removes old cleanup records for files still referenced by links", async () => {
    const db = getDb(testDb.database);
    await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
      scrapeContentKey: "active",
    });
    await db.insert(scrapeCleanup).values({ key: "active", notBefore: 0 });
    const remove = mock(async () => {});
    await cleanupScrapeObjects({
      DB: testDb.database,
      SCRAPE_CONTENT: { delete: remove } as unknown as R2Bucket,
    });
    expect(remove).not.toHaveBeenCalled();
    expect(await db.select().from(scrapeCleanup)).toHaveLength(0);
  });

  it("keeps failed R2 cleanup for another attempt", async () => {
    const db = getDb(testDb.database);
    await db.insert(scrapeCleanup).values({ key: "orphan", notBefore: 0 });
    const remove = mock(async () => {
      throw new Error("R2 unavailable");
    });
    const bucket = { delete: remove } as unknown as R2Bucket;
    await expect(
      cleanupScrapeObjects({ DB: testDb.database, SCRAPE_CONTENT: bucket }),
    ).rejects.toThrow();
    expect(await db.select().from(scrapeCleanup)).toHaveLength(1);
    await cleanupScrapeObjects({
      DB: testDb.database,
      SCRAPE_CONTENT: { delete: async () => {} } as unknown as R2Bucket,
    });
    expect(await db.select().from(scrapeCleanup)).toHaveLength(0);
  });

  it("ignores a job for another user or a deleted link", async () => {
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
    });
    const put = mock(async () => null);
    const bucket = { put, delete: mock(async () => {}) } as unknown as R2Bucket;
    const fetcher = mock(async () =>
      Response.json({ success: true, data: { markdown: "# Page" } }),
    );
    globalThis.fetch = fetcher as unknown as typeof fetch;
    const env = {
      DB: testDb.database,
      SCRAPE_CONTENT: bucket,
      FIRECRAWL_API_KEY: "test",
    };
    await processScrape(
      { linkId: link.id, userId: "user_b", key: "scrapes/test.md" },
      env,
    );
    await getDb(testDb.database).delete(links).where(eq(links.id, link.id));
    await processScrape(
      { linkId: link.id, userId: "user_a", key: "scrapes/test.md" },
      env,
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("removes a newly written object if the link was deleted during scraping", async () => {
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
    });
    const remove = mock(async () => {});
    const bucket = {
      put: mock(async () => null),
      delete: remove,
    } as unknown as R2Bucket;
    globalThis.fetch = mock(async () => {
      await getDb(testDb.database).delete(links).where(eq(links.id, link.id));
      return Response.json({ success: true, data: { markdown: "# Page" } });
    }) as unknown as typeof fetch;
    await processScrape(
      { linkId: link.id, userId: "user_a", key: "scrapes/test.md" },
      {
        DB: testDb.database,
        SCRAPE_CONTENT: bucket,
        FIRECRAWL_API_KEY: "test",
      },
    );
    await getDb(testDb.database).update(scrapeCleanup).set({ notBefore: 0 });
    await cleanupScrapeObjects({ DB: testDb.database, SCRAPE_CONTENT: bucket });
    expect(remove).toHaveBeenCalledWith(
      expect.stringMatching(/^scrapes\/test\.md\//),
    );
  });
});

describe("scrape retry policy", () => {
  it("honors Retry-After and keeps retrying temporary failures at a bounded rate", async () => {
    const db = getDb(testDb.database);
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "scrapes/test.md",
    });
    globalThis.fetch = mock(
      async () =>
        new Response(null, { status: 429, headers: { "Retry-After": "900" } }),
    ) as unknown as typeof fetch;
    const env = {
      DB: testDb.database,
      SCRAPE_CONTENT: {} as R2Bucket,
      FIRECRAWL_API_KEY: "test",
    };
    const job = { linkId: link.id, userId: "user_a", key: "scrapes/test.md" };
    const before = Math.floor(Date.now() / 1000);
    await processScrape(job, env);
    let state = await db
      .select()
      .from(linkScrapes)
      .where(eq(linkScrapes.linkId, link.id))
      .get();
    expect(state).toMatchObject({
      scrapeStatus: "pending",
      scrapeAttempts: 1,
      scrapeError: "request_failed:429",
    });
    expect(state!.scrapeRetryAt!).toBeGreaterThanOrEqual(before + 900);
    await db
      .update(linkScrapes)
      .set({ scrapeAttempts: 4, scrapeRetryAt: 0 })
      .where(eq(linkScrapes.linkId, link.id));
    await processScrape(job, env);
    state = await db
      .select()
      .from(linkScrapes)
      .where(eq(linkScrapes.linkId, link.id))
      .get();
    expect(state).toMatchObject({
      scrapeStatus: "pending",
      scrapeAttempts: 5,
    });
    expect(state!.scrapeRetryAt!).toBeGreaterThanOrEqual(before + 21600);
  });
});

describe("scrape failure logs", () => {
  it("identifies provider rate limiting and the saved retry without exposing private data", async () => {
    const db = getDb(testDb.database);
    const link = await createLink({
      userId: "private-user",
      url: "https://example.com/private-path",
      title: "Example",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "private-key",
    });
    globalThis.fetch = mock(
      async () =>
        new Response("private provider body", {
          status: 429,
          headers: { "Retry-After": "900" },
        }),
    ) as unknown as typeof fetch;
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      await processScrape(
        { linkId: link.id, userId: "private-user", key: "private-key" },
        {
          DB: testDb.database,
          SCRAPE_CONTENT: {} as R2Bucket,
          FIRECRAWL_API_KEY: "private-secret",
        },
      );
      const log = spy.mock.calls[0][0] as Record<string, unknown>;
      expect(log).toMatchObject({
        event: "scrape_processing_failed",
        linkId: link.id,
        phase: "provider_request",
        statusSource: "firecrawl",
        httpStatus: 429,
        attempt: 1,
        maxAttempts: null,
        retryable: true,
        stateUpdated: true,
      });
      const state = await db
        .select()
        .from(linkScrapes)
        .where(eq(linkScrapes.linkId, link.id))
        .get();
      expect(log.retryAt).toBe(
        new Date(state!.scrapeRetryAt! * 1000).toISOString(),
      );
      expect(log.retryDelaySeconds as number).toBeGreaterThanOrEqual(900);
      expect(JSON.stringify(log)).not.toContain("private");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("background metadata failure", () => {
  it("keeps the saved link and rejects an unsafe redirect without calling Firecrawl", async () => {
    const db = getDb(testDb.database);
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com/start",
      title: "example.com",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "job",
    });
    const providerFetch = mock(async () => new Response(null, { status: 500 }));
    globalThis.fetch = providerFetch as unknown as typeof fetch;
    const unsafe = Object.assign(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/private" },
        }),
      { preconnect: globalThis.fetch.preconnect },
    );
    await processScrapeImplementation(
      { linkId: link.id, userId: "user_a", key: "job" },
      {
        DB: testDb.database,
        SCRAPE_CONTENT: {} as R2Bucket,
        FIRECRAWL_API_KEY: "test",
        metadataFetch: unsafe,
      },
    );
    expect(providerFetch).not.toHaveBeenCalled();
    expect(
      await db.select().from(links).where(eq(links.id, link.id)).get(),
    ).toMatchObject({ url: "https://example.com/start", title: "example.com" });
    expect(
      await db
        .select()
        .from(linkScrapes)
        .where(eq(linkScrapes.linkId, link.id))
        .get(),
    ).toMatchObject({ scrapeStatus: "failed", scrapeError: "unsafe_redirect" });
  });
  it("keeps the link and schedules a retry when metadata fetch fails", async () => {
    const db = getDb(testDb.database);
    const link = await createLink({
      userId: "user_a",
      url: "https://example.com/offline",
      title: "example.com",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: "job",
    });
    const offline = Object.assign(
      async () => {
        throw new Error("offline");
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    await processScrapeImplementation(
      { linkId: link.id, userId: "user_a", key: "job" },
      {
        DB: testDb.database,
        SCRAPE_CONTENT: {} as R2Bucket,
        FIRECRAWL_API_KEY: "test",
        metadataFetch: offline,
      },
    );
    expect(
      await db.select().from(links).where(eq(links.id, link.id)).get(),
    ).toMatchObject({ url: "https://example.com/offline" });
    const scrape = await db
      .select()
      .from(linkScrapes)
      .where(eq(linkScrapes.linkId, link.id))
      .get();
    expect(scrape).toMatchObject({
      scrapeStatus: "pending",
      scrapeAttempts: 1,
      scrapeError: "metadata_fetch_failed",
    });
    expect(scrape!.scrapeRetryAt!).toBeGreaterThan(
      Math.floor(Date.now() / 1000),
    );
  });
});

describe("scrape ownership and limits", () => {
  const key = "scrapes/test.md";
  const createPendingLink = () =>
    createLink({
      userId: "user_a",
      url: "https://example.com",
      title: "Original title",
      description: "Original description",
      image: "https://example.com/original.png",
      host: "example.com",
      scrapeStatus: "pending",
      scrapeKey: key,
    });
  const getJob = (linkId: number) =>
    getDb(testDb.database)
      .select()
      .from(linkScrapes)
      .where(eq(linkScrapes.linkId, linkId))
      .get();
  const pageResponse = () =>
    Response.json({
      success: true,
      data: {
        markdown: "# Page",
        metadata: {
          title: "New title",
          description: "New description",
          ogImage: "https://example.com/new.png",
        },
      },
    });
  // Keeps objects like R2 does, so a test can check what is left.
  const memoryBucket = (onPut: () => Promise<void> = async () => {}) => {
    const objects = new Map<string, string>();
    const bucket = {
      put: async (name: string, value: string) => {
        objects.set(name, value);
        await onPut();
        return null;
      },
      delete: async (name: string) => {
        objects.delete(name);
      },
    } as unknown as R2Bucket;
    return { objects, bucket };
  };

  for (const outcome of ["success", "failure"] as const) {
    it(`leaves the job and page details unchanged when a replaced worker ends with ${outcome}`, async () => {
      const db = getDb(testDb.database);
      const link = await createPendingLink();
      let replaced: Awaited<ReturnType<typeof getJob>>;
      globalThis.fetch = mock(async () => {
        await db
          .update(linkScrapes)
          .set({
            scrapeLease: "new-owner",
            scrapeLeaseUntil: Math.floor(Date.now() / 1000) + 120,
          })
          .where(eq(linkScrapes.linkId, link.id));
        replaced = await getJob(link.id);
        return outcome === "success"
          ? pageResponse()
          : new Response(null, { status: 503 });
      }) as unknown as typeof fetch;
      await processScrape(
        { linkId: link.id, userId: "user_a", key },
        {
          DB: testDb.database,
          SCRAPE_CONTENT: memoryBucket().bucket,
          FIRECRAWL_API_KEY: "test",
        },
      );
      expect(replaced).toMatchObject({ scrapeLease: "new-owner" });
      expect(await getJob(link.id)).toEqual(replaced);
      expect(
        await db.select().from(links).where(eq(links.id, link.id)).get(),
      ).toEqual(link);
    });
  }

  it("keeps the page details of a new owner that completed first", async () => {
    const db = getDb(testDb.database);
    const link = await createPendingLink();
    const getLink = () =>
      db.select().from(links).where(eq(links.id, link.id)).get();
    let completedJob: Awaited<ReturnType<typeof getJob>>;
    let completedLink: Awaited<ReturnType<typeof getLink>>;
    globalThis.fetch = mock(async () => {
      await db
        .update(linkScrapes)
        .set({
          scrapeStatus: "complete",
          scrapeContentKey: `${key}/new-owner`,
          scrapeLease: null,
          scrapeLeaseUntil: null,
        })
        .where(eq(linkScrapes.linkId, link.id));
      await db
        .update(links)
        .set({ title: "New owner's title" })
        .where(eq(links.id, link.id));
      completedJob = await getJob(link.id);
      completedLink = await getLink();
      return pageResponse();
    }) as unknown as typeof fetch;
    await processScrape(
      { linkId: link.id, userId: "user_a", key },
      {
        DB: testDb.database,
        SCRAPE_CONTENT: memoryBucket().bucket,
        FIRECRAWL_API_KEY: "test",
      },
    );
    expect(completedLink).toMatchObject({ title: "New owner's title" });
    expect(await getLink()).toEqual(completedLink);
    expect(await getJob(link.id)).toEqual(completedJob);
  });

  it("records content for cleanup before writing it to R2", async () => {
    const link = await createPendingLink();
    globalThis.fetch = mock(async () =>
      pageResponse(),
    ) as unknown as typeof fetch;
    // Checked after the call: processScrape would catch an error thrown here.
    let recorded: string[] = [];
    let written: string[] = [];
    const { objects, bucket } = memoryBucket(async () => {
      written = [...objects.keys()];
      recorded = (
        await getDb(testDb.database).select().from(scrapeCleanup)
      ).map((record) => record.key);
    });
    await processScrape(
      { linkId: link.id, userId: "user_a", key },
      {
        DB: testDb.database,
        SCRAPE_CONTENT: bucket,
        FIRECRAWL_API_KEY: "test",
      },
    );
    expect(written).toHaveLength(1);
    expect(recorded).toEqual(written);
  });

  it("keeps new content when cleanup runs between the R2 write and the D1 save", async () => {
    const db = getDb(testDb.database);
    const link = await createPendingLink();
    globalThis.fetch = mock(async () =>
      pageResponse(),
    ) as unknown as typeof fetch;
    let time = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => time);
    let cleanups = 0;
    const { objects, bucket } = memoryBucket(async () => {
      // The worker may still hold its lease this long after the write.
      time += 119_000;
      await cleanupScrapeObjects({
        DB: testDb.database,
        SCRAPE_CONTENT: bucket,
      });
      cleanups++;
    });
    try {
      await processScrape(
        { linkId: link.id, userId: "user_a", key },
        {
          DB: testDb.database,
          SCRAPE_CONTENT: bucket,
          FIRECRAWL_API_KEY: "test",
        },
      );
    } finally {
      clock.mockRestore();
    }
    expect(cleanups).toBe(1);
    const job = await getJob(link.id);
    expect(job).toMatchObject({ scrapeStatus: "complete" });
    expect([...objects.keys()]).toEqual([job!.scrapeContentKey!]);
    expect(await db.select().from(scrapeCleanup)).toHaveLength(0);
  });

  it("does not clean up an object before its time", async () => {
    const db = getDb(testDb.database);
    const { objects, bucket } = memoryBucket();
    objects.set("due", "old");
    objects.set("later", "new");
    const later = {
      key: "later",
      notBefore: Math.floor(Date.now() / 1000) + 3600,
    };
    await db
      .insert(scrapeCleanup)
      .values([{ key: "due", notBefore: 0 }, later]);
    await cleanupScrapeObjects({ DB: testDb.database, SCRAPE_CONTENT: bucket });
    expect([...objects.keys()]).toEqual(["later"]);
    expect(await db.select().from(scrapeCleanup)).toEqual([later]);
  });

  for (const [name, settings] of [
    ["the Firecrawl key is missing", { FIRECRAWL_API_KEY: "" }],
    ...["FIRECRAWL_MAX_CONCURRENCY", "FIRECRAWL_REQUESTS_PER_MINUTE"].flatMap(
      (variable) =>
        ["0", "abc", "1.5"].map(
          (value) =>
            [`${variable} is ${value}`, { [variable]: value }] as const,
        ),
    ),
  ] as const) {
    it(`fails without a reservation or request when ${name}`, async () => {
      const link = await createPendingLink();
      const provider = mock(async () => pageResponse());
      globalThis.fetch = provider as unknown as typeof fetch;
      await processScrape(
        { linkId: link.id, userId: "user_a", key },
        {
          DB: testDb.database,
          SCRAPE_CONTENT: memoryBucket().bucket,
          FIRECRAWL_API_KEY: "test",
          ...settings,
        },
      );
      expect(provider).not.toHaveBeenCalled();
      expect(
        await getDb(testDb.database).select().from(firecrawlReservations),
      ).toHaveLength(0);
      expect(await getJob(link.id)).toMatchObject({
        scrapeStatus: "failed",
        scrapeError: "configuration_error",
        scrapeRetryAt: null,
      });
    });
  }

  it("releases the lease and waits 60 seconds when Firecrawl has no capacity", async () => {
    const link = await createPendingLink();
    const provider = mock(async () => pageResponse());
    globalThis.fetch = provider as unknown as typeof fetch;
    const time = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => time);
    try {
      await getDb(testDb.database)
        .insert(firecrawlReservations)
        .values({
          id: "other-job",
          startedAt: time,
          activeUntil: time + 120_000,
        });
      await processScrape(
        { linkId: link.id, userId: "user_a", key },
        {
          DB: testDb.database,
          SCRAPE_CONTENT: memoryBucket().bucket,
          FIRECRAWL_API_KEY: "test",
          FIRECRAWL_MAX_CONCURRENCY: "1",
        },
      );
    } finally {
      clock.mockRestore();
    }
    expect(provider).not.toHaveBeenCalled();
    expect(await getJob(link.id)).toMatchObject({
      scrapeStatus: "pending",
      scrapeAttempts: 0,
      scrapeLease: null,
      scrapeLeaseUntil: null,
      scrapeRetryAt: Math.floor(time / 1000) + 60,
    });
  });

  it("does not defer a job for capacity after another worker takes the lease", async () => {
    const link = await createPendingLink();
    const provider = mock(async () => pageResponse());
    globalThis.fetch = provider as unknown as typeof fetch;
    const time = Date.now();
    await getDb(testDb.database)
      .insert(firecrawlReservations)
      .values([
        { id: "expired", startedAt: 0, activeUntil: 0 },
        { id: "other-job", startedAt: time, activeUntil: time + 120_000 },
      ]);
    // Removing the expired reservation is the last step before the capacity check.
    await testDb.database
      .prepare(
        "CREATE TRIGGER replace_lease AFTER DELETE ON firecrawl_reservations BEGIN UPDATE link_scrapes SET scrape_lease = 'new-owner', scrape_lease_until = 9999999999; END",
      )
      .run();
    await processScrape(
      { linkId: link.id, userId: "user_a", key },
      {
        DB: testDb.database,
        SCRAPE_CONTENT: memoryBucket().bucket,
        FIRECRAWL_API_KEY: "test",
        FIRECRAWL_MAX_CONCURRENCY: "1",
      },
    );
    expect(provider).not.toHaveBeenCalled();
    expect(await getJob(link.id)).toMatchObject({
      scrapeStatus: "pending",
      scrapeAttempts: 0,
      scrapeError: null,
      scrapeLease: "new-owner",
      scrapeLeaseUntil: 9999999999,
      scrapeRetryAt: null,
    });
  });
});

describe("failed cleanup query", () => {
  // Everything a logged error can show, including the errors that caused it.
  const errorText = (error: unknown): string =>
    error instanceof Error
      ? [error.message, error.stack, errorText(error.cause)].join("\n")
      : String(error);
  const rejectDelete =
    "CREATE TRIGGER reject_cleanup BEFORE DELETE ON scrape_cleanup BEGIN SELECT RAISE(ABORT, 'cleanup unavailable'); END";
  for (const [name, contentKey, breakQuery, message, r2Deletes] of [
    [
      "the cleanup record cannot be deleted",
      "other-key",
      rejectDelete,
      "cleanup unavailable",
      1,
    ],
    [
      "the record of an object in use cannot be deleted",
      "private-key",
      rejectDelete,
      "cleanup unavailable",
      0,
    ],
    [
      "the use of an object cannot be checked",
      "private-key",
      "DROP TABLE link_scrapes",
      "no such table: link_scrapes",
      0,
    ],
  ] as const) {
    it(`does not expose the R2 key when ${name}`, async () => {
      await createLink({
        userId: "user_a",
        url: "https://example.com",
        title: "Example",
        host: "example.com",
        scrapeStatus: "complete",
        scrapeContentKey: contentKey,
      });
      await getDb(testDb.database)
        .insert(scrapeCleanup)
        .values({ key: "private-key", notBefore: 0 });
      await testDb.database.prepare(breakQuery).run();
      const remove = mock(async () => {});
      const error = await cleanupScrapeObjects({
        DB: testDb.database,
        SCRAPE_CONTENT: { delete: remove } as unknown as R2Bucket,
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(remove).toHaveBeenCalledTimes(r2Deletes);
      expect(errorText(error)).toContain(message);
      expect(errorText(error)).not.toContain("private-key");
    });
  }
});
