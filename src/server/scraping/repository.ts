import type { D1Database } from "@cloudflare/workers-types";
import {
  and,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { getDb, withD1Errors } from "../db/db";
import { links, linkScrapes, scrapeCleanup } from "../db/schema";
import { inAccountBatch, ownedBy, type Statement } from "../links/repository";
import type { ScrapeJob } from "./service";

const LEASE_SECONDS = 120;

/** The old policy stopped after five attempts. These codes were certainly temporary under it. */
const TEMPORARY_ERRORS = [
  "request_failed",
  "request_failed:408",
  "request_failed:429",
  "invalid_response",
  "internal_error",
  "page_unavailable:408",
  "page_unavailable:429",
];

export function scrapingRepository(database: D1Database) {
  const db = getDb(database);
  const jobExists = (...conditions: SQL[]) =>
    exists(
      db
        .select({ found: sql`1` })
        .from(linkScrapes)
        .where(and(...conditions)),
    );

  const isJob = ({ linkId, key, userId }: ScrapeJob) =>
    and(
      eq(linkScrapes.linkId, linkId),
      eq(linkScrapes.scrapeKey, key),
      ownedBy(linkScrapes.linkId, userId),
      eq(linkScrapes.scrapeStatus, "pending"),
    );
  /** The job is pending and this worker owns it. An expired lease counts until it is replaced. */
  const isHeld = (job: ScrapeJob, lease: string) =>
    and(isJob(job), eq(linkScrapes.scrapeLease, lease));
  /** No worker holds the job and its retry time has passed. */
  const isFree = (timestamp: number) =>
    and(
      or(
        isNull(linkScrapes.scrapeLeaseUntil),
        lt(linkScrapes.scrapeLeaseUntil, timestamp),
      ),
      or(
        isNull(linkScrapes.scrapeRetryAt),
        lt(linkScrapes.scrapeRetryAt, timestamp),
      ),
    );
  const forgetReferenced = (key: string) =>
    db
      .delete(scrapeCleanup)
      .where(
        and(
          eq(scrapeCleanup.key, key),
          jobExists(eq(linkScrapes.scrapeContentKey, key)),
        ),
      );
  const scheduleCleanup = (selected: SQL | undefined) =>
    db
      .insert(scrapeCleanup)
      .select(
        db
          .select({
            key: linkScrapes.scrapeContentKey,
            notBefore: sql<number>`unixepoch()`.as("not_before"),
          })
          .from(links)
          .innerJoin(linkScrapes, eq(linkScrapes.linkId, links.id))
          .where(and(selected, isNotNull(linkScrapes.scrapeContentKey))),
      )
      .onConflictDoUpdate({
        target: scrapeCleanup.key,
        set: { notBefore: sql`unixepoch()` },
      });
  const isDispatchDue = (timestamp: number) =>
    or(
      isNull(linkScrapes.recoveryNextAt),
      lte(linkScrapes.recoveryNextAt, timestamp),
    );

  return {
    /** Creates the job of the link inserted by the statement directly before this one. */
    createStatement(key: string | null): Statement {
      return db.insert(linkScrapes).values({
        linkId: sql`last_insert_rowid()`,
        scrapeKey: key,
        scrapeStatus: key ? "pending" : "not_requested",
      });
    },
    /** Schedules the content of a link for deletion. Run it before the link is deleted. */
    cleanupStatement(linkId: number, userId: string): Statement {
      return scheduleCleanup(
        and(eq(links.id, linkId), eq(links.userId, userId)),
      );
    },
    /** The same for the next links that are deleted with an account. */
    accountCleanupStatement(userId: string): Statement {
      return scheduleCleanup(inAccountBatch(links.id, userId));
    },
    /** True in SQL while this worker owns the job. */
    holdsLease(linkId: number, lease: string): SQL {
      return jobExists(
        eq(linkScrapes.linkId, linkId),
        eq(linkScrapes.scrapeStatus, "pending"),
        eq(linkScrapes.scrapeLease, lease),
      );
    },
    /** True in SQL once the job has saved exactly this content. */
    completed(linkId: number, contentKey: string): SQL {
      return jobExists(
        eq(linkScrapes.linkId, linkId),
        eq(linkScrapes.scrapeContentKey, contentKey),
      );
    },
    /** Takes the job for one worker. Of simultaneous calls only one gets it. */
    async claim(job: ScrapeJob, lease: string, timestamp: number) {
      return withD1Errors(
        db
          .update(linkScrapes)
          .set({
            scrapeLease: lease,
            scrapeLeaseUntil: timestamp + LEASE_SECONDS,
            recoveryNextAt: null,
            recoveryAttempts: 0,
          })
          .where(and(isJob(job), isFree(timestamp)))
          .returning()
          .get(),
      );
    },
    /** Releases the job for a later attempt without counting this one. */
    async defer(
      job: ScrapeJob,
      lease: string,
      retryAt: number,
    ): Promise<boolean> {
      const deferred = await withD1Errors(
        db
          .update(linkScrapes)
          .set({
            scrapeLease: null,
            scrapeLeaseUntil: null,
            scrapeRetryAt: retryAt,
          })
          .where(isHeld(job, lease))
          .returning({ linkId: linkScrapes.linkId })
          .all(),
      );
      return deferred.length > 0;
    },
    async fail(
      job: ScrapeJob,
      lease: string,
      {
        status,
        attempts,
        retryAt,
        error,
      }: {
        status: "pending" | "failed";
        attempts: number;
        retryAt: number | null;
        error: string;
      },
    ): Promise<boolean> {
      const failed = await withD1Errors(
        db
          .update(linkScrapes)
          .set({
            scrapeLease: null,
            scrapeLeaseUntil: null,
            scrapeStatus: status,
            scrapeAttempts: attempts,
            scrapeRetryAt: retryAt,
            scrapeError: error,
          })
          .where(isHeld(job, lease))
          .returning({ linkId: linkScrapes.linkId })
          .all(),
      );
      return failed.length > 0;
    },
    /**
     * Saves the result in one transaction. The order matters: the link details are only
     * written once the job is complete. In another order they would be lost without an error.
     */
    async complete(
      job: ScrapeJob,
      lease: string,
      contentKey: string,
      detailsStatement: Statement,
    ): Promise<boolean> {
      const [completed] = await withD1Errors(
        db.batch([
          db
            .update(linkScrapes)
            .set({
              scrapeStatus: "complete",
              scrapeContentKey: contentKey,
              scrapedAt: new Date(),
              scrapeLease: null,
              scrapeLeaseUntil: null,
              scrapeRetryAt: null,
              scrapeError: null,
            })
            .where(isHeld(job, lease))
            .returning({ linkId: linkScrapes.linkId }),
          detailsStatement,
          forgetReferenced(contentKey),
        ]),
      );
      return completed.length > 0;
    },
    /** Pending jobs that cron may send now, oldest link first. */
    async dueJobs(timestamp: number) {
      return withD1Errors(
        db
          .select({
            linkId: links.id,
            userId: links.userId,
            key: linkScrapes.scrapeKey,
          })
          .from(linkScrapes)
          .innerJoin(links, eq(links.id, linkScrapes.linkId))
          .where(
            and(
              eq(linkScrapes.scrapeStatus, "pending"),
              isNotNull(linkScrapes.scrapeKey),
              isDispatchDue(timestamp),
              isFree(timestamp),
            ),
          )
          .orderBy(links.createdAt, links.id)
          .limit(100)
          .all(),
      );
    },
    /** Reserves the right to send a job, and delays the next send in case this one is lost. */
    async markDispatched(
      linkId: number,
      key: string,
      timestamp: number,
    ): Promise<boolean> {
      const marked = await withD1Errors(
        db
          .update(linkScrapes)
          .set({
            recoveryNextAt: sql`${timestamp} + CASE WHEN ${linkScrapes.recoveryAttempts} >= 4 THEN 21600 ELSE 900 END`,
            recoveryAttempts: sql`${linkScrapes.recoveryAttempts} + 1`,
          })
          .where(
            and(
              eq(linkScrapes.linkId, linkId),
              eq(linkScrapes.scrapeKey, key),
              eq(linkScrapes.scrapeStatus, "pending"),
              isDispatchDue(timestamp),
              isFree(timestamp),
            ),
          )
          .returning({ linkId: linkScrapes.linkId })
          .all(),
      );
      return marked.length > 0;
    },
    /** Starts a failed job again. Returns its key. */
    async reset(linkId: number, userId: string): Promise<string | undefined> {
      const [job] = await withD1Errors(
        db
          .update(linkScrapes)
          .set({
            scrapeStatus: "pending",
            scrapeAttempts: 0,
            scrapeRetryAt: null,
            scrapeLease: null,
            scrapeLeaseUntil: null,
            scrapeError: null,
            recoveryNextAt: null,
            recoveryAttempts: 0,
          })
          .where(
            and(
              eq(linkScrapes.linkId, linkId),
              eq(linkScrapes.scrapeStatus, "failed"),
              isNotNull(linkScrapes.scrapeKey),
              ownedBy(linkScrapes.linkId, userId),
            ),
          )
          .returning({ key: linkScrapes.scrapeKey })
          .all(),
      );
      return job?.key ?? undefined;
    },
    /** Gives jobs that the old policy stopped another attempt, six to seven hours from now. */
    async rescheduleExhausted(): Promise<void> {
      await withD1Errors(
        db
          .update(linkScrapes)
          .set({
            scrapeStatus: "pending",
            scrapeRetryAt: sql`unixepoch() + 21600 + abs(random() % 3600)`,
            scrapeLease: null,
            scrapeLeaseUntil: null,
          })
          .where(
            inArray(
              linkScrapes.linkId,
              db
                .select({ linkId: linkScrapes.linkId })
                .from(linkScrapes)
                .where(
                  and(
                    eq(linkScrapes.scrapeStatus, "failed"),
                    gte(linkScrapes.scrapeAttempts, 5),
                    isNotNull(linkScrapes.scrapeKey),
                    or(
                      inArray(linkScrapes.scrapeError, TEMPORARY_ERRORS),
                      sql`${linkScrapes.scrapeError} glob 'request_failed:5[0-9][0-9]'`,
                      sql`${linkScrapes.scrapeError} glob 'page_unavailable:5[0-9][0-9]'`,
                    ),
                  ),
                )
                .orderBy(linkScrapes.linkId)
                .limit(100),
            ),
          )
          .run(),
      );
    },
    /** Written before the content, so that content no job refers to is always found. */
    async addCleanup(key: string, notBefore: number): Promise<void> {
      await withD1Errors(
        db.insert(scrapeCleanup).values({ key, notBefore }).run(),
      );
    },
    async cleanupCandidates(timestamp: number) {
      return withD1Errors(
        db
          .select()
          .from(scrapeCleanup)
          .where(lt(scrapeCleanup.notBefore, timestamp))
          .limit(100)
          .all(),
      );
    },
    async isReferenced(key: string): Promise<boolean> {
      const job = await withD1Errors(
        db
          .select({ linkId: linkScrapes.linkId })
          .from(linkScrapes)
          .where(eq(linkScrapes.scrapeContentKey, key))
          .get(),
      );
      return job !== undefined;
    },
    /** Removes the record only while a job still uses the content. */
    async forgetReferenced(key: string): Promise<void> {
      await withD1Errors(forgetReferenced(key).run());
    },
    async forgetCleanup(key: string): Promise<void> {
      await withD1Errors(
        db.delete(scrapeCleanup).where(eq(scrapeCleanup.key, key)).run(),
      );
    },
  };
}
