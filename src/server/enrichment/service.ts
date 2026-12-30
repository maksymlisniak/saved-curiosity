import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import { pageContent } from "../content";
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
import { enrichmentRepository } from "./repository";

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

/** Deletes the next tags of a deleted account. Returns whether more may remain. */
export async function removeUserTags(
  env: { DB: D1Database },
  userId: string,
): Promise<boolean> {
  return enrichmentRepository(env.DB).removeTags(userId);
}

// A delay means the queue should redeliver; null means the message is complete.
export async function processEnrichment(
  job: EnrichmentJob,
  env: Env,
): Promise<number | null> {
  const enrichments = enrichmentRepository(env.DB);
  const lease = crypto.randomUUID();
  const claimed = await enrichments.claim(job, lease, now());
  if (!claimed) return null;
  const { text } = createProviders(env);
  let phase: EnrichmentPhase = "configuration";
  try {
    if (!text.configured) throw new Error("AI binding unavailable");
    phase = "content";
    const content = await pageContent(env.SCRAPE_CONTENT).read(job.contentKey);
    if (content.state === "missing") throw new ContentMissingError();
    if (content.state === "too_large") throw new ContentTooLargeError();
    const budget = aiBudget(env);
    const quotaTime = Date.now();
    phase = "quota";
    const reserved = await budget.reserve(
      job.userId,
      quotaTime,
      enrichments.holdsLease(job, lease),
    );
    if (!reserved) {
      const tomorrow = nextUtcDay(quotaTime);
      const deferred = await enrichments.defer(job, lease, tomorrow);
      console.info({
        event: "ai_enrichment_deferred",
        message: deferred
          ? "The application or user daily AI limit was reached."
          : "No AI attempt was reserved for a task this worker no longer owns.",
        linkId: job.linkId,
        phase: "quota",
        reason: deferred ? "local_quota" : "task_not_owned",
        retryAt: new Date(tomorrow * 1000).toISOString(),
        stateUpdated: deferred,
        nextAction: deferred
          ? "Cron can resume this task after the next UTC day begins."
          : "Task state was not updated because the lease was lost or the task was removed.",
      });
      return null;
    }
    phase = "ai";
    const result = await generateEnrichment(content.markdown, [], text);
    phase = "persistence";
    await enrichments.complete(job, lease, result);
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
    const updated = await enrichments.fail(job, lease, {
      status: retryable ? "pending" : "failed",
      attempts: quota ? claimed.attempts : attempts,
      retryAt,
      error: code,
    });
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
      nextAction: !updated
        ? "Task state was not updated because the lease was lost or the task was removed."
        : quota
          ? "Cron can resume this task after the next UTC day begins."
          : retryable
            ? "Cron recovery can retry after the recorded time."
            : "Automatic retries stopped; inspect the cause before manually retrying.",
      stateUpdated: updated,
    });
    // D1 owns scheduled recovery. Redeliver only if saving state threw an error.
    return null;
  }
}
