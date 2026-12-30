import { describe, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { useTestDatabase } from "../../../test/database";
import { getDb } from "../db/db";
import {
  links,
  linkScrapes,
  linkTags,
  scrapeCleanup,
  tags,
} from "../db/schema";
import { scrapingRepository } from "../scraping/repository";
import { linksRepository } from "./repository";

const testDb = useTestDatabase();
const db = () => getDb(testDb.database);
const repository = () => linksRepository(testDb.database);
const scrapes = () => scrapingRepository(testDb.database);

const newLink = (userId: string, title = "Example") => ({
  userId,
  url: "https://example.com",
  host: "example.com",
  title,
});
const addLink = (
  id: number,
  userId: string,
  values: Partial<typeof links.$inferInsert> = {},
) =>
  db()
    .insert(links)
    .values({ id, ...newLink(userId), ...values });
const addScrape = (
  linkId: number,
  values: Partial<typeof linkScrapes.$inferInsert> = {},
) =>
  db()
    .insert(linkScrapes)
    .values({ linkId, scrapeStatus: "pending", scrapeKey: "job", ...values });
const reject = (operation: string) =>
  testDb.database
    .prepare(
      `CREATE TRIGGER reject BEFORE ${operation} BEGIN SELECT RAISE(ABORT, 'rejected'); END`,
    )
    .run();
const allLinks = () => db().select().from(links).orderBy(links.id);
const allScrapes = () => db().select().from(linkScrapes);
const allCleanup = () => db().select().from(scrapeCleanup);

describe("finding links", () => {
  it("finds a link only by its ID and its owner", async () => {
    await addLink(1, "alice", { title: "One" });
    await addLink(2, "alice", { title: "Two" });
    expect(await repository().find(2, "alice")).toMatchObject({
      id: 2,
      title: "Two",
    });
    expect(await repository().find(2, "bob")).toBeUndefined();
    expect(await repository().find(3, "alice")).toBeUndefined();
  });

  // The index happens to return links in this order; the queries must not depend on it.
  for (const index of ["with", "without"]) {
    const prepareIndex = async () => {
      if (index === "without")
        await testDb.database
          .prepare("DROP INDEX links_user_created_idx")
          .run();
    };

    it(`exports the owner's links, newest first and then by ID, ${index} the index`, async () => {
      await prepareIndex();
      const time = (seconds: number) => new Date(seconds * 1000);
      await addLink(1, "alice", { title: "Same A", createdAt: time(200) });
      await addLink(2, "bob", { title: "Private", createdAt: time(200) });
      await addLink(3, "alice", { title: "Same B", createdAt: time(200) });
      await addLink(4, "alice", { title: "Old", createdAt: time(100) });
      expect(await repository().exportRows("alice")).toEqual([
        { url: "https://example.com", title: "Same B", createdAt: time(200) },
        { url: "https://example.com", title: "Same A", createdAt: time(200) },
        { url: "https://example.com", title: "Old", createdAt: time(100) },
      ]);
    });

    it(`lists the owner's links in the same order, with one row more than the page, ${index} the index`, async () => {
      await prepareIndex();
      const createdAt = new Date(200_000);
      for (const id of [1, 2, 3, 5]) await addLink(id, "alice", { createdAt });
      await addLink(4, "bob", { createdAt });
      await addLink(6, "alice", { createdAt: new Date(100_000) });
      const ids = async (page: number, limit: number) =>
        (await repository().listPage("alice", { page, limit })).map(
          (row) => row.id,
        );
      expect(await ids(1, 10)).toEqual([5, 3, 2, 1, 6]);
      expect(await ids(1, 2)).toEqual([5, 3, 2]);
      expect(await ids(2, 2)).toEqual([2, 1, 6]);
    });
  }

  it("exports at most 10,001 links", async () => {
    await testDb.database
      .prepare(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10003) INSERT INTO links(user_id, url, title, host) SELECT 'alice', 'u', 't', 'h' FROM n",
      )
      .run();
    expect(await repository().exportRows("alice")).toHaveLength(10_001);
  });

  it("limits a search to the expression and the owner", async () => {
    await addLink(1, "alice", { title: "Ocean" });
    await addLink(2, "alice", { title: "Forest" });
    await addLink(3, "bob", { title: "Ocean" });
    const found = await repository().listPage("alice", {
      page: 1,
      limit: 10,
      search: '"ocean"*',
    });
    expect(found.map((row) => row.id)).toEqual([1]);
  });

  it("reads only the owner's tags of the given links", async () => {
    await addLink(1, "alice");
    await addLink(2, "alice");
    await db()
      .insert(tags)
      .values([
        { id: 1, userId: "alice", name: "Web", normalized: "web" },
        { id: 2, userId: "bob", name: "Private", normalized: "private" },
      ]);
    await db()
      .insert(linkTags)
      .values([
        { linkId: 1, tagId: 1 },
        { linkId: 1, tagId: 2 },
        { linkId: 2, tagId: 1 },
      ]);
    expect(await repository().tagsFor("alice", [1])).toEqual([
      { linkId: 1, name: "Web" },
    ]);
  });
});

describe("saving a link", () => {
  it("gives the job to the new link when other links and search rows exist", async () => {
    await addLink(1, "alice");
    await addLink(7, "bob");
    await addScrape(7);
    // The search index then has other row IDs than the links table.
    await testDb.database
      .prepare("INSERT INTO link_search(rowid, title) VALUES (9000, 'other')")
      .run();
    const saved = await repository().create(
      newLink("alice", "New"),
      scrapes().createStatement("new-job"),
    );
    expect(saved).toMatchObject({ id: 8, userId: "alice", title: "New" });
    expect(await allScrapes()).toMatchObject([
      { linkId: 7, scrapeKey: "job" },
      { linkId: 8, scrapeKey: "new-job", scrapeStatus: "pending" },
    ]);
  });

  it("requests no scrape without a key", async () => {
    const saved = await repository().create(
      newLink("alice"),
      scrapes().createStatement(null),
    );
    expect(await allScrapes()).toMatchObject([
      { linkId: saved.id, scrapeKey: null, scrapeStatus: "not_requested" },
    ]);
  });

  for (const table of ["links", "link_scrapes"]) {
    it(`saves neither the link nor the job when the insert into ${table} fails`, async () => {
      await reject(`INSERT ON ${table}`);
      await expect(
        repository().create(newLink("alice"), scrapes().createStatement("job")),
      ).rejects.toThrow("rejected");
      expect(await allLinks()).toHaveLength(0);
      expect(await allScrapes()).toHaveLength(0);
    });
  }
});

describe("deleting a link", () => {
  const remove = (id: number, userId: string) =>
    repository().remove(id, userId, scrapes().cleanupStatement(id, userId));

  it("deletes only the given link of its owner and records only its content", async () => {
    await addLink(1, "alice");
    await addScrape(1, { scrapeContentKey: "content-1" });
    await addLink(2, "alice");
    await addScrape(2, { scrapeContentKey: "content-2" });
    expect(await remove(1, "bob")).toBe(false);
    expect(await remove(3, "alice")).toBe(false);
    expect(await allLinks()).toHaveLength(2);
    expect(await allCleanup()).toHaveLength(0);
    expect(await remove(1, "alice")).toBe(true);
    expect((await allLinks()).map((link) => link.id)).toEqual([2]);
    expect((await allCleanup()).map((record) => record.key)).toEqual([
      "content-1",
    ]);
  });

  it("deletes a link without content and records nothing", async () => {
    await addLink(1, "alice");
    await addScrape(1);
    expect(await remove(1, "alice")).toBe(true);
    expect(await allCleanup()).toHaveLength(0);
  });

  it("gives an existing cleanup record the new time", async () => {
    await addLink(1, "alice");
    await addScrape(1, { scrapeContentKey: "content" });
    await db()
      .insert(scrapeCleanup)
      .values([
        { key: "content", notBefore: 9_999_999_999 },
        { key: "other", notBefore: 9_999_999_999 },
      ]);
    const before = Math.floor(Date.now() / 1000);
    expect(await remove(1, "alice")).toBe(true);
    const records = new Map(
      (await allCleanup()).map((record) => [record.key, record.notBefore]),
    );
    expect(records.size).toBe(2);
    expect(records.get("other")).toBe(9_999_999_999);
    expect(records.get("content")).toBeGreaterThanOrEqual(before - 1);
    expect(records.get("content")).toBeLessThan(before + 60);
  });

  for (const operation of ["INSERT ON scrape_cleanup", "DELETE ON links"]) {
    it(`keeps the link and records nothing when ${operation} fails`, async () => {
      await addLink(1, "alice");
      await addScrape(1, { scrapeContentKey: "content" });
      await reject(operation);
      await expect(remove(1, "alice")).rejects.toThrow("rejected");
      expect(await allLinks()).toHaveLength(1);
      expect(await allScrapes()).toHaveLength(1);
      expect(await allCleanup()).toHaveLength(0);
    });
  }
});

describe("changing page details", () => {
  const details = {
    title: "New",
    description: "New description",
    image: "https://example.com/new.png",
  };
  // updateDetails runs the statement alone; a completed scrape runs it in its batch.
  const runStatement = async (
    ...args: Parameters<ReturnType<typeof linksRepository>["updateDetails"]>
  ) => {
    await db().batch([repository().detailsStatement(...args)]);
  };

  it("changes only the given link of its owner while the guard is true", async () => {
    await addLink(1, "alice");
    await addLink(2, "alice");
    const before = await allLinks();
    const yes = sql`1 = 1`;
    const no = sql`1 = 0`;
    expect(await repository().updateDetails(1, "alice", details, no)).toBe(
      false,
    );
    expect(await repository().updateDetails(1, "bob", details, yes)).toBe(
      false,
    );
    expect(await repository().updateDetails(3, "alice", details, yes)).toBe(
      false,
    );
    await runStatement(1, "alice", details, no);
    await runStatement(1, "bob", details, yes);
    expect(await allLinks()).toEqual(before);

    expect(await repository().updateDetails(1, "alice", details, yes)).toBe(
      true,
    );
    expect(await allLinks()).toEqual([{ ...before[0], ...details }, before[1]]);
    await runStatement(2, "alice", details, yes);
    expect(await allLinks()).toEqual(
      before.map((link) => ({ ...link, ...details })),
    );
  });

  it("accepts a lease only of this link's pending job", async () => {
    await addLink(1, "alice");
    await addLink(2, "alice");
    await addScrape(1, { scrapeLease: "mine" });
    await addScrape(2, { scrapeLease: "other" });
    const update = (linkId: number, lease: string) =>
      repository().updateDetails(
        linkId,
        "alice",
        details,
        scrapes().holdsLease(linkId, lease),
      );
    expect(await update(1, "mine")).toBe(true);
    expect(await update(1, "lost")).toBe(false);
    expect(await update(1, "other")).toBe(false);
    await db()
      .update(linkScrapes)
      .set({ scrapeStatus: "complete" })
      .where(eq(linkScrapes.linkId, 1));
    expect(await update(1, "mine")).toBe(false);
  });

  it("accepts a completed scrape only of this link with this content", async () => {
    await addLink(1, "alice");
    await addLink(2, "alice");
    await addScrape(1, { scrapeContentKey: "content-1" });
    await addScrape(2, { scrapeContentKey: "content-2" });
    const update = (linkId: number, contentKey: string) =>
      repository().updateDetails(
        linkId,
        "alice",
        details,
        scrapes().completed(linkId, contentKey),
      );
    expect(await update(1, "content-1")).toBe(true);
    expect(await update(1, "content-0")).toBe(false);
    expect(await update(1, "content-2")).toBe(false);
  });
});
