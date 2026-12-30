import type { D1Database } from "@cloudflare/workers-types";
import type { EnrichmentJob } from "./service";
import { errorType } from "../log";
import { enrichmentRepository } from "./repository";

type Queue = { send(job: EnrichmentJob): Promise<void> };
type Env = { DB: D1Database; ENRICH_QUEUE?: Queue };

// A completed scrape is durable even if delivery fails; cron retries pending work.
export async function dispatchEnrichment(
  env: Env,
  job: Omit<EnrichmentJob, "kind">,
) {
  const enrichments = enrichmentRepository(env.DB);
  await enrichments.ensureJob(job.linkId, job.contentKey);
  if (!env.ENRICH_QUEUE) return;
  let phase = "check_pending";
  try {
    const pending = await enrichments.isPending(job.linkId, job.contentKey);
    phase = "enqueue";
    if (pending) await env.ENRICH_QUEUE.send({ kind: "enrichment", ...job });
  } catch (error) {
    console.error({
      event: "ai_enrichment_enqueue_failed",
      message: "Could not check or enqueue AI enrichment after a scrape.",
      phase,
      errorType: errorType(error),
      linkId: job.linkId,
      nextAction: "The task remains in D1; cron can retry delivery.",
    });
  }
}

/** Starts a failed job again. Returns false when this user has no failed job for the link. */
export async function retryEnrichment(
  env: { DB: D1Database; ENRICH_QUEUE: Queue },
  userId: string,
  linkId: number,
): Promise<boolean> {
  const contentKey = await enrichmentRepository(env.DB).reset(linkId, userId);
  if (contentKey === undefined) return false;
  try {
    await env.ENRICH_QUEUE.send({
      kind: "enrichment",
      linkId,
      userId,
      contentKey,
    });
  } catch {
    console.error({
      event: "ai_enrichment_enqueue_failed",
      message: "Could not enqueue a manually retried AI task.",
      linkId,
      nextAction: "The task remains in D1; cron can retry delivery.",
    });
  }
  return true;
}

export async function recoverPendingEnrichments(env: {
  DB: D1Database;
  ENRICH_QUEUE: Queue;
}) {
  const now = () => Math.floor(Date.now() / 1000);
  const enrichments = enrichmentRepository(env.DB);
  await enrichments.rescheduleExhausted();
  await enrichments.ensureMissingJobs();
  for (const job of await enrichments.dueJobs(now())) {
    let phase = "reserve_dispatch";
    try {
      if (
        !(await enrichments.markDispatched(job.linkId, job.contentKey, now()))
      )
        continue;
      phase = "enqueue";
      await env.ENRICH_QUEUE.send({ kind: "enrichment", ...job });
    } catch (error) {
      console.error({
        event: "ai_enrichment_recovery_enqueue_failed",
        message: "Cron could not reserve or enqueue a pending AI task.",
        phase,
        linkId: job.linkId,
        errorType: errorType(error),
        nextAction:
          "The task remains in D1; a later cron run can retry delivery.",
      });
      // Continue to other jobs; this job becomes eligible after its dispatch delay.
    }
  }
}
