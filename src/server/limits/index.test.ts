import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { D1Database } from "@cloudflare/workers-types";
import { useTestDatabase } from "../../../test/database";
import { getDb } from "../db/db";
import {
  aiDailyUsage,
  aiUserDailyUsage,
  firecrawlReservations,
} from "../db/schema";
import { aiBudget, LimitConfigError, pageCapacity } from "./index";

const testDb = useTestDatabase();
const time = Date.UTC(2030, 0, 1, 12);
const day = "2030-01-01";
const count = (results: boolean[]) => results.filter(Boolean).length;
const malformed = ["", "0", "-1", "01", "1.5", "abc", "9".repeat(20)];

describe("daily AI budget", () => {
  const budget = (limit?: string) =>
    aiBudget({ DB: testDb.database, AI_DAILY_REQUEST_LIMIT: limit });

  it("keeps simultaneous reservations of one user within 15 a day", async () => {
    const { reserve } = budget("50");
    const results = await Promise.all(
      Array.from({ length: 20 }, () => reserve("alice", time)),
    );
    expect(count(results)).toBe(15);
    const db = getDb(testDb.database);
    expect(await db.select().from(aiUserDailyUsage)).toEqual([
      { day, userId: "alice", requests: 15 },
    ]);
    expect(await db.select().from(aiDailyUsage)).toEqual([
      { day, requests: 15 },
    ]);
    expect(await reserve("bob", time)).toBe(true);
  });

  it("keeps simultaneous reservations of all users within the shared limit", async () => {
    const { reserve, used } = budget("7");
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        reserve(`user-${index % 10}`, time),
      ),
    );
    expect(count(results)).toBe(7);
    expect((await used(time)).requests).toBe(7);
  });

  it("starts a new budget with the UTC day of the given timestamp", async () => {
    const { reserve } = budget("1");
    const midnight = Date.UTC(2030, 0, 2);
    expect(await reserve("alice", midnight - 1)).toBe(true);
    expect(await reserve("alice", midnight - 1)).toBe(false);
    expect(await reserve("alice", midnight)).toBe(true);
  });

  it("reads the configured limit and falls back to 5 for a missing or malformed one", () => {
    expect(budget("50").daily).toBe(50);
    for (const value of [undefined, ...malformed])
      expect([value, budget(value).daily]).toEqual([value, 5]);
  });

  it("applies the fallback to reservations", async () => {
    const { reserve } = budget("abc");
    const results = await Promise.all(
      Array.from({ length: 6 }, () => reserve("alice", time)),
    );
    expect(count(results)).toBe(5);
  });

  it("reports the requests and active users of one day", async () => {
    const { reserve, used } = budget("50");
    expect(await used(time)).toEqual({ requests: 0, users: 0 });
    await reserve("alice", time);
    await reserve("alice", time);
    await reserve("bob", time);
    await reserve("carol", time - 86_400_000);
    await getDb(testDb.database)
      .insert(aiUserDailyUsage)
      .values({ day, userId: "idle", requests: 0 });
    expect(await used(time)).toEqual({ requests: 3, users: 2 });
  });
});

describe("page capacity", () => {
  let clock: ReturnType<typeof spyOn<DateConstructor, "now">> | undefined;
  const setTime = (value: number) => {
    clock?.mockRestore();
    clock = spyOn(Date, "now").mockImplementation(() => value);
  };
  afterEach(() => {
    clock?.mockRestore();
    clock = undefined;
  });
  const capacity = (concurrency?: string, perMinute?: string) =>
    pageCapacity({
      DB: testDb.database,
      FIRECRAWL_MAX_CONCURRENCY: concurrency,
      FIRECRAWL_REQUESTS_PER_MINUTE: perMinute,
    });
  const reserveMany = (
    { reserve }: ReturnType<typeof pageCapacity>,
    length: number,
  ) =>
    Promise.all(Array.from({ length }, (_, index) => reserve(`job-${index}`)));
  const reservations = () =>
    getDb(testDb.database)
      .select()
      .from(firecrawlReservations)
      .orderBy(firecrawlReservations.id);

  it("keeps simultaneous reservations within the concurrency limit", async () => {
    setTime(time);
    expect(count(await reserveMany(capacity("3", "50"), 20))).toBe(3);
    const saved = await reservations();
    expect(saved).toHaveLength(3);
    for (const reservation of saved)
      expect(reservation).toMatchObject({
        startedAt: time,
        activeUntil: time + 120_000,
      });
  });

  it("keeps simultaneous reservations within the limit per minute", async () => {
    expect(count(await reserveMany(capacity("50", "4"), 20))).toBe(4);
  });

  it("uses 2 at once and 10 per minute when nothing is configured", async () => {
    setTime(time);
    const pages = capacity();
    expect(count(await reserveMany(pages, 5))).toBe(2);
    await getDb(testDb.database).delete(firecrawlReservations);
    let started = 0;
    for (let index = 0; index < 12; index++) {
      const id = `next-${index}`;
      if (await pages.reserve(id)) started++;
      await pages.release(id);
    }
    expect(started).toBe(10);
  });

  it("lets another request start after a release", async () => {
    setTime(time);
    const { reserve, release } = capacity("1");
    expect(await reserve("first")).toBe(true);
    expect(await reserve("second")).toBe(false);
    await release("unknown");
    expect(await reserve("second")).toBe(false);
    await release("first");
    expect(await reserve("second")).toBe(true);
  });

  it("counts a released request for 60 seconds", async () => {
    setTime(time);
    const { reserve, release } = capacity("2", "1");
    expect(await reserve("first")).toBe(true);
    await release("first");
    setTime(time + 59_999);
    expect(await reserve("second")).toBe(false);
    setTime(time + 60_000);
    expect(await reserve("second")).toBe(true);
  });

  it("frees the capacity of a request that was never released after 120 seconds", async () => {
    setTime(time);
    const { reserve } = capacity("1");
    expect(await reserve("stopped")).toBe(true);
    setTime(time + 119_999);
    expect(await reserve("next")).toBe(false);
    setTime(time + 120_000);
    expect(await reserve("next")).toBe(true);
  });

  it("removes only reservations that are both old and inactive, even without capacity", async () => {
    setTime(time);
    const active = {
      id: "active",
      startedAt: time - 90_000,
      activeUntil: time + 30_000,
    };
    const recent = {
      id: "recent",
      startedAt: time - 30_000,
      activeUntil: time - 20_000,
    };
    await getDb(testDb.database)
      .insert(firecrawlReservations)
      .values([
        active,
        { id: "old", startedAt: time - 60_001, activeUntil: time - 1 },
        recent,
      ]);
    expect(await capacity("1").reserve("next")).toBe(false);
    expect(await reservations()).toEqual([active, recent]);
  });

  it("rejects each malformed limit before any query", () => {
    const unusable = new Proxy({} as D1Database, {
      get: (_, key) => {
        throw new Error(`The database was used: ${String(key)}`);
      },
    });
    for (const variable of [
      "FIRECRAWL_MAX_CONCURRENCY",
      "FIRECRAWL_REQUESTS_PER_MINUTE",
    ])
      for (const value of malformed)
        expect(() => pageCapacity({ DB: unusable, [variable]: value })).toThrow(
          LimitConfigError,
        );
  });
});
