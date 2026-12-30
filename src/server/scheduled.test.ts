import { describe, expect, it, spyOn } from "bun:test";
import { useTestDatabase } from "../../test/database";
import worker from "./index";
import type { AppEnv } from "./middlewares/auth";

const testDb = useTestDatabase();

describe("scheduled maintenance", () => {
  const steps = [
    "recover_scrapes",
    "cleanup_scrape_objects",
    "recover_enrichments",
  ];
  for (const failing of steps) {
    it(`runs the other steps and rethrows when ${failing} fails`, async () => {
      const db = testDb.database;
      // Links 1 and 3 are ready to send; 2 and 4 make recovery update a failed job.
      for (const statement of [
        "INSERT INTO links(id,user_id,url,title,host) VALUES (1,'u','https://example.com','1','example.com'),(2,'u','https://example.com','2','example.com'),(3,'u','https://example.com','3','example.com'),(4,'u','https://example.com','4','example.com')",
        "INSERT INTO link_scrapes(link_id,scrape_status,scrape_key,scrape_attempts,scrape_error) VALUES (1,'pending','one',0,NULL),(2,'failed','two',5,'request_failed')",
        "INSERT INTO link_enrichments(link_id,content_key,status,attempts,last_error) VALUES (3,'three','pending',0,NULL),(4,'four','failed',5,'timeout')",
        "INSERT INTO scrape_cleanup(key,not_before) VALUES ('orphan',0)",
      ])
        await db.prepare(statement).run();
      if (failing === "recover_scrapes")
        await db
          .prepare(
            "CREATE TRIGGER fail_step BEFORE UPDATE ON link_scrapes WHEN OLD.scrape_status = 'failed' BEGIN SELECT RAISE(ABORT, 'recover_scrapes unavailable'); END",
          )
          .run();
      if (failing === "recover_enrichments")
        await db
          .prepare(
            "CREATE TRIGGER fail_step BEFORE UPDATE ON link_enrichments WHEN OLD.status = 'failed' BEGIN SELECT RAISE(ABORT, 'recover_enrichments unavailable'); END",
          )
          .run();
      const done: string[] = [];
      const env = {
        DB: db,
        SCRAPE_QUEUE: {
          send: async () => {
            done.push("recover_scrapes");
          },
        },
        SCRAPE_CONTENT: {
          delete: async () => {
            if (failing === "cleanup_scrape_objects")
              throw new Error("cleanup_scrape_objects unavailable");
            done.push("cleanup_scrape_objects");
          },
        },
        ENRICH_QUEUE: {
          send: async () => {
            done.push("recover_enrichments");
          },
        },
      } as unknown as AppEnv["Bindings"];
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        const error = await worker.scheduled({}, env).then(
          () => undefined,
          (reason: unknown) => reason,
        );
        expect(done).toEqual(steps.filter((step) => step !== failing));
        expect(String(error)).toContain(`${failing} unavailable`);
        expect(log.mock.calls.map(([entry]) => entry)).toMatchObject([
          { event: "background_scheduled_step_failed", step: failing },
        ]);
      } finally {
        log.mockRestore();
      }
    });
  }
});
