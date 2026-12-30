import { describe, expect, it } from "bun:test";
import type { D1Database } from "@cloudflare/workers-types";
import { migrate } from "drizzle-orm/d1/migrator";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { signedWebhook, SIGNING_SECRET } from "../../../test/clerk-webhook";
import { getDb } from "../db/db";

describe("account deletion integration", () => {
  it("goes from a signed webhook through the queue and cron to an empty D1 and R2", async () => {
    const build = await Bun.build({
      entrypoints: [`${import.meta.dir}/../../../test/enrichment-worker.ts`],
      target: "browser",
    });
    if (!build.success) throw new Error("Could not build test worker");
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: await build.outputs[0].text(),
        compatibilityDate: "2026-12-05",
        d1Databases: ["DB"],
        r2Buckets: ["SCRAPE_CONTENT"],
        queueProducers: {
          SCRAPE_QUEUE: "link-shelf-scrape-dev",
          ENRICH_QUEUE: "link-shelf-enrich-dev",
        },
        queueConsumers: {
          "link-shelf-scrape-dev": { maxBatchSize: 1, maxBatchTimeout: 1 },
        },
        bindings: { CLERK_WEBHOOK_SIGNING_SECRET: SIGNING_SECRET },
      }),
    );
    try {
      const db = (await mf.getD1Database("DB")) as unknown as D1Database;
      await migrate(getDb(db), {
        migrationsFolder: `${import.meta.dir}/../db/migrations`,
      });
      const bucket = await mf.getR2Bucket("SCRAPE_CONTENT");
      for (const key of ["content-1", "content-120", "content-121"])
        await bucket.put(key, "Page content");
      // 120 links of the deleted user need two messages; link 121 has another owner.
      const numbers =
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 121)";
      await db.batch([
        db.prepare(
          `${numbers} INSERT INTO links(id,user_id,url,title,host) SELECT i, CASE WHEN i < 121 THEN 'user_gone' ELSE 'user_other' END, 'https://example.com', 'Title', 'example.com' FROM n`,
        ),
        db.prepare(
          `${numbers} INSERT INTO link_scrapes(link_id,scrape_status,scrape_content_key) SELECT i, 'complete', 'content-' || i FROM n`,
        ),
      ]);
      const url = new URL("/api/webhooks/clerk", await mf.ready);
      const event = { type: "user.deleted", data: { id: "user_gone" } };
      const forged = { ...signedWebhook(event), body: "{}" };
      expect((await fetch(url, forged)).status).toBe(401);
      expect((await fetch(url, signedWebhook(event))).status).toBe(200);
      const owners = async () =>
        (await db.prepare("SELECT user_id FROM links").all()).results;
      for (let i = 0; i < 100 && (await owners()).length > 1; i++)
        await Bun.sleep(100);
      expect(await owners()).toEqual([{ user_id: "user_other" }]);

      const target = await mf.getWorker();
      await db.prepare("UPDATE scrape_cleanup SET not_before = 0").run();
      for (let run = 0; run < 2; run++)
        await target.scheduled({ cron: "*/5 * * * *" });
      expect((await bucket.list()).objects.map((object) => object.key)).toEqual(
        ["content-121"],
      );
      expect(
        (await db.prepare("SELECT * FROM scrape_cleanup").all()).results,
      ).toEqual([]);
    } finally {
      await mf.dispose();
    }
  }, 40000);
});
