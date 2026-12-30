import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { useTestDatabase } from "../../../test/database";
import { dispatchEnrichment, recoverPendingEnrichments } from "./dispatch";

const testDb = useTestDatabase();
const JOB = { linkId: 1, userId: "u", contentKey: "content" };

const jobs = async () =>
  (
    await testDb.database
      .prepare(
        "SELECT link_id AS linkId, content_key AS contentKey, status, recovery_next_at AS recoveryNextAt FROM link_enrichments ORDER BY link_id",
      )
      .all()
  ).results;

beforeEach(async () => {
  await testDb.database.batch([
    testDb.database.prepare(
      "INSERT INTO links(id,user_id,url,title,host) VALUES (1,'u','https://example.com','One','example.com'), (2,'u','https://example.com','Two','example.com')",
    ),
    testDb.database.prepare(
      "INSERT INTO link_scrapes(link_id,scrape_status,scrape_key,scrape_content_key) VALUES (1,'complete','one','content'), (2,'complete','two','content')",
    ),
  ]);
});

describe("starting enrichment after a scrape", () => {
  it("creates the job for cron when there is no queue", async () => {
    await dispatchEnrichment({ DB: testDb.database }, JOB);
    expect(await jobs()).toEqual([
      {
        linkId: 1,
        contentKey: "content",
        status: "pending",
        recoveryNextAt: null,
      },
    ]);
  });

  it("reports a failure to create the job to the caller", async () => {
    await testDb.database
      .prepare(
        "CREATE TRIGGER reject BEFORE INSERT ON link_enrichments BEGIN SELECT RAISE(ABORT, 'rejected'); END",
      )
      .run();
    await expect(
      dispatchEnrichment(
        { DB: testDb.database, ENRICH_QUEUE: { send: async () => {} } },
        JOB,
      ),
    ).rejects.toThrow("rejected");
  });
});

describe("recovering enrichment jobs", () => {
  it("sets each dispatch deadline using the time of its own send", async () => {
    const start = Date.UTC(2030, 0, 1);
    let time = start;
    const clock = spyOn(Date, "now").mockImplementation(() => time);
    try {
      await recoverPendingEnrichments({
        DB: testDb.database,
        ENRICH_QUEUE: {
          send: async () => {
            time += 16 * 60 * 1000;
          },
        },
      });
    } finally {
      clock.mockRestore();
    }
    expect(await jobs()).toMatchObject([
      { linkId: 1, recoveryNextAt: start / 1000 + 900 },
      { linkId: 2, recoveryNextAt: start / 1000 + 16 * 60 + 900 },
    ]);
  });
});
