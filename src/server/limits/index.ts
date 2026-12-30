import type { D1Database } from "@cloudflare/workers-types";
import { and, count, eq, gt, lt, sql, type SQL } from "drizzle-orm";
import { getDb, withD1Errors } from "../db/db";
import {
  aiDailyUsage,
  aiUserDailyUsage,
  firecrawlReservations,
} from "../db/schema";

const DEFAULT_AI_DAILY_REQUESTS = 5;
const AI_DAILY_REQUESTS_PER_USER = 15;
const DEFAULT_PAGE_CONCURRENCY = 2;
const DEFAULT_PAGE_REQUESTS_PER_MINUTE = 10;
const PAGE_RATE_WINDOW_MS = 60_000;
const PAGE_HOLD_MS = 120_000;

export class LimitConfigError extends Error {}

/** Undefined for anything other than a positive whole number. */
const parseLimit = (value: string | undefined) =>
  value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
    ? Number(value)
    : undefined;

const utcDay = (timestamp: number) =>
  new Date(timestamp).toISOString().slice(0, 10);

/** A missing or malformed limit falls back to the default. */
export function aiBudget(env: {
  DB: D1Database;
  AI_DAILY_REQUEST_LIMIT?: string;
}) {
  const db = getDb(env.DB);
  const daily =
    parseLimit(env.AI_DAILY_REQUEST_LIMIT) ?? DEFAULT_AI_DAILY_REQUESTS;
  return {
    daily,
    /**
     * Database triggers add the reservation to the shared total. With a condition, nothing
     * is reserved unless it is true at the moment of the write.
     */
    async reserve(
      userId: string,
      timestamp: number,
      condition: SQL = sql`true`,
    ): Promise<boolean> {
      const day = utcDay(timestamp);
      // The check and the write are one statement, so simultaneous calls cannot pass a limit.
      const reserved = await withD1Errors(
        db
          .insert(aiUserDailyUsage)
          .select(
            sql`select ${day}, ${userId}, 1 where coalesce((select ${aiDailyUsage.requests} from ${aiDailyUsage} where ${eq(aiDailyUsage.day, day)}), 0) < ${daily} and ${condition}`,
          )
          .onConflictDoUpdate({
            target: [aiUserDailyUsage.day, aiUserDailyUsage.userId],
            set: { requests: sql`${aiUserDailyUsage.requests} + 1` },
            setWhere: lt(aiUserDailyUsage.requests, AI_DAILY_REQUESTS_PER_USER),
          })
          .returning({ requests: aiUserDailyUsage.requests })
          .get(),
      );
      return reserved !== undefined;
    },
    /** Deletes the counts of one user. The shared total has no delete trigger, so it stays. */
    async forget(userId: string): Promise<void> {
      await withD1Errors(
        db
          .delete(aiUserDailyUsage)
          .where(eq(aiUserDailyUsage.userId, userId))
          .run(),
      );
    },
    async used(
      timestamp: number,
    ): Promise<{ requests: number; users: number }> {
      const day = utcDay(timestamp);
      const [total, active] = await Promise.all([
        withD1Errors(
          db
            .select({ requests: aiDailyUsage.requests })
            .from(aiDailyUsage)
            .where(eq(aiDailyUsage.day, day))
            .get(),
        ),
        withD1Errors(
          db
            .select({ users: count() })
            .from(aiUserDailyUsage)
            .where(
              and(
                eq(aiUserDailyUsage.day, day),
                gt(aiUserDailyUsage.requests, 0),
              ),
            )
            .get(),
        ),
      ]);
      return { requests: total?.requests ?? 0, users: active?.users ?? 0 };
    },
  };
}

/** Throws LimitConfigError for a malformed limit, before any query. */
export function pageCapacity(env: {
  DB: D1Database;
  FIRECRAWL_MAX_CONCURRENCY?: string;
  FIRECRAWL_REQUESTS_PER_MINUTE?: string;
}) {
  const limitOr = (value: string | undefined, fallback: number) => {
    if (value === undefined) return fallback;
    const limit = parseLimit(value);
    if (limit === undefined)
      throw new LimitConfigError("A page request limit is not valid.");
    return limit;
  };
  const concurrency = limitOr(
    env.FIRECRAWL_MAX_CONCURRENCY,
    DEFAULT_PAGE_CONCURRENCY,
  );
  const perMinute = limitOr(
    env.FIRECRAWL_REQUESTS_PER_MINUTE,
    DEFAULT_PAGE_REQUESTS_PER_MINUTE,
  );
  const db = getDb(env.DB);
  return {
    async reserve(id: string): Promise<boolean> {
      const timestamp = Date.now();
      const windowStart = timestamp - PAGE_RATE_WINDOW_MS;
      await withD1Errors(
        db
          .delete(firecrawlReservations)
          .where(
            and(
              lt(firecrawlReservations.startedAt, windowStart),
              lt(firecrawlReservations.activeUntil, timestamp),
            ),
          )
          .run(),
      );
      // The checks and the write are one statement, so simultaneous calls cannot pass a limit.
      const reserved = await withD1Errors(
        db
          .insert(firecrawlReservations)
          .select(
            sql`select ${id}, ${timestamp}, ${timestamp + PAGE_HOLD_MS} where (select count(*) from ${firecrawlReservations} where ${gt(firecrawlReservations.startedAt, windowStart)}) < ${perMinute} and (select count(*) from ${firecrawlReservations} where ${gt(firecrawlReservations.activeUntil, timestamp)}) < ${concurrency}`,
          )
          .returning({ id: firecrawlReservations.id })
          .get(),
      );
      return reserved !== undefined;
    },
    /** The request still counts towards the rate limit. */
    async release(id: string): Promise<void> {
      await withD1Errors(
        db
          .update(firecrawlReservations)
          .set({ activeUntil: Date.now() })
          .where(eq(firecrawlReservations.id, id))
          .run(),
      );
    },
  };
}
