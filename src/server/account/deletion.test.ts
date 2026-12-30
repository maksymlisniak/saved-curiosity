import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { R2Bucket } from "@cloudflare/workers-types";
import { useTestDatabase } from "../../../test/database";
import * as enrichment from "../enrichment";
import worker from "../index";
import { createLinksService } from "../links/service";
import type { AppEnv } from "../middlewares/auth";
import * as scraping from "../scraping";
import type { AccountDeletionJob } from "./deletion";

const testDb = useTestDatabase();
const GONE = "user_gone";
const OTHER = "user_other";
const DAY = new Date().toISOString().slice(0, 10);
const originalFetch = globalThis.fetch;

let logs: ReturnType<typeof spyOn>[] = [];
beforeEach(() => {
  logs = (["info", "warn", "error"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => {}),
  );
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  logs.forEach((log) => log.mockRestore());
});
const logged = () => JSON.stringify(logs.map((log) => log.mock.calls));

const run = (sql: string, ...values: unknown[]) =>
  testDb.database
    .prepare(sql)
    .bind(...values)
    .run();
const rows = async (sql: string) =>
  (await testDb.database.prepare(sql).all<Record<string, unknown>>()).results;

/** Finished links with content, a summary and one tag each. IDs start after `offset`. */
async function seed(userId: string, count: number, offset = 0) {
  const numbers = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`;
  await run(
    `${numbers} INSERT INTO links(id,user_id,url,title,host) SELECT i + ${offset}, ?, 'https://example.com/' || i, 'Title', 'example.com' FROM n`,
    userId,
  );
  await run(
    `${numbers} INSERT INTO link_scrapes(link_id,scrape_status,scrape_key,scrape_content_key) SELECT i + ${offset}, 'complete', 'job-' || (i + ${offset}), 'content-' || (i + ${offset}) FROM n`,
  );
  await run(
    `${numbers} INSERT INTO link_enrichments(link_id,content_key,status,summary) SELECT i + ${offset}, 'content-' || (i + ${offset}), 'complete', 'Summary' FROM n`,
  );
  await run(
    `${numbers} INSERT INTO tags(id,user_id,name,normalized) SELECT i + ${offset}, ?, 'Tag ' || i, 'tag ' || i FROM n`,
    userId,
  );
  await run(
    `${numbers} INSERT INTO link_tags(link_id,tag_id) SELECT i + ${offset}, i + ${offset} FROM n`,
  );
}
const reserveUsage = (userId: string, requests: number, day = DAY) =>
  run("INSERT INTO ai_user_daily_usage VALUES (?,?,?)", day, userId, requests);

const TABLES = [
  "links",
  "link_scrapes",
  "link_enrichments",
  "tags",
  "link_tags",
  "ai_user_daily_usage",
  "link_search",
];
async function counts() {
  const result: Record<string, unknown> = {};
  for (const table of TABLES)
    result[table] = (await rows(`SELECT count(*) AS n FROM ${table}`))[0].n;
  return result;
}
const all = (n: number, usage = 0) =>
  Object.fromEntries(
    TABLES.map((table) => [table, table === "ai_user_daily_usage" ? usage : n]),
  );

function bucket(...keys: string[]) {
  const objects = new Map(keys.map((key) => [key, "Page content"]));
  const SCRAPE_CONTENT = {
    put: async (key: string, value: string) => void objects.set(key, value),
    get: async (key: string) =>
      objects.has(key) ? { size: 1, text: async () => objects.get(key) } : null,
    delete: async (key: string) => void objects.delete(key),
  } as unknown as R2Bucket;
  return { objects, SCRAPE_CONTENT };
}

/** Delivers one message to the Worker and returns what happened to it. */
async function deliver(
  options: { queue?: string; sendFails?: boolean; userId?: string } = {},
) {
  const sent: AccountDeletionJob[] = [];
  const outcome: unknown[] = [];
  const message = {
    id: "message",
    attempts: 1,
    body: { kind: "account_deletion", userId: options.userId ?? GONE },
    ack: () => outcome.push("ack"),
    retry: (retry: unknown) => outcome.push(retry),
  };
  await worker.queue(
    {
      queue: options.queue ?? "link-shelf-scrape-dev",
      messages: [message],
    } as unknown as Parameters<typeof worker.queue>[0],
    {
      DB: testDb.database,
      SCRAPE_QUEUE: {
        send: async (job: AccountDeletionJob) => {
          if (options.sendFails) throw new Error(`queue down ${GONE}`);
          sent.push(job);
        },
      },
    } as unknown as AppEnv["Bindings"],
  );
  return { sent, outcome };
}
/** Follows the continuation messages and returns the number of deliveries. */
async function finish() {
  for (let deliveries = 1; deliveries <= 20; deliveries++) {
    const { sent, outcome } = await deliver();
    expect(outcome).toEqual(["ack"]);
    if (!sent.length) return deliveries;
  }
  throw new Error("The deletion did not finish");
}
async function cleanUp(content: R2Bucket) {
  await run("UPDATE scrape_cleanup SET not_before = 0");
  await scraping.cleanup({ DB: testDb.database, SCRAPE_CONTENT: content });
}

describe("account deletion", () => {
  it("erases everything of the user and nothing of another user", async () => {
    await seed(GONE, 3);
    await seed(OTHER, 2, 1000);
    await reserveUsage(GONE, 4);
    await reserveUsage(GONE, 2, "2026-01-01");
    await reserveUsage(OTHER, 1);
    const { objects, SCRAPE_CONTENT } = bucket(
      ...[1, 2, 3, 1001, 1002].map((id) => `content-${id}`),
    );
    const before = await createLinksService(testDb.database, OTHER).list(1, 20);

    expect(await finish()).toBe(1);
    await cleanUp(SCRAPE_CONTENT);

    expect(await counts()).toEqual(all(2, 1));
    expect([...objects.keys()]).toEqual(["content-1001", "content-1002"]);
    expect(await rows("SELECT * FROM scrape_cleanup")).toEqual([]);
    expect(
      await createLinksService(testDb.database, OTHER).list(1, 20),
    ).toEqual(before);
    expect(await rows("SELECT rowid FROM link_search ORDER BY rowid")).toEqual([
      { rowid: 1001 },
      { rowid: 1002 },
    ]);
    expect(logged()).toContain("account_data_deleted");
    expect(logged()).not.toContain(GONE);
  });

  it("keeps the shared daily AI totals", async () => {
    await reserveUsage(GONE, 4);
    await reserveUsage(OTHER, 1);
    await finish();
    expect(await rows("SELECT * FROM ai_daily_usage")).toEqual([
      { day: DAY, requests: 5 },
    ]);
    // A later reservation still adds to the kept total.
    await reserveUsage("user_new", 1);
    expect(await rows("SELECT requests FROM ai_daily_usage")).toEqual([
      { requests: 6 },
    ]);
  });

  it("can be repeated and does nothing for an unknown user", async () => {
    await seed(GONE, 2);
    await seed(OTHER, 2, 1000);
    await finish();
    const after = [await counts(), await rows("SELECT * FROM scrape_cleanup")];
    expect(await finish()).toBe(1);
    expect((await deliver({ userId: "user_unknown" })).outcome).toEqual([
      "ack",
    ]);
    expect([
      await counts(),
      await rows("SELECT * FROM scrape_cleanup"),
    ]).toEqual(after);
  });

  it("deletes a large library in limited steps", async () => {
    await seed(GONE, 250);
    await seed(OTHER, 1, 1000);
    const { sent } = await deliver();
    expect(sent).toEqual([{ kind: "account_deletion", userId: GONE }]);
    expect((await counts()).links).toBe(151);
    expect(await rows("SELECT count(*) AS n FROM scrape_cleanup")).toEqual([
      { n: 100 },
    ]);
    // Links: 100, then 50 with the first 100 tags. Tags: 100, then 50.
    expect(await finish()).toBe(4);
    expect(await counts()).toEqual(all(1));
    expect(await rows("SELECT count(*) AS n FROM scrape_cleanup")).toEqual([
      { n: 250 },
    ]);
  });

  for (const [name, operation] of [
    ["the cleanup records", "INSERT ON scrape_cleanup"],
    ["the links", "DELETE ON links"],
    ["the tags", "DELETE ON tags"],
    ["the usage", "DELETE ON ai_user_daily_usage"],
  ])
    it(`retries and finishes after a failure in ${name}`, async () => {
      await seed(GONE, 2);
      await reserveUsage(GONE, 1);
      await run(
        `CREATE TRIGGER stop BEFORE ${operation} BEGIN SELECT RAISE(ABORT, 'stopped ${GONE}'); END`,
      );
      expect((await deliver()).outcome).toEqual([{ delaySeconds: 900 }]);
      // A link is never deleted without the record that deletes its content.
      const [{ n }] = await rows(
        "SELECT (SELECT count(*) FROM links) + (SELECT count(*) FROM scrape_cleanup) AS n",
      );
      expect(n).toBe(2);
      expect(logged()).toContain("account_deletion_failed");
      expect(logged()).not.toContain(GONE);
      await run("DROP TRIGGER stop");
      await finish();
      expect(await counts()).toEqual(all(0));
    });

  it("retries when the message for the rest cannot be sent", async () => {
    await seed(GONE, 120);
    expect((await deliver({ sendFails: true })).outcome).toEqual([
      { delaySeconds: 900 },
    ]);
    await finish();
    expect(await counts()).toEqual(all(0));
  });

  it("still deletes when the message has reached the dead-letter queue", async () => {
    await seed(GONE, 1);
    const { outcome } = await deliver({ queue: "link-shelf-scrape-dev-dlq" });
    expect(outcome).toEqual(["ack"]);
    expect(await counts()).toEqual(all(0));
    expect(await rows("SELECT * FROM dead_letter_receipts")).toEqual([]);
  });

  it("removes a link saved with a still valid session in the second pass", async () => {
    await finish();
    await createLinksService(testDb.database, GONE).save(
      "https://example.com",
      "job-late",
    );
    await finish();
    expect(await counts()).toEqual(all(0));
  });
});

describe("jobs that run during an account deletion", () => {
  it("does not send a page to Firecrawl after the links are deleted", async () => {
    await seedPendingScrape();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return Response.json({});
    }) as unknown as typeof fetch;
    const { objects, SCRAPE_CONTENT } = bucket();
    await scraping.process(scrapeJob, {
      ...scrapeEnv(SCRAPE_CONTENT),
      metadataFetch: fetcher(async () => {
        await finish();
        return new Response("<title>Page</title>");
      }),
    });
    expect(calls).toBe(0);
    expect(objects.size).toBe(0);
    expect(await counts()).toEqual(all(0));
  });

  it("leaves no content behind when the links are deleted during a scrape", async () => {
    await seedPendingScrape();
    globalThis.fetch = (async () => {
      await finish();
      return Response.json({
        success: true,
        data: { markdown: "# Page", metadata: { statusCode: 200 } },
      });
    }) as unknown as typeof fetch;
    const { objects, SCRAPE_CONTENT } = bucket();
    const jobs: unknown[] = [];
    await scraping.process(scrapeJob, {
      ...scrapeEnv(SCRAPE_CONTENT),
      ENRICH_QUEUE: { send: async (job) => void jobs.push(job) },
      metadataFetch: fetcher(async () => new Response("<title>Page</title>")),
    });
    expect(objects.size).toBe(1);
    expect(jobs).toEqual([]);
    expect(await counts()).toEqual(all(0));
    await cleanUp(SCRAPE_CONTENT);
    expect(objects.size).toBe(0);
  });

  for (const moment of ["content", "ai"] as const)
    it(`saves nothing when the links are deleted during the ${moment} step`, async () => {
      await seedPendingEnrichment();
      const { SCRAPE_CONTENT } = bucket("content-1");
      let calls = 0;
      await enrichment.process(enrichmentJob, {
        DB: testDb.database,
        SCRAPE_CONTENT: {
          get: async (key: string) => {
            if (moment === "content") await finish();
            return SCRAPE_CONTENT.get(key);
          },
        } as unknown as R2Bucket,
        AI: {
          run: async () => {
            calls++;
            await finish();
            return {
              response: { summary: "Late", keyPoints: [], tags: ["Late"] },
            };
          },
        },
      });
      expect(calls).toBe(moment === "ai" ? 1 : 0);
      expect(await counts()).toEqual(all(0));
      expect(await rows("SELECT requests FROM ai_daily_usage")).toEqual(
        moment === "ai" ? [{ requests: 1 }] : [],
      );
    });

  it("ignores messages that arrive after the deletion", async () => {
    await seedPendingScrape();
    await finish();
    const { objects, SCRAPE_CONTENT } = bucket();
    const env = scrapeEnv(SCRAPE_CONTENT);
    await scraping.process(scrapeJob, env);
    await enrichment.process(enrichmentJob, env);
    expect(objects.size).toBe(0);
    expect(await counts()).toEqual(all(0));
  });
});

const scrapeJob = { linkId: 1, userId: GONE, key: "job-1" };
const enrichmentJob = {
  kind: "enrichment",
  linkId: 1,
  userId: GONE,
  contentKey: "content-1",
} as const;
const fetcher = (run: () => Promise<Response>) =>
  Object.assign(run, { preconnect: originalFetch.preconnect });
const scrapeEnv = (SCRAPE_CONTENT: R2Bucket) => ({
  DB: testDb.database,
  SCRAPE_CONTENT,
  FIRECRAWL_API_KEY: "test",
});
async function seedPendingScrape() {
  await run(
    "INSERT INTO links(id,user_id,url,title,host) VALUES (1,?,'https://example.com','Title','example.com')",
    GONE,
  );
  await run(
    "INSERT INTO link_scrapes(link_id,scrape_status,scrape_key) VALUES (1,'pending','job-1')",
  );
}
async function seedPendingEnrichment() {
  await seed(GONE, 1);
  await run("UPDATE link_enrichments SET status = 'pending', summary = NULL");
}
