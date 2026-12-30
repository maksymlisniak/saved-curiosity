import { describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { useTestDatabase } from "../../../test/database";
import { getDb } from "../db/db";
import {
  linkEnrichments,
  links,
  linkScrapes,
  linkTags,
  tags,
} from "../db/schema";
import { enrichmentRepository } from "./repository";

const testDb = useTestDatabase();
const db = () => getDb(testDb.database);
const repository = () => enrichmentRepository(testDb.database);

const NOW = 1_900_000_000;
const JOB = { linkId: 1, userId: "alice", contentKey: "content" };
type Job = typeof JOB;
type Row = typeof linkEnrichments.$inferSelect;

const addLink = (id: number, userId = "alice", createdAt = 1000) =>
  db()
    .insert(links)
    .values({
      id,
      userId,
      url: "https://example.com",
      host: "example.com",
      title: "Example",
      createdAt: new Date(createdAt * 1000),
    });
const addScrape = (
  linkId: number,
  values: Partial<typeof linkScrapes.$inferInsert> = {},
) =>
  db()
    .insert(linkScrapes)
    .values({
      linkId,
      scrapeStatus: "complete",
      scrapeContentKey: "content",
      ...values,
    });
const addJob = (linkId: number, values: Partial<Row> = {}) =>
  db()
    .insert(linkEnrichments)
    .values({ linkId, contentKey: "content", ...values });
const allJobs = () =>
  db().select().from(linkEnrichments).orderBy(linkEnrichments.linkId);
const tagNames = async () =>
  (await db().select().from(tags).orderBy(tags.id)).map(
    ({ userId, name, normalized }) => [userId, name, normalized],
  );
const linkedTags = async () =>
  (
    await db()
      .select({
        linkId: linkTags.linkId,
        userId: tags.userId,
        name: tags.name,
      })
      .from(linkTags)
      .innerJoin(tags, eq(tags.id, linkTags.tagId))
      .orderBy(linkTags.linkId, tags.id)
  ).map(({ linkId, userId, name }) => [linkId, userId, name]);
const reject = (operation: string) =>
  testDb.database
    .prepare(
      `CREATE TRIGGER reject BEFORE ${operation} BEGIN SELECT RAISE(ABORT, 'rejected'); END`,
    )
    .run();
const result = (...names: string[]) => ({
  summary: "Summary",
  keyPoints: ["One", "Two"],
  tags: names,
  readingMinutes: 3,
  promptVersion: "9",
});

const held: Partial<Row> = {
  lease: "mine",
  leaseUntil: 9_999_999_999,
  attempts: 2,
  lastError: "old_error",
};
const times: [string, Partial<Row>][] = [
  ["a lease that ends now", { leaseUntil: NOW }],
  ["a retry time after now", { retryAt: NOW + 1 }],
];
const notHeld: [string, Partial<Row>][] = [
  ["another worker's lease", { lease: "other" }],
  ["no lease", { lease: null }],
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
      leaseUntil: NOW - 1,
      // Due at this second, unlike in scraping.
      retryAt: NOW,
    },
    run: async (job) =>
      (await repository().claim(job, "mine", NOW)) !== undefined,
    changed: {
      lease: "mine",
      leaseUntil: NOW + 300,
      recoveryNextAt: null,
      recoveryAttempts: 0,
    },
    status: "pending",
    refusedRows: times,
  },
  {
    method: "defer",
    // Only a result needs a lease that has not expired.
    row: { ...held, leaseUntil: 1 },
    run: (job) => repository().defer(job, "mine", NOW + 60),
    changed: {
      lease: null,
      leaseUntil: null,
      retryAt: NOW + 60,
      lastError: "local_quota",
    },
    status: "pending",
    refusedRows: notHeld,
  },
  {
    method: "fail",
    row: { ...held, leaseUntil: 1 },
    run: (job) =>
      repository().fail(job, "mine", {
        status: "failed",
        attempts: 3,
        retryAt: null,
        error: "provider_error:3042",
      }),
    changed: {
      lease: null,
      leaseUntil: null,
      status: "failed",
      attempts: 3,
      lastError: "provider_error:3042",
    },
    status: "pending",
    refusedRows: notHeld,
  },
  {
    method: "markDispatched",
    row: { recoveryNextAt: NOW, leaseUntil: NOW - 1, retryAt: NOW },
    run: ({ linkId, contentKey }) =>
      repository().markDispatched(linkId, contentKey, NOW),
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
      status: "failed",
      retryAt: 1,
      recoveryNextAt: 1,
      recoveryAttempts: 3,
    },
    run: async ({ linkId, userId }) =>
      (await repository().reset(linkId, userId)) === "content",
    changed: {
      status: "pending",
      attempts: 0,
      retryAt: null,
      lease: null,
      leaseUntil: null,
      lastError: null,
      recoveryNextAt: null,
      recoveryAttempts: 0,
    },
    status: "failed",
    refusedRows: [],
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
  describe(`${method} of an enrichment job`, () => {
    it("changes exactly this job", async () => {
      // The second job differs only in its link.
      for (const id of [1, 2]) {
        await addLink(id);
        await addJob(id, row);
      }
      const before = await allJobs();
      expect(await run(JOB)).toBe(true);
      expect(await allJobs()).toEqual([
        { ...before[0], ...changed },
        before[1],
      ]);
    });

    const otherStatuses = ["pending", "failed", "complete"]
      .filter((other) => other !== status)
      .map((other): [string, Partial<Row>] => [
        `the status ${other}`,
        { status: other },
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
    if (ignores !== "key")
      refused.push(["another content key", {}, { contentKey: "new" }]);
    for (const [name, values, job] of refused) {
      it(`changes nothing with ${name}`, async () => {
        await addLink(1);
        await addLink(2, "bob");
        await addJob(1, { ...row, ...values });
        const before = await allJobs();
        expect(await run({ ...JOB, ...job })).toBe(false);
        expect(await allJobs()).toEqual(before);
      });
    }
  });
}

describe("creating enrichment jobs", () => {
  it("creates the same row as the SQL used before this repository", async () => {
    for (const id of [1, 2, 3]) {
      await addLink(id);
      await addScrape(id);
    }
    await repository().ensureJob(1, "content");
    await testDb.database
      .prepare(
        "INSERT INTO link_enrichments (link_id, content_key) SELECT link_id, scrape_content_key FROM link_scrapes WHERE link_id = 2",
      )
      .run();
    const rows = async () =>
      (
        await testDb.database
          .prepare("SELECT * FROM link_enrichments ORDER BY link_id")
          .all<Record<string, unknown>>()
      ).results;
    const [created, expected] = await rows();
    expect(Object.keys(created)).toHaveLength(14);
    expect(created).toEqual({ ...expected, link_id: 1 });
    expect(created).toMatchObject({
      content_key: "content",
      status: "pending",
      attempts: 0,
      recovery_attempts: 0,
    });
    await expect(repository().ensureMissingJobs()).resolves.toBeUndefined();
    expect((await rows())[2]).toEqual({ ...expected, link_id: 3 });
  });

  it("creates a job only for this link and its current content", async () => {
    for (const id of [1, 2]) {
      await addLink(id);
      await addScrape(id);
    }
    await repository().ensureJob(1, "outdated");
    await repository().ensureJob(3, "content");
    expect(await allJobs()).toEqual([]);
    await repository().ensureJob(1, "content");
    expect((await allJobs()).map((job) => job.linkId)).toEqual([1]);
  });

  it("leaves an existing job alone", async () => {
    await addLink(1);
    await addScrape(1);
    await addJob(1, { status: "complete", summary: "Done", contentKey: "old" });
    const before = await allJobs();
    await expect(repository().ensureJob(1, "content")).resolves.toBeUndefined();
    await expect(repository().ensureMissingJobs()).resolves.toBeUndefined();
    expect(await allJobs()).toEqual(before);
  });

  it("creates missing jobs only for completed scrapes with content", async () => {
    for (const [id, values] of [
      [1, {}],
      [2, { scrapeStatus: "pending" }],
      [3, { scrapeStatus: "failed" }],
      [4, { scrapeContentKey: null }],
      [5, { scrapeContentKey: "content-5" }],
      [6, {}],
    ] as const) {
      await addLink(id);
      await addScrape(id, values);
    }
    await addJob(6, { attempts: 4 });
    await expect(repository().ensureMissingJobs()).resolves.toBeUndefined();
    expect(await allJobs()).toMatchObject([
      { linkId: 1, contentKey: "content", attempts: 0 },
      { linkId: 5, contentKey: "content-5", attempts: 0 },
      { linkId: 6, contentKey: "content", attempts: 4 },
    ]);
  });

  it("finds a pending job only by its link, content and status", async () => {
    for (const id of [1, 2]) await addLink(id);
    await addJob(1);
    await addJob(2, { status: "complete" });
    expect(await repository().isPending(1, "content")).toBe(true);
    expect(await repository().isPending(1, "other")).toBe(false);
    expect(await repository().isPending(2, "content")).toBe(false);
    expect(await repository().isPending(3, "content")).toBe(false);
  });
});

describe("claiming an enrichment job", () => {
  it("returns the job to only one of ten simultaneous calls", async () => {
    await addLink(1);
    await addJob(1, { attempts: 4 });
    const claims = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        repository().claim(JOB, `worker-${i}`, NOW),
      ),
    );
    const won = claims.filter((claim) => claim !== undefined);
    expect(won).toHaveLength(1);
    expect(won).toEqual(await allJobs());
    expect(won[0]).toMatchObject({ linkId: 1, attempts: 4 });
  });
});

describe("completing an enrichment job", () => {
  const addTag = (id: number, userId: string, name: string) =>
    db()
      .insert(tags)
      .values({ id, userId, name, normalized: name.toLowerCase() });

  it("saves the result and changes only this job", async () => {
    for (const id of [1, 2]) {
      await addLink(id);
      await addJob(id, { ...held, retryAt: 5 });
    }
    const before = await allJobs();
    expect(await repository().complete(JOB, "mine", result())).toBe(true);
    expect(await allJobs()).toEqual([
      {
        ...before[0],
        status: "complete",
        summary: "Summary",
        keyPoints: ["One", "Two"],
        readingMinutes: 3,
        promptVersion: "9",
        lease: null,
        leaseUntil: null,
        retryAt: null,
        lastError: null,
      },
      before[1],
    ]);
    expect(await tagNames()).toEqual([]);
  });

  it("trims tags, drops empty ones and reuses those with the same lower-case name", async () => {
    await addLink(1);
    await addJob(1, held);
    await addTag(1, "alice", "Web");
    await addTag(2, "alice", "Unrelated");
    await db().insert(linkTags).values({ linkId: 1, tagId: 1 });
    await expect(
      repository().complete(
        JOB,
        "mine",
        result(" WEB ", "ÜBER", "über", "", "  "),
      ),
    ).resolves.toBe(true);
    expect(await tagNames()).toEqual([
      ["alice", "Web", "web"],
      ["alice", "Unrelated", "unrelated"],
      ["alice", "ÜBER", "über"],
    ]);
    expect(await linkedTags()).toEqual([
      [1, "alice", "Web"],
      [1, "alice", "ÜBER"],
    ]);
  });

  it("lets two users have the same tag", async () => {
    for (const [id, userId] of [
      [1, "alice"],
      [2, "bob"],
    ] as const) {
      await addLink(id, userId);
      await addJob(id, held);
      await repository().complete(
        { ...JOB, linkId: id, userId },
        "mine",
        result("Web"),
      );
    }
    expect(await linkedTags()).toEqual([
      [1, "alice", "Web"],
      [2, "bob", "Web"],
    ]);
  });

  for (const [name, values, job] of [
    ["another worker's lease", { lease: "other" }, {}],
    ["no lease", { lease: null }, {}],
    ["an expired lease", { leaseUntil: 1 }, {}],
    ["another content key", {}, { contentKey: "new" }],
    // The second link has a job with the same key and lease.
    ["the lease of another link", { lease: "other" }, {}],
  ] as const) {
    it(`saves neither the result nor tags with ${name}`, async () => {
      await addLink(1);
      await addJob(1, { ...held, ...values });
      if (name === "the lease of another link") {
        await addLink(2);
        await addJob(2, held);
      }
      // "Web" could be linked, "New" could be created.
      await addTag(1, "alice", "Web");
      const before = await allJobs();
      const changed = await repository().complete(
        { ...JOB, ...job },
        "mine",
        result("Web", "New"),
      );
      expect(await tagNames()).toEqual([["alice", "Web", "web"]]);
      expect(await linkedTags()).toEqual([]);
      expect(await allJobs()).toEqual(before);
      expect(changed).toBe(false);
    });
  }

  it("checks the lease against the database clock, not the worker's", async () => {
    await addLink(1);
    await addJob(1, held);
    const clock = spyOn(Date, "now").mockImplementation(
      () => (held.leaseUntil! + 1) * 1000,
    );
    try {
      expect(await repository().complete(JOB, "mine", result("Web"))).toBe(
        true,
      );
    } finally {
      clock.mockRestore();
    }
    expect(await linkedTags()).toEqual([[1, "alice", "Web"]]);
  });

  it("saves no tags for a job that is no longer pending", async () => {
    await addLink(1);
    await addJob(1, { ...held, status: "failed" });
    await addTag(1, "alice", "Web");
    await repository().complete(JOB, "mine", result("Web", "New"));
    expect(await tagNames()).toEqual([["alice", "Web", "web"]]);
    expect(await linkedTags()).toEqual([]);
  });

  for (const operation of [
    "INSERT ON tags",
    "INSERT ON link_tags",
    "UPDATE ON link_enrichments",
  ]) {
    it(`saves nothing when ${operation} fails`, async () => {
      await addLink(1);
      await addJob(1, held);
      const before = await allJobs();
      await reject(operation);
      await expect(
        repository().complete(JOB, "mine", result("Web")),
      ).rejects.toThrow("rejected");
      expect(await tagNames()).toEqual([]);
      expect(await linkedTags()).toEqual([]);
      expect(await allJobs()).toEqual(before);
    });
  }
});

describe("dispatching enrichment jobs", () => {
  it("lists due jobs, oldest link first and then by ID", async () => {
    const due: Partial<Row>[] = [
      {},
      { recoveryNextAt: NOW },
      { leaseUntil: NOW - 1 },
      { retryAt: NOW },
    ];
    for (const [index, values] of due.entries()) {
      const id = 14 - index;
      await addLink(id, `user-${id}`, id === 12 ? 500 : 1000);
      await addJob(id, { contentKey: `content-${id}`, ...values });
    }
    const notDue: Partial<Row>[] = [
      { status: "failed" },
      { status: "complete" },
      { recoveryNextAt: NOW + 1 },
      { leaseUntil: NOW },
      { retryAt: NOW + 1 },
    ];
    for (const [index, values] of notDue.entries()) {
      await addLink(20 + index);
      await addJob(20 + index, values);
    }
    expect(await repository().dueJobs(NOW)).toEqual(
      [12, 11, 13, 14].map((id) => ({
        linkId: id,
        userId: `user-${id}`,
        contentKey: `content-${id}`,
      })),
    );
  });

  it("orders links saved at the same time by ID, also when an index suggests another order", async () => {
    await testDb.database
      .prepare("CREATE INDEX by_key ON link_enrichments(status, content_key)")
      .run();
    for (const id of [1, 2, 3]) {
      await addLink(id);
      await addJob(id, { contentKey: `key-${9 - id}` });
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
        "INSERT INTO link_enrichments(link_id, content_key) SELECT id, 'content' FROM links",
      ),
    ]);
    expect(await repository().dueJobs(NOW)).toHaveLength(100);
  });

  it("waits longer from the fifth dispatch", async () => {
    await addLink(1);
    await addJob(1);
    let time = NOW;
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      expect(await repository().markDispatched(1, "content", time)).toBe(true);
      const [{ recoveryNextAt }] = await allJobs();
      delays.push(recoveryNextAt! - time);
      time = recoveryNextAt!;
    }
    expect(delays).toEqual([900, 900, 900, 900, 21600, 21600]);
  });
});

describe("rescheduling exhausted enrichment jobs", () => {
  const exhausted: Partial<Row> = {
    status: "failed",
    attempts: 5,
    lastError: "timeout",
    lease: "old",
    leaseUntil: 5,
  };

  it("changes only failed jobs with five attempts and a temporary error", async () => {
    const rows: Partial<Row>[] = [
      {},
      { attempts: 9, lastError: "invalid_json" },
      { attempts: 4 },
      { status: "complete" },
      { lastError: "provider_error:3040" },
      { lastError: null },
    ];
    for (const [index, values] of rows.entries()) {
      await addLink(index + 1);
      await addJob(index + 1, { ...exhausted, ...values });
    }
    const before = await allJobs();
    await repository().rescheduleExhausted();
    const after = await allJobs();
    const now = Math.floor(Date.now() / 1000);
    for (const [index, row] of after.slice(0, 2).entries()) {
      expect(row).toEqual({
        ...before[index],
        status: "pending",
        retryAt: expect.any(Number),
        lease: null,
        leaseUntil: null,
      });
      expect(row.retryAt!).toBeGreaterThan(now + 21600 - 60);
      expect(row.retryAt!).toBeLessThan(now + 25200 + 60);
    }
    expect(after.slice(2)).toEqual(before.slice(2));
  });

  it("starts with the 100 lowest IDs and spreads their retry times", async () => {
    await testDb.database.batch([
      testDb.database.prepare(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 102) INSERT INTO links(id, user_id, url, title, host) SELECT 103 - i, 'alice', 'u', 't', 'h' FROM n",
      ),
      testDb.database.prepare(
        "INSERT INTO link_enrichments(link_id, content_key, status, attempts, last_error) SELECT id, 'content', 'failed', 5, 'timeout' FROM links ORDER BY id DESC",
      ),
      // Without an explicit order, D1 would read this index and start with the highest IDs.
      testDb.database.prepare(
        "CREATE INDEX reverse_order ON link_enrichments(status, link_id DESC)",
      ),
    ]);
    await repository().rescheduleExhausted();
    const rows = await allJobs();
    expect(
      rows.filter((row) => row.status === "failed").map((row) => row.linkId),
    ).toEqual([101, 102]);
    expect(
      new Set(rows.slice(0, 100).map((row) => row.retryAt)).size,
    ).toBeGreaterThan(1);
  });
});
