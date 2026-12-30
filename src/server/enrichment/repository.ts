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
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { getDb, withD1Errors } from "../db/db";
import {
  linkEnrichments,
  links,
  linkScrapes,
  linkTags,
  tags,
} from "../db/schema";
import { ownedBy, type Statement } from "../links/repository";
import type { generateEnrichment } from "./generate";
import type { EnrichmentJob } from "./service";

type Job = Omit<EnrichmentJob, "kind">;
type Result = Awaited<ReturnType<typeof generateEnrichment>>;

const LEASE_SECONDS = 300;
const ACCOUNT_BATCH_TAGS = 100;

/** The old policy stopped after five attempts. These codes were certainly temporary under it. */
const TEMPORARY_ERRORS = [
  "invalid_json",
  "invalid_response",
  "timeout",
  "processing_error",
];

/**
 * The columns a new job sets; D1 fills in the defaults of the others. An insert from a
 * select names every column of its table, so this cannot use linkEnrichments.
 */
const newEnrichment = sqliteTable("link_enrichments", {
  linkId: integer("link_id").primaryKey(),
  contentKey: text("content_key").notNull(),
});

export function enrichmentRepository(database: D1Database) {
  const db = getDb(database);
  const scrapedContent = {
    linkId: linkScrapes.linkId,
    contentKey: sql<string>`${linkScrapes.scrapeContentKey}`.as("content_key"),
  };
  const isJob = (linkId: number, contentKey: string) =>
    and(
      eq(linkEnrichments.linkId, linkId),
      eq(linkEnrichments.contentKey, contentKey),
    );
  const isPendingJob = ({ linkId, contentKey, userId }: Job) =>
    and(
      isJob(linkId, contentKey),
      eq(linkEnrichments.status, "pending"),
      ownedBy(linkEnrichments.linkId, userId),
    );
  /** The job is pending and this worker owns it. An expired lease counts until it is replaced. */
  const isHeld = (job: Job, lease: string) =>
    and(isPendingJob(job), eq(linkEnrichments.lease, lease));
  /** No worker holds the job and its retry time has come. */
  const isFree = (timestamp: number) =>
    and(
      or(
        isNull(linkEnrichments.leaseUntil),
        lt(linkEnrichments.leaseUntil, timestamp),
      ),
      or(
        isNull(linkEnrichments.retryAt),
        lte(linkEnrichments.retryAt, timestamp),
      ),
    );
  const isDispatchDue = (timestamp: number) =>
    or(
      isNull(linkEnrichments.recoveryNextAt),
      lte(linkEnrichments.recoveryNextAt, timestamp),
    );

  return {
    /** Creates the job for the current content of a link. An existing job stays as it is. */
    async ensureJob(linkId: number, contentKey: string): Promise<void> {
      await withD1Errors(
        db
          .insert(newEnrichment)
          .select(
            db
              .select(scrapedContent)
              .from(linkScrapes)
              .where(
                and(
                  eq(linkScrapes.linkId, linkId),
                  eq(linkScrapes.scrapeContentKey, contentKey),
                ),
              ),
          )
          .onConflictDoNothing({ target: newEnrichment.linkId })
          .run(),
      );
    },
    /** Creates the jobs that were not created right after a scrape. */
    async ensureMissingJobs(): Promise<void> {
      await withD1Errors(
        db
          .insert(newEnrichment)
          .select(
            db
              .select(scrapedContent)
              .from(linkScrapes)
              .where(
                and(
                  eq(linkScrapes.scrapeStatus, "complete"),
                  isNotNull(linkScrapes.scrapeContentKey),
                  notExists(
                    db
                      .select({ found: sql`1` })
                      .from(linkEnrichments)
                      .where(eq(linkEnrichments.linkId, linkScrapes.linkId)),
                  ),
                ),
              ),
          )
          .run(),
      );
    },
    async isPending(linkId: number, contentKey: string): Promise<boolean> {
      const job = await withD1Errors(
        db
          .select({ linkId: linkEnrichments.linkId })
          .from(linkEnrichments)
          .where(
            and(
              isJob(linkId, contentKey),
              eq(linkEnrichments.status, "pending"),
            ),
          )
          .get(),
      );
      return job !== undefined;
    },
    /** Takes the job for one worker. Of simultaneous calls only one gets it. */
    async claim(job: Job, lease: string, timestamp: number) {
      return withD1Errors(
        db
          .update(linkEnrichments)
          .set({
            lease,
            leaseUntil: timestamp + LEASE_SECONDS,
            recoveryNextAt: null,
            recoveryAttempts: 0,
          })
          .where(and(isPendingJob(job), isFree(timestamp)))
          .returning()
          .get(),
      );
    },
    /** True in SQL while this worker owns the job. */
    holdsLease(job: Job, lease: string): SQL {
      return exists(
        db
          .select({ found: sql`1` })
          .from(linkEnrichments)
          .where(isHeld(job, lease)),
      );
    },
    /** Releases a job the daily limit refused, without counting an attempt. */
    async defer(job: Job, lease: string, retryAt: number): Promise<boolean> {
      const deferred = await withD1Errors(
        db
          .update(linkEnrichments)
          .set({
            lease: null,
            leaseUntil: null,
            retryAt,
            lastError: "local_quota",
          })
          .where(isHeld(job, lease))
          .returning({ linkId: linkEnrichments.linkId })
          .all(),
      );
      return deferred.length > 0;
    },
    async fail(
      job: Job,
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
          .update(linkEnrichments)
          .set({
            lease: null,
            leaseUntil: null,
            status,
            attempts,
            retryAt,
            lastError: error,
          })
          .where(isHeld(job, lease))
          .returning({ linkId: linkEnrichments.linkId })
          .all(),
      );
      return failed.length > 0;
    },
    /**
     * Saves the result and its tags in one transaction, only while the lease has not
     * expired. The job goes last: it clears the lease that the tag statements check.
     */
    async complete(
      { linkId, contentKey, userId }: Job,
      lease: string,
      result: Result,
    ): Promise<boolean> {
      const holdsLease = and(
        isJob(linkId, contentKey),
        eq(linkEnrichments.lease, lease),
        gte(linkEnrichments.leaseUntil, sql`unixepoch()`),
      );
      const held = exists(
        db
          .select({ found: sql`1` })
          .from(linkEnrichments)
          .where(and(holdsLease, eq(linkEnrichments.status, "pending"))),
      );
      const statements: Statement[] = [];
      const names = result.tags.map((tag) => tag.trim()).filter(Boolean);
      for (const name of new Set(names)) {
        const normalized = name.toLocaleLowerCase("en-US");
        statements.push(
          db
            .insert(tags)
            .select(
              sql`select null, ${userId}, ${name}, ${normalized} where ${held}`,
            )
            .onConflictDoNothing({ target: [tags.userId, tags.normalized] }),
          db
            .insert(linkTags)
            .select(
              db
                .select({
                  linkId: sql<number>`${linkId}`.as("link_id"),
                  tagId: tags.id,
                })
                .from(tags)
                .where(
                  and(
                    eq(tags.userId, userId),
                    eq(tags.normalized, normalized),
                    held,
                  ),
                ),
            )
            .onConflictDoNothing({ target: [linkTags.linkId, linkTags.tagId] }),
        );
      }
      statements.push(
        db
          .update(linkEnrichments)
          .set({
            status: "complete",
            summary: result.summary,
            keyPoints: result.keyPoints,
            readingMinutes: result.readingMinutes,
            promptVersion: result.promptVersion,
            lease: null,
            leaseUntil: null,
            retryAt: null,
            lastError: null,
          })
          .where(holdsLease)
          .returning({ linkId: linkEnrichments.linkId }),
      );
      const results = await withD1Errors(
        db.batch(statements as [Statement, ...Statement[]]),
      );
      const completed = results.at(-1) as { linkId: number }[];
      return completed.length > 0;
    },
    /** Pending jobs that cron may send now, oldest link first. */
    async dueJobs(timestamp: number) {
      return withD1Errors(
        db
          .select({
            linkId: links.id,
            userId: links.userId,
            contentKey: linkEnrichments.contentKey,
          })
          .from(linkEnrichments)
          .innerJoin(links, eq(links.id, linkEnrichments.linkId))
          .where(
            and(
              eq(linkEnrichments.status, "pending"),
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
      contentKey: string,
      timestamp: number,
    ): Promise<boolean> {
      const marked = await withD1Errors(
        db
          .update(linkEnrichments)
          .set({
            recoveryNextAt: sql`${timestamp} + CASE WHEN ${linkEnrichments.recoveryAttempts} >= 4 THEN 21600 ELSE 900 END`,
            recoveryAttempts: sql`${linkEnrichments.recoveryAttempts} + 1`,
          })
          .where(
            and(
              isJob(linkId, contentKey),
              eq(linkEnrichments.status, "pending"),
              isDispatchDue(timestamp),
              isFree(timestamp),
            ),
          )
          .returning({ linkId: linkEnrichments.linkId })
          .all(),
      );
      return marked.length > 0;
    },
    /** Starts a failed job again. Returns its content key. */
    async reset(linkId: number, userId: string): Promise<string | undefined> {
      const [job] = await withD1Errors(
        db
          .update(linkEnrichments)
          .set({
            status: "pending",
            attempts: 0,
            retryAt: null,
            lease: null,
            leaseUntil: null,
            lastError: null,
            recoveryNextAt: null,
            recoveryAttempts: 0,
          })
          .where(
            and(
              eq(linkEnrichments.linkId, linkId),
              eq(linkEnrichments.status, "failed"),
              ownedBy(linkEnrichments.linkId, userId),
            ),
          )
          .returning({ contentKey: linkEnrichments.contentKey })
          .all(),
      );
      return job?.contentKey;
    },
    /** Deletes the next tags of a deleted account. Returns whether more may remain. */
    async removeTags(userId: string): Promise<boolean> {
      const deleted = await withD1Errors(
        db
          .delete(tags)
          .where(
            inArray(
              tags.id,
              db
                .select({ id: tags.id })
                .from(tags)
                .where(eq(tags.userId, userId))
                .limit(ACCOUNT_BATCH_TAGS),
            ),
          )
          .returning({ id: tags.id })
          .all(),
      );
      return deleted.length === ACCOUNT_BATCH_TAGS;
    },
    /** Gives jobs that the old policy stopped another attempt, six to seven hours from now. */
    async rescheduleExhausted(): Promise<void> {
      await withD1Errors(
        db
          .update(linkEnrichments)
          .set({
            status: "pending",
            retryAt: sql`unixepoch() + 21600 + abs(random() % 3600)`,
            lease: null,
            leaseUntil: null,
          })
          .where(
            inArray(
              linkEnrichments.linkId,
              db
                .select({ linkId: linkEnrichments.linkId })
                .from(linkEnrichments)
                .where(
                  and(
                    eq(linkEnrichments.status, "failed"),
                    gte(linkEnrichments.attempts, 5),
                    inArray(linkEnrichments.lastError, TEMPORARY_ERRORS),
                  ),
                )
                .orderBy(linkEnrichments.linkId)
                .limit(100),
            ),
          )
          .run(),
      );
    },
  };
}
