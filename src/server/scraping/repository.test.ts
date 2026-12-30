import { describe, expect, it } from "bun:test";
import { useTestDatabase } from "../../../test/database";
import { getDb } from "../db/db";
import { links, linkScrapes, scrapeCleanup } from "../db/schema";
import { linksRepository } from "../links/repository";
import { scrapingRepository } from "./repository";

const testDb = useTestDatabase();
const db = () => getDb(testDb.database);
const repository = () => scrapingRepository(testDb.database);

const NOW = 1_900_000_000;
const JOB = { linkId: 1, userId: "alice", key: "job" };
type Job = typeof JOB;
type Row = typeof linkScrapes.$inferSelect;

const addLink = (id: number, userId = "alice", createdAt = 1000) =>
  db()
    .insert(links)
    .values({
      id,
      userId,
      url: "https://example.com",
      host: "example.com",
      title: "Old title",
      createdAt: new Date(createdAt * 1000),
    });
const addScrape = (linkId: number, values: Partial<Row> = {}) =>
  db()
    .insert(linkScrapes)
    .values({ linkId, scrapeStatus: "pending", scrapeKey: "job", ...values });
const allScrapes = () =>
  db().select().from(linkScrapes).orderBy(linkScrapes.linkId);
const allLinks = () => db().select().from(links).orderBy(links.id);
const cleanupKeys = async () =>
  (await db().select().from(scrapeCleanup)).map(({ key }) => key).sort();
const reject = (operation: string) =>
  testDb.database
    .prepare(
      `CREATE TRIGGER reject BEFORE ${operation} BEGIN SELECT RAISE(ABORT, 'rejected'); END`,
    )
    .run();

const complete = (job: Job, contentKey = "content") =>
  repository().complete(
    job,
    "mine",
    contentKey,
    linksRepository(testDb.database).detailsStatement(
      job.linkId,
      job.userId,
      { title: "New title", description: "New", image: null },
      repository().completed(job.linkId, contentKey),
    ),
  );

const held: Partial<Row> = {
  scrapeLease: "mine",
  scrapeLeaseUntil: NOW + 60,
  scrapeAttempts: 2,
  scrapeError: "old_error",
};
const times: [string, Partial<Row>][] = [
  ["a lease that ends now", { scrapeLeaseUntil: NOW }],
  ["a retry time equal to now", { scrapeRetryAt: NOW }],
];
const notHeld: [string, Partial<Row>][] = [
  ["another worker's lease", { scrapeLease: "other" }],
  ["no lease", { scrapeLease: null }],
];
const changes: {
  method: string;
  row: Partial<Row>;
  run(job: Job): Promise<boolean>;
  changed: Partial<Row>;
  status: string;
  refusedRows: [string, Partial<Row>][];
  ignores?: "user" | "key";
}[] = [
  {
    method: "claim",
    row: {
      recoveryNextAt: NOW + 900,
      recoveryAttempts: 3,
      scrapeLeaseUntil: NOW - 1,
      scrapeRetryAt: NOW - 1,
    },
    run: async (job) =>
      (await repository().claim(job, "mine", NOW)) !== undefined,
    changed: {
      scrapeLease: "mine",
      scrapeLeaseUntil: NOW + 120,
      recoveryNextAt: null,
      recoveryAttempts: 0,
    },
    status: "pending",
    refusedRows: times,
  },
  {
    method: "defer",
    row: held,
    run: (job) => repository().defer(job, "mine", NOW + 60),
    changed: {
      scrapeLease: null,
      scrapeLeaseUntil: null,
      scrapeRetryAt: NOW + 60,
    },
    status: "pending",
    refusedRows: notHeld,
  },
  {
    method: "fail",
    row: held,
    run: (job) =>
      repository().fail(job, "mine", {
        status: "failed",
        attempts: 3,
        retryAt: null,
        error: "request_failed:403",
      }),
    changed: {
      scrapeLease: null,
      scrapeLeaseUntil: null,
      scrapeStatus: "failed",
      scrapeAttempts: 3,
      scrapeError: "request_failed:403",
    },
    status: "pending",
    refusedRows: notHeld,
  },
  {
    method: "complete",
    // An expired lease still counts, unlike in enrichment.
    row: { ...held, scrapeLeaseUntil: 1, scrapeRetryAt: 1 },
    run: complete,
    changed: {
      scrapeStatus: "complete",
      scrapeContentKey: "content",
      scrapedAt: expect.any(Date),
      scrapeLease: null,
      scrapeLeaseUntil: null,
      scrapeRetryAt: null,
      scrapeError: null,
    },
    status: "pending",
    refusedRows: notHeld,
  },
  {
    method: "markDispatched",
    row: {
      recoveryNextAt: NOW,
      scrapeLeaseUntil: NOW - 1,
      scrapeRetryAt: NOW - 1,
    },
    run: ({ linkId, key }) => repository().markDispatched(linkId, key, NOW),
    changed: { recoveryNextAt: NOW + 900, recoveryAttempts: 1 },
    status: "pending",
    refusedRows: [
      ...times,
      ["a dispatch time after now", { recoveryNextAt: NOW + 1 }],
    ],
    ignores: "user",
  },
  {
    method: "reset",
    row: {
      ...held,
      scrapeStatus: "failed",
      scrapeRetryAt: 1,
      recoveryNextAt: 1,
      recoveryAttempts: 3,
    },
    run: async ({ linkId, userId }) =>
      (await repository().reset(linkId, userId)) === "job",
    changed: {
      scrapeStatus: "pending",
      scrapeAttempts: 0,
      scrapeRetryAt: null,
      scrapeLease: null,
      scrapeLeaseUntil: null,
      scrapeError: null,
      recoveryNextAt: null,
      recoveryAttempts: 0,
    },
    status: "failed",
    refusedRows: [["no key", { scrapeKey: null }]],
    ignores: "key",
  },
];

for (const {
  method,
  row,
  run,
  changed,
  status,
  refusedRows,
  ignores,
} of changes) {
  describe(`${method} of a scrape job`, () => {
    it("changes exactly this job", async () => {
      // The second job differs only in its link.
      for (const id of [1, 2]) {
        await addLink(id);
        await addScrape(id, row);
      }
      const before = await allScrapes();
      expect(await run(JOB)).toBe(true);
      expect(await allScrapes()).toEqual([
        { ...before[0], ...changed },
        before[1],
      ]);
    });

    const otherStatuses = ["pending", "failed", "complete", "not_requested"]
      .filter((other) => other !== status)
      .map((other): [string, Partial<Row>] => [
        `the status ${other}`,
        { scrapeStatus: other },
      ]);
    const refused: [string, Partial<Row>, Partial<Job>][] = [
      ...[...otherStatuses, ...refusedRows].map(
        ([name, values]): [string, Partial<Row>, Partial<Job>] => [
          name,
          values,
          {},
        ],
      ),
      ["another link", {}, { linkId: 3 }],
    ];
    if (ignores !== "user")
      refused.push(["another user", {}, { userId: "bob" }]);
    if (ignores !== "key") refused.push(["another key", {}, { key: "new" }]);
    for (const [name, values, job] of refused) {
      it(`changes nothing with ${name}`, async () => {
        await addLink(1);
        await addLink(2, "bob");
        await addScrape(1, { ...row, ...values });
        await repository().addCleanup("content", 0);
        const before = [await allScrapes(), await allLinks()];
        expect(await run({ ...JOB, ...job })).toBe(false);
        expect([await allScrapes(), await allLinks()]).toEqual(before);
        expect(await cleanupKeys()).toEqual(["content"]);
      });
    }
  });
}

describe("claiming a scrape job", () => {
  it("returns the job to only one of ten simultaneous calls", async () => {
    await addLink(1);
    await addScrape(1, { scrapeAttempts: 4 });
    const claims = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        repository().claim(JOB, `worker-${i}`, NOW),
      ),
    );
    const won = claims.filter((claim) => claim !== undefined);
    expect(won).toHaveLength(1);
    expect(won).toEqual(await allScrapes());
    expect(won[0]).toMatchObject({ linkId: 1, scrapeAttempts: 4 });
  });
});

describe("completing a scrape job", () => {
  it("saves the title and removes only the record of this content", async () => {
    await addLink(1);
    await addScrape(1, held);
    for (const key of ["content", "older"])
      await repository().addCleanup(key, 0);
    expect(await complete(JOB)).toBe(true);
    expect(await allLinks()).toMatchObject([
      { title: "New title", description: "New" },
    ]);
    expect(await cleanupKeys()).toEqual(["older"]);
  });

  for (const operation of [
    "UPDATE ON link_scrapes",
    "UPDATE ON links",
    "DELETE ON scrape_cleanup",
  ]) {
    it(`saves nothing when ${operation} fails`, async () => {
      await addLink(1);
      await addScrape(1, held);
      await repository().addCleanup("content", 0);
      const before = [await allScrapes(), await allLinks()];
      await reject(operation);
      await expect(complete(JOB)).rejects.toThrow("rejected");
      expect([await allScrapes(), await allLinks()]).toEqual(before);
      expect(await cleanupKeys()).toEqual(["content"]);
    });
  }
});

describe("dispatching scrape jobs", () => {
  it("lists due jobs, oldest link first and then by ID", async () => {
    const due: Partial<Row>[] = [
      {},
      { recoveryNextAt: NOW },
      { scrapeLeaseUntil: NOW - 1 },
      { scrapeRetryAt: NOW - 1 },
    ];
    for (const [index, values] of due.entries()) {
      const id = 14 - index;
      await addLink(id, `user-${id}`, id === 12 ? 500 : 1000);
      await addScrape(id, { scrapeKey: `job-${id}`, ...values });
    }
    const notDue: Partial<Row>[] = [
      { scrapeStatus: "failed" },
      { scrapeStatus: "complete" },
      { scrapeKey: null },
      { recoveryNextAt: NOW + 1 },
      { scrapeLeaseUntil: NOW },
      { scrapeRetryAt: NOW },
    ];
    for (const [index, values] of notDue.entries()) {
      await addLink(20 + index);
      await addScrape(20 + index, values);
    }
    expect(await repository().dueJobs(NOW)).toEqual(
      [12, 11, 13, 14].map((id) => ({
        linkId: id,
        userId: `user-${id}`,
        key: `job-${id}`,
      })),
    );
  });

  it("orders links saved at the same time by ID, also when an index suggests another order", async () => {
    await testDb.database
      .prepare("CREATE INDEX by_key ON link_scrapes(scrape_status, scrape_key)")
      .run();
    for (const id of [1, 2, 3]) {
      await addLink(id);
      await addScrape(id, { scrapeKey: `key-${9 - id}` });
    }
    const due = await repository().dueJobs(NOW);
    expect(due.map((job) => job.linkId)).toEqual([1, 2, 3]);
  });

  it("lists at most 100 due jobs", async () => {
    await testDb.database.batch([
      testDb.database.prepare(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 101) INSERT INTO links(id, user_id, url, title, host) SELECT i, 'alice', 'u', 't', 'h' FROM n",
      ),
      testDb.database.prepare(
        "INSERT INTO link_scrapes(link_id, scrape_status, scrape_key) SELECT id, 'pending', 'job' FROM links",
      ),
    ]);
    expect(await repository().dueJobs(NOW)).toHaveLength(100);
  });

  it("waits longer from the fifth dispatch", async () => {
    await addLink(1);
    await addScrape(1);
    let time = NOW;
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      expect(await repository().markDispatched(1, "job", time)).toBe(true);
      const [{ recoveryNextAt }] = await allScrapes();
      delays.push(recoveryNextAt! - time);
      time = recoveryNextAt!;
    }
    expect(delays).toEqual([900, 900, 900, 900, 21600, 21600]);
  });
});

describe("rescheduling exhausted scrape jobs", () => {
  const exhausted: Partial<Row> = {
    scrapeStatus: "failed",
    scrapeAttempts: 5,
    scrapeError: "internal_error",
    scrapeLease: "old",
    scrapeLeaseUntil: 5,
  };

  it("changes only failed jobs with a key, five attempts and a temporary error", async () => {
    const rows: Partial<Row>[] = [
      {},
      { scrapeAttempts: 9, scrapeError: "request_failed:599" },
      { scrapeAttempts: 4 },
      { scrapeKey: null },
      { scrapeStatus: "complete" },
      { scrapeStatus: "not_requested" },
      { scrapeError: "request_failed:5000" },
      { scrapeError: "page_unavailable:50" },
      { scrapeError: "request_failed:5ab" },
      { scrapeError: null },
    ];
    for (const [index, values] of rows.entries()) {
      await addLink(index + 1);
      await addScrape(index + 1, { ...exhausted, ...values });
    }
    const before = await allScrapes();
    await repository().rescheduleExhausted();
    const after = await allScrapes();
    const now = Math.floor(Date.now() / 1000);
    for (const [index, row] of after.slice(0, 2).entries()) {
      expect(row).toEqual({
        ...before[index],
        scrapeStatus: "pending",
        scrapeRetryAt: expect.any(Number),
        scrapeLease: null,
        scrapeLeaseUntil: null,
      });
      expect(row.scrapeRetryAt!).toBeGreaterThan(now + 21600 - 60);
      expect(row.scrapeRetryAt!).toBeLessThan(now + 25200 + 60);
    }
    expect(after.slice(2)).toEqual(before.slice(2));
  });

  it("starts with the 100 lowest IDs and spreads their retry times", async () => {
    await testDb.database.batch([
      testDb.database.prepare(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 102) INSERT INTO links(id, user_id, url, title, host) SELECT 103 - i, 'alice', 'u', 't', 'h' FROM n",
      ),
      testDb.database.prepare(
        "INSERT INTO link_scrapes(link_id, scrape_status, scrape_key, scrape_attempts, scrape_error) SELECT id, 'failed', 'job', 5, 'internal_error' FROM links ORDER BY id DESC",
      ),
      // Without an explicit order, D1 would read this index and start with the highest IDs.
      testDb.database.prepare(
        "CREATE INDEX reverse_order ON link_scrapes(scrape_status, link_id DESC)",
      ),
    ]);
    await repository().rescheduleExhausted();
    const rows = await allScrapes();
    expect(
      rows
        .filter((row) => row.scrapeStatus === "failed")
        .map((row) => row.linkId),
    ).toEqual([101, 102]);
    expect(
      new Set(rows.slice(0, 100).map((row) => row.scrapeRetryAt)).size,
    ).toBeGreaterThan(1);
  });
});

describe("cleanup records", () => {
  it("lists at most 100 records whose time has passed", async () => {
    await repository().addCleanup("past", NOW - 1);
    await repository().addCleanup("now", NOW);
    await repository().addCleanup("future", NOW + 1);
    expect(await repository().cleanupCandidates(NOW)).toEqual([
      { key: "past", notBefore: NOW - 1 },
    ]);
    await testDb.database
      .prepare(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100) INSERT INTO scrape_cleanup SELECT 'key-' || i, 0 FROM n",
      )
      .run();
    expect(await repository().cleanupCandidates(NOW)).toHaveLength(100);
  });

  it("removes a record as referenced only while a job uses the content", async () => {
    await addLink(1);
    await addScrape(1, { scrapeContentKey: "used" });
    for (const key of ["used", "unused"]) await repository().addCleanup(key, 0);
    expect(await repository().isReferenced("used")).toBe(true);
    expect(await repository().isReferenced("unused")).toBe(false);
    await repository().forgetReferenced("unused");
    expect(await cleanupKeys()).toEqual(["unused", "used"]);
    await repository().forgetReferenced("used");
    expect(await cleanupKeys()).toEqual(["unused"]);
  });

  it("removes exactly one record", async () => {
    for (const key of ["a", "b"]) await repository().addCleanup(key, 0);
    await repository().forgetCleanup("a");
    expect(await cleanupKeys()).toEqual(["b"]);
  });
});
