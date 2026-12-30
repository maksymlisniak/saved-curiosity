import { and, eq, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import { getDb, withD1Errors } from "../db/db";
import { linkEnrichments, links } from "../db/schema";
import { generateEnrichment, ENRICHMENT_MODEL } from "./generate";
import { errorType, retryDetails } from "../log";
import {
  ContentMissingError,
  ContentTooLargeError,
  classifyEnrichmentError,
  type EnrichmentPhase,
} from "./errors";
import { aiBudget } from "../limits";
import { createProviders, TextError, type ProviderEnv } from "../providers";
import { nextUtcDay, retryDelay } from "../retry";

export type EnrichmentJob = {
  kind: "enrichment";
  linkId: number;
  userId: string;
  contentKey: string;
};
type Env = {
  DB: D1Database;
  SCRAPE_CONTENT: R2Bucket;
  AI?: ProviderEnv["AI"];
  AI_DAILY_REQUEST_LIMIT?: string;
};
const now = () => Math.floor(Date.now() / 1000);
const MAX_STORED_CONTENT_BYTES = 4 * 1024 * 1024;

// A delay means the queue should redeliver; null means the message is complete.
export async function processEnrichment(
  job: EnrichmentJob,
  env: Env,
): Promise<number | null> {
  const db = getDb(env.DB);
  const time = now();
  const lease = crypto.randomUUID();
  const condition = and(
    eq(linkEnrichments.linkId, job.linkId),
    eq(linkEnrichments.contentKey, job.contentKey),
    eq(linkEnrichments.status, "pending"),
    sql`exists (select 1 from ${links} where ${links.id} = ${job.linkId} and ${links.userId} = ${job.userId})`,
  );
  const [claimed] = await withD1Errors(
    db
      .update(linkEnrichments)
      .set({
        lease,
        leaseUntil: time + 300,
        recoveryNextAt: null,
        recoveryAttempts: 0,
      })
      .where(
        and(
          condition,
          or(
            isNull(linkEnrichments.leaseUntil),
            lt(linkEnrichments.leaseUntil, time),
          ),
          or(
            isNull(linkEnrichments.retryAt),
            lte(linkEnrichments.retryAt, time),
          ),
        ),
      )
      .returning()
      .all(),
  );
  if (!claimed) return null;
  const owned = and(condition, eq(linkEnrichments.lease, lease));
  const { text } = createProviders(env);
  let phase: EnrichmentPhase = "configuration";
  try {
    if (!text.configured) throw new Error("AI binding unavailable");
    phase = "content";
    const object = await env.SCRAPE_CONTENT.get(job.contentKey);
    if (!object) throw new ContentMissingError();
    if (object.size > MAX_STORED_CONTENT_BYTES)
      throw new ContentTooLargeError();
    const markdown = await object.text();
    const budget = aiBudget(env);
    const quotaTime = Date.now();
    phase = "quota";
    const reserved = await budget.reserve(job.userId, quotaTime);
    if (!reserved) {
      const tomorrow = nextUtcDay(quotaTime);
      const deferred = await withD1Errors(
        db
          .update(linkEnrichments)
          .set({
            lease: null,
            leaseUntil: null,
            retryAt: tomorrow,
            lastError: "local_quota",
          })
          .where(owned)
          .returning({ linkId: linkEnrichments.linkId })
          .all(),
      );
      console.info({
        event: "ai_enrichment_deferred",
        message: "The application or user daily AI limit was reached.",
        linkId: job.linkId,
        phase: "quota",
        reason: "local_quota",
        retryAt: new Date(tomorrow * 1000).toISOString(),
        stateUpdated: deferred.length > 0,
        nextAction: deferred.length
          ? "Cron can resume this task after the next UTC day begins."
          : "Task state was not updated because the lease was lost or the task was removed.",
      });
      return null;
    }
    phase = "ai";
    const result = await generateEnrichment(markdown, [], text);
    phase = "persistence";
    const isOwned =
      "EXISTS (SELECT 1 FROM link_enrichments WHERE link_id = ? AND content_key = ? AND status = 'pending' AND lease = ? AND lease_until >= unixepoch())";
    const fence = [job.linkId, job.contentKey, lease];
    const statements = [];
    for (const name of new Set(
      result.tags.map((tag) => tag.trim()).filter(Boolean),
    )) {
      const normalized = name.toLocaleLowerCase("en-US");
      statements.push(
        env.DB.prepare(
          `INSERT INTO tags (user_id, name, normalized) SELECT ?, ?, ? WHERE ${isOwned} ON CONFLICT(user_id, normalized) DO NOTHING`,
        ).bind(job.userId, name, normalized, ...fence),
      );
      statements.push(
        env.DB.prepare(
          `INSERT INTO link_tags (link_id, tag_id) SELECT ?, id FROM tags WHERE user_id = ? AND normalized = ? AND ${isOwned} ON CONFLICT(link_id, tag_id) DO NOTHING`,
        ).bind(job.linkId, job.userId, normalized, ...fence),
      );
    }
    statements.push(
      env.DB.prepare(
        `UPDATE link_enrichments SET status = 'complete', summary = ?, key_points = ?, reading_minutes = ?, prompt_version = ?, lease = NULL, lease_until = NULL, retry_at = NULL, last_error = NULL WHERE link_id = ? AND content_key = ? AND lease = ? AND lease_until >= unixepoch()`,
      ).bind(
        result.summary,
        JSON.stringify(result.keyPoints),
        result.readingMinutes,
        result.promptVersion,
        ...fence,
      ),
    );
    await env.DB.batch(statements);
    return null;
  } catch (error) {
    const failure = classifyEnrichmentError(error, phase);
    const attempts = claimed.attempts + 1;
    const quota = failure.retry === "next_day";
    const retryable = failure.retry !== "never";
    const delay = quota
      ? Math.max(1, nextUtcDay() - now())
      : retryDelay(claimed.attempts);
    const code = failure.code
      ? `${failure.reason}:${failure.code}`
      : failure.reason;
    const retryAt = retryable ? now() + delay : null;
    const updated = await withD1Errors(
      db
        .update(linkEnrichments)
        .set({
          lease: null,
          leaseUntil: null,
          status: retryable ? "pending" : "failed",
          attempts: quota ? claimed.attempts : attempts,
          retryAt,
          lastError: code,
        })
        .where(owned)
        .returning({ linkId: linkEnrichments.linkId })
        .all(),
    );
    const source = phase === "ai" ? text.describe(ENRICHMENT_MODEL) : undefined;
    console.error({
      event: "ai_enrichment_failed",
      message: failure.message,
      linkId: job.linkId,
      phase,
      category: failure.reason,
      errorType: errorType(error),
      provider: source?.provider,
      model: source?.model,
      providerCode: failure.code,
      responseChars:
        error instanceof TextError ? error.responseChars : undefined,
      responseWasFenced: error instanceof TextError ? error.fenced : undefined,
      validationField: failure.validation?.field,
      validationCode: failure.validation?.code,
      incrementsAttemptCount: !quota,
      ...retryDetails(retryable, delay, retryAt, attempts, null),
      nextAction: !updated.length
        ? "Task state was not updated because the lease was lost or the task was removed."
        : quota
          ? "Cron can resume this task after the next UTC day begins."
          : retryable
            ? "Cron recovery can retry after the recorded time."
            : "Automatic retries stopped; inspect the cause before manually retrying.",
      stateUpdated: updated.length > 0,
    });
    // D1 owns scheduled recovery. Redeliver only if saving state threw an error.
    return null;
  }
}
