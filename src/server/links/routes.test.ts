import { eq } from "drizzle-orm";
import { describe, expect, it, spyOn } from "bun:test";
import { Hono } from "hono";
import { useTestDatabase } from "../../../test/database";
import { createLinksRoutes } from "./routes";
import type { AppEnv } from "../middlewares/auth";
import { getDb } from "../db/db";
import {
  links,
  linkScrapes,
  scrapeCleanup,
  linkEnrichments,
  tags,
  linkTags,
} from "../db/schema";

const testDb = useTestDatabase();
const app = new Hono<AppEnv>()
  .use("*", async (c, next) => {
    c.set("userId", "user_test");
    await next();
  })
  .route("/api/links", createLinksRoutes());
const bindings = {
  SCRAPE_QUEUE: { send: async () => {} },
  SCRAPE_CONTENT: { delete: async () => {} },
};
const allowSaves = { limit: async () => ({ success: true }) };
const request = (path: string, init?: RequestInit) =>
  app.request(path, init, {
    ...bindings,
    DB: testDb.database,
    LINK_SAVE_LIMITER: allowSaves,
  });
const addLink = (url: string) =>
  request("/api/links", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url }),
  });

describe("links endpoints", () => {
  it("enqueues a scrape for the newly saved link", async () => {
    const jobs: { linkId: number; userId: string; key: string }[] = [];
    const response = await app.request(
      "/api/links",
      { method: "POST", body: JSON.stringify({ url: "https://example.com" }) },
      {
        ...bindings,
        DB: testDb.database,
        LINK_SAVE_LIMITER: allowSaves,
        SCRAPE_QUEUE: {
          send: async (job: (typeof jobs)[number]) => {
            jobs.push(job);
          },
        },
      },
    );
    expect(response.status).toBe(201);
    const saved = (await response.json()) as {
      id: number;
      scrapeStatus: string;
      scrapeKey: string;
    };
    expect(saved.scrapeStatus).toBe("pending");
    expect(jobs).toEqual([
      { linkId: saved.id, userId: "user_test", key: saved.scrapeKey },
    ]);
  });
  it("persists R2 cleanup when deleting a completed link", async () => {
    const db = getDb(testDb.database);
    const [link] = await db
      .insert(links)
      .values({
        userId: "user_test",
        url: "https://example.com",
        host: "example.com",
        title: "Example",
      })
      .returning();
    await db.insert(linkScrapes).values({
      linkId: link.id,
      scrapeStatus: "complete",
      scrapeContentKey: "scrapes/object",
    });
    await db
      .insert(scrapeCleanup)
      .values({ key: "scrapes/object", notBefore: 9999999999 });
    expect(
      (await request(`/api/links/${link.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    const cleanup = await db.select().from(scrapeCleanup);
    expect(cleanup).toHaveLength(1);
    expect(cleanup[0].key).toBe("scrapes/object");
    expect(cleanup[0].notBefore).toBeLessThan(9999999999);
  });
  it("searches title, host and description within the current user's links", async () => {
    await getDb(testDb.database)
      .insert(links)
      .values([
        {
          userId: "user_test",
          url: "https://example.com/a",
          host: "example.com",
          title: "Astro Guide",
          description: null,
        },
        {
          userId: "user_test",
          url: "https://astro.dev/",
          host: "astro.dev",
          title: "Other",
          description: null,
        },
        {
          userId: "user_test",
          url: "https://example.com/c",
          host: "example.com",
          title: "Third",
          description: "Learning ASTRO",
        },
        {
          userId: "other_user",
          url: "https://example.com/private",
          host: "example.com",
          title: "Astro private",
        },
      ]);
    const first = (await (
      await request("/api/links?q=astro&limit=2")
    ).json()) as { items: { title: string }[]; hasMore: boolean };
    const second = (await (
      await request("/api/links?q=astro&limit=2&page=2")
    ).json()) as { items: { title: string }[]; hasMore: boolean };
    expect(first.items).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    expect(second.items).toHaveLength(1);
    expect(
      [...first.items, ...second.items].map((item) => item.title),
    ).not.toContain("Astro private");
    const none = (await (await request("/api/links?q=%25")).json()) as {
      items: unknown[];
    };
    expect(none.items).toHaveLength(0);
    expect((await request(`/api/links?q=${"a".repeat(201)}`)).status).toBe(400);
  });
  it("searches enrichment and tags, updates the index, and isolates users", async () => {
    const db = getDb(testDb.database);
    const [own, other] = await db
      .insert(links)
      .values([
        {
          userId: "user_test",
          url: "https://example.com/own",
          title: "First",
          host: "example.com",
        },
        {
          userId: "other_user",
          url: "https://example.com/other",
          title: "Private",
          host: "example.com",
        },
      ])
      .returning();
    await db.insert(linkEnrichments).values([
      {
        linkId: own.id,
        contentKey: "one",
        summary: "Космічна подорож",
        keyPoints: ["Quantum galaxies"],
      },
      { linkId: other.id, contentKey: "two", summary: "Космічна подорож" },
    ]);
    const [tag] = await db
      .insert(tags)
      .values({
        userId: "user_test",
        name: "Astronomy",
        normalized: "astronomy",
      })
      .returning();
    await db.insert(linkTags).values({ linkId: own.id, tagId: tag.id });
    const search = async (term: string) =>
      (
        (await (
          await request(`/api/links?q=${encodeURIComponent(term)}`)
        ).json()) as { items: { id: number }[] }
      ).items.map((item) => item.id);
    expect(await search("КОСМІЧ")).toEqual([own.id]);
    expect(await search("quantum")).toEqual([own.id]);
    expect(await search("astron")).toEqual([own.id]);
    await db
      .update(linkEnrichments)
      .set({ summary: "Ocean", keyPoints: [] })
      .where(eq(linkEnrichments.linkId, own.id));
    expect(await search("quantum")).toEqual([]);
    expect(await search("ocean")).toEqual([own.id]);
    await db.delete(linkTags).where(eq(linkTags.linkId, own.id));
    expect(await search("astron")).toEqual([]);
    expect(await search('" OR *')).toEqual([]);
  });
  it("exports every user's bookmarks safely and without caching", async () => {
    const empty = await request("/api/links/export");
    expect(await empty.text()).toContain("<!DOCTYPE NETSCAPE-Bookmark-file-1>");
    const records = [
      ...Array.from({ length: 101 }, (_, i) => ({
        userId: "user_test",
        url: `https://example.com/${i}`,
        host: "example.com",
        title: `Link ${i}`,
      })),
      {
        userId: "user_test",
        url: 'https://example.com/?q=1&x="value"',
        host: "example.com",
        title: '<script>alert("x")</script>',
      },
      {
        userId: "another_user",
        url: "https://private.example.com/",
        host: "private.example.com",
        title: "Other user",
      },
    ];
    for (let i = 0; i < records.length; i += 10)
      await getDb(testDb.database)
        .insert(links)
        .values(records.slice(i, i + 10));
    const response = await request("/api/links/export");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toContain(
      "attachment;",
    );
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect((html.match(/<DT><A /g) ?? []).length).toBe(102);
    expect(html).toContain("Link 100");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).toContain("?q=1&amp;x=&quot;value&quot;");
    expect(html).not.toContain("private.example.com");
    expect(html).not.toContain("<script>");
  });
  it("limits save attempts per authenticated user", async () => {
    const counts = new Map<string, number>();
    let enqueued = 0;
    const limiter = {
      limit: async ({ key }: { key: string }) => {
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return { success: count <= 10 };
      },
    };
    const testApp = new Hono<AppEnv>()
      .use("*", async (c, next) => {
        c.set("userId", c.req.header("test-user") ?? "alice");
        await next();
      })
      .route("/api/links", createLinksRoutes());
    const save = (user: string) =>
      testApp.request(
        "/api/links",
        {
          method: "POST",
          headers: { "test-user": user },
          body: JSON.stringify({ url: "https://example.com" }),
        },
        {
          ...bindings,
          DB: testDb.database,
          LINK_SAVE_LIMITER: limiter,
          SCRAPE_QUEUE: {
            send: async () => {
              enqueued++;
            },
          },
        },
      );
    for (let i = 0; i < 10; i++) expect((await save("alice")).status).toBe(201);
    const limited = await save("alice");
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({
      error: "Too many link saves. Please try again later.",
    });
    expect(enqueued).toBe(10);
    expect((await save("bob")).status).toBe(201);
    expect(enqueued).toBe(11);
  });

  it("fails closed if the rate limiter is unavailable", async () => {
    let enqueued = false;
    const testApp = new Hono<AppEnv>()
      .use("*", async (c, next) => {
        c.set("userId", "alice");
        await next();
      })
      .route("/api/links", createLinksRoutes());
    const response = await testApp.request(
      "/api/links",
      { method: "POST", body: JSON.stringify({ url: "https://example.com" }) },
      {
        ...bindings,
        DB: testDb.database,
        LINK_SAVE_LIMITER: {
          limit: async () => {
            throw new Error("unavailable");
          },
        },
        SCRAPE_QUEUE: {
          send: async () => {
            enqueued = true;
          },
        },
      },
    );
    expect(response.status).toBe(503);
    expect(enqueued).toBe(false);
  });

  it("enforces URL and streamed body size limits", async () => {
    const base = "https://example.com/";
    expect((await addLink(base + "a".repeat(2048 - base.length))).status).toBe(
      201,
    );
    expect((await addLink(base + "a".repeat(2049 - base.length))).status).toBe(
      400,
    );

    const json = JSON.stringify({ url: base });
    const atLimit = json + " ".repeat(8192 - json.length);
    expect(
      (await request("/api/links", { method: "POST", body: atLimit })).status,
    ).toBe(201);
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(atLimit.slice(0, 4000)));
        controller.enqueue(encoder.encode(atLimit.slice(4000) + " "));
        controller.close();
      },
    });
    const response = await request("/api/links", {
      method: "POST",
      body: stream,
      headers: { "content-length": "1" },
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: "Request body must not exceed 8 KB",
    });
    const list = (await (await request("/api/links")).json()) as {
      items: unknown[];
    };
    expect(list.items).toHaveLength(2);
  });
  it("creates a link, paginates results, and deletes a link", async () => {
    const first = await addLink("https://example.com/one");
    const second = await addLink("https://example.com/two");
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const firstLink = (await first.json()) as { id: number; title: string };
    const secondLink = (await second.json()) as { id: number };
    expect(firstLink.title).toBe("example.com");
    const page1 = (await (
      await request("/api/links?page=1&limit=1")
    ).json()) as { items: { id: number }[]; hasMore: boolean };
    const page2 = (await (
      await request("/api/links?page=2&limit=1")
    ).json()) as { items: { id: number }[]; hasMore: boolean };
    expect(page1.items.map((item) => item.id)).toEqual([secondLink.id]);
    expect(page1.hasMore).toBe(true);
    expect(page2.items.map((item) => item.id)).toEqual([firstLink.id]);
    expect(page2.hasMore).toBe(false);
    expect(
      (await request(`/api/links/${firstLink.id}`, { method: "DELETE" }))
        .status,
    ).toBe(204);
    expect(
      (await request(`/api/links/${firstLink.id}`, { method: "DELETE" }))
        .status,
    ).toBe(404);
    const remaining = (await (await request("/api/links")).json()) as {
      items: { id: number }[];
    };
    expect(remaining.items.map((item) => item.id)).toEqual([secondLink.id]);
  });

  it("lists the largest page with the tags of each link", async () => {
    const db = getDb(testDb.database);
    // One statement per link, because D1 allows 100 bound values in each.
    await db.batch([
      db.insert(tags).values({
        id: 1,
        userId: "user_test",
        name: "Late",
        normalized: "late",
      }),
      ...Array.from({ length: 101 }, (_, index) =>
        db.insert(links).values({
          id: index + 1,
          userId: "user_test",
          url: `https://example.com/${index + 1}`,
          title: "Page",
          host: "example.com",
          createdAt: new Date((index + 1) * 1000),
        }),
      ),
      db.insert(linkTags).values({ linkId: 2, tagId: 1 }),
      db.insert(linkTags).values({ linkId: 101, tagId: 1 }),
    ]);

    const response = await request("/api/links?limit=100");

    expect(response.status).toBe(200);
    const list = (await response.json()) as {
      items: { id: number; tags: string[] }[];
      hasMore: boolean;
    };
    expect(list.items).toHaveLength(100);
    expect(list.hasMore).toBe(true);
    expect(
      list.items.filter((item) => item.tags.length).map((item) => item.id),
    ).toEqual([101, 2]);
  });

  it("rejects malformed inputs", async () => {
    expect((await addLink("ftp://example.com/")).status).toBe(400);
    const privateAddress = await addLink("http://127.0.0.1/");
    expect(privateAddress.status).toBe(400);
    expect(await privateAddress.json()).toEqual({
      error: "Please enter a public HTTP or HTTPS URL.",
    });
    expect(
      (await request("/api/links", { method: "POST", body: "{" })).status,
    ).toBe(400);
    expect((await request("/api/links?page=0")).status).toBe(400);
    expect((await request("/api/links?limit=101")).status).toBe(400);
    expect(
      (await request("/api/links/nope", { method: "DELETE" })).status,
    ).toBe(400);
  });
});

describe("retry failed jobs", () => {
  it("answers 404 for a failed scrape with an empty key", async () => {
    const db = getDb(testDb.database);
    await db.insert(links).values({
      id: 1,
      userId: "user_test",
      url: "https://example.com",
      host: "example.com",
      title: "Example",
    });
    await db
      .insert(linkScrapes)
      .values({ linkId: 1, scrapeStatus: "failed", scrapeKey: "" });
    const response = await request("/api/links/1/retry/scrape", {
      method: "POST",
    });
    expect(response.status).toBe(404);
  });

  it("only resets the caller's failed task and survives enqueue failure", async () => {
    const db = getDb(testDb.database);
    const [own, other] = await db
      .insert(links)
      .values([
        {
          userId: "user_test",
          url: "https://example.com/a",
          host: "example.com",
          title: "A",
        },
        {
          userId: "other",
          url: "https://example.com/b",
          host: "example.com",
          title: "B",
        },
      ])
      .returning();
    await db.insert(linkScrapes).values([
      {
        linkId: own.id,
        scrapeStatus: "failed",
        scrapeKey: "one",
        scrapeAttempts: 5,
        scrapeError: "request_failed:503",
      },
      { linkId: other.id, scrapeStatus: "failed", scrapeKey: "two" },
    ]);
    const bad = await request(`/api/links/${other.id}/retry/scrape`, {
      method: "POST",
    });
    expect(bad.status).toBe(404);
    const res = await app.request(
      `/api/links/${own.id}/retry/scrape`,
      { method: "POST" },
      {
        ...bindings,
        DB: testDb.database,
        LINK_SAVE_LIMITER: allowSaves,
        SCRAPE_QUEUE: {
          send: async () => {
            throw new Error("offline");
          },
        },
      },
    );
    expect(res.status).toBe(202);
    expect(
      await db
        .select()
        .from(linkScrapes)
        .where(eq(linkScrapes.linkId, own.id))
        .get(),
    ).toMatchObject({
      scrapeStatus: "pending",
      scrapeAttempts: 0,
      scrapeError: null,
    });
    expect(
      (await request(`/api/links/${own.id}/retry/scrape`, { method: "POST" }))
        .status,
    ).toBe(404);
  });
});

describe("retry enrichment", () => {
  it("sends an owned failed enrichment back to the queue", async () => {
    const db = getDb(testDb.database);
    const [link] = await db
      .insert(links)
      .values({
        userId: "user_test",
        url: "https://example.com/retry",
        title: "Example",
        host: "example.com",
      })
      .returning();
    await db.insert(linkEnrichments).values({
      linkId: link.id,
      contentKey: "content",
      status: "failed",
      attempts: 5,
      lastError: "provider_error:3042",
    });
    const jobs: unknown[] = [];
    const res = await app.request(
      `/api/links/${link.id}/retry/enrichment`,
      { method: "POST" },
      {
        ...bindings,
        DB: testDb.database,
        LINK_SAVE_LIMITER: allowSaves,
        ENRICH_QUEUE: {
          send: async (job: unknown) => {
            jobs.push(job);
          },
        },
      },
    );
    expect(res.status).toBe(202);
    expect(jobs).toEqual([
      {
        kind: "enrichment",
        linkId: link.id,
        userId: "user_test",
        contentKey: "content",
      },
    ]);
    expect(
      await db
        .select()
        .from(linkEnrichments)
        .where(eq(linkEnrichments.linkId, link.id))
        .get(),
    ).toMatchObject({ status: "pending", attempts: 0, lastError: null });
  });
});

describe("retry enrichment protection", () => {
  for (const [name, userId, status] of [
    ["another user's failed job", "other_user", "failed"],
    ["a complete job", "user_test", "complete"],
    ["a pending job", "user_test", "pending"],
  ] as const) {
    it(`does not restart ${name}`, async () => {
      const db = getDb(testDb.database);
      const [link] = await db
        .insert(links)
        .values({
          userId,
          url: "https://example.com/retry",
          title: "Example",
          host: "example.com",
        })
        .returning();
      await db.insert(linkEnrichments).values({
        linkId: link.id,
        contentKey: "content",
        status,
        attempts: 3,
        lastError: "timeout",
      });
      const before = await db.select().from(linkEnrichments);
      const jobs: unknown[] = [];
      const response = await app.request(
        `/api/links/${link.id}/retry/enrichment`,
        { method: "POST" },
        {
          ...bindings,
          DB: testDb.database,
          LINK_SAVE_LIMITER: allowSaves,
          ENRICH_QUEUE: {
            send: async (job: unknown) => {
              jobs.push(job);
            },
          },
        },
      );
      expect(response.status).toBe(404);
      expect(await db.select().from(linkEnrichments)).toEqual(before);
      expect(jobs).toEqual([]);
    });
  }
});

describe("failed queue sends", () => {
  const offline = {
    send: async () => {
      throw new Error("offline");
    },
  };
  for (const [name, path, status, event, message] of [
    [
      "a save",
      "",
      201,
      "scrape_enqueue_failed",
      "Could not enqueue a scrape task.",
    ],
    [
      "a scrape retry",
      "/1/retry/scrape",
      202,
      "scrape_enqueue_failed",
      "Could not enqueue a manually retried scrape task.",
    ],
    [
      "an enrichment retry",
      "/1/retry/enrichment",
      202,
      "ai_enrichment_enqueue_failed",
      "Could not enqueue a manually retried AI task.",
    ],
  ] as const) {
    it(`answers ${name} as usual and logs what was not sent`, async () => {
      const db = getDb(testDb.database);
      if (path) {
        await db.insert(links).values({
          id: 1,
          userId: "user_test",
          url: "https://example.com",
          title: "Example",
          host: "example.com",
        });
        await db
          .insert(linkScrapes)
          .values({ linkId: 1, scrapeStatus: "failed", scrapeKey: "job" });
        await db
          .insert(linkEnrichments)
          .values({ linkId: 1, contentKey: "content", status: "failed" });
      }
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        const response = await app.request(
          `/api/links${path}`,
          {
            method: "POST",
            body: JSON.stringify({ url: "https://example.com" }),
          },
          {
            ...bindings,
            DB: testDb.database,
            LINK_SAVE_LIMITER: allowSaves,
            SCRAPE_QUEUE: offline,
            ENRICH_QUEUE: offline,
          },
        );
        expect(response.status).toBe(status);
        expect(log.mock.calls).toEqual([
          [
            {
              event,
              message,
              linkId: 1,
              nextAction: "The task remains in D1; cron can retry delivery.",
            },
          ],
        ]);
      } finally {
        log.mockRestore();
      }
    });
  }
});

describe("failed query logs", () => {
  // Everything a logged error can show, including the errors that caused it.
  const errorText = (error: unknown): string =>
    error instanceof Error
      ? [error.message, error.stack, errorText(error.cause)].join("\n")
      : String(error);
  const save = {
    method: "POST",
    body: JSON.stringify({ url: "https://example.com/private-url" }),
  };
  for (const [name, table, path, init] of [
    ["listing links", "link_scrapes", "/api/links", {}],
    ["searching links", "link_scrapes", "/api/links?q=privatesearch", {}],
    ["listing tags", "link_tags", "/api/links", {}],
    ["exporting links", "links", "/api/links/export", {}],
    [
      "retrying a scrape",
      "link_scrapes",
      "/api/links/1/retry/scrape",
      { method: "POST" },
    ],
    [
      "retrying an enrichment",
      "link_enrichments",
      "/api/links/1/retry/enrichment",
      { method: "POST" },
    ],
    ["saving a link", "link_scrapes", "/api/links", save],
  ] as const) {
    it(`does not log private values when ${name} fails`, async () => {
      // Tags are only read when the list has a link.
      await getDb(testDb.database).insert(links).values({
        id: 1,
        userId: "private-user",
        url: "https://example.com/private-url",
        host: "example.com",
        title: "Example",
      });
      await testDb.database.prepare(`DROP TABLE ${table}`).run();
      const privateApp = new Hono<AppEnv>()
        .use("*", async (c, next) => {
          c.set("userId", "private-user");
          await next();
        })
        .route("/api/links", createLinksRoutes());
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        const response = await privateApp.request(path, init, {
          ...bindings,
          DB: testDb.database,
          LINK_SAVE_LIMITER: allowSaves,
        });
        expect(response.status).toBe(500);
        const logged = log.mock.calls.flat().map(errorText);
        expect(logged).toHaveLength(1);
        expect(logged[0]).toContain(`no such table: ${table}`);
        for (const value of ["private-user", "privatesearch", "private-url"])
          expect(logged[0]).not.toContain(value);
      } finally {
        log.mockRestore();
      }
    });
  }
});
