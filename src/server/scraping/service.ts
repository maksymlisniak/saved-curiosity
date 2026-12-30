import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import { pageContent } from "../content";
import { classifyScrapeError, ScrapeError, type ScrapePhase } from "./errors";
import type { EnrichmentJob } from "../enrichment/service";
import { dispatchEnrichment } from "../enrichment/dispatch";
import { LimitConfigError, pageCapacity } from "../limits";
import { linksRepository } from "../links/repository";
import { createProviders, type PageContent } from "../providers";
import { retryDelay } from "../retry";
import { errorType, retryDetails } from "../log";
import { fetchLinkMetadata, LinkFetchError } from "./metadata";
import { scrapingRepository } from "./repository";
import { InvalidPublicUrlError } from "../public-url";

export type ScrapeJob = { linkId: number; userId: string; key: string };
const CLEANUP_DELAY_SECONDS = 20 * 60;
const now = () => Math.floor(Date.now() / 1000);

type QueueEnv = { SCRAPE_QUEUE: { send(job: ScrapeJob): Promise<void> } };

async function send(env: QueueEnv, job: ScrapeJob, message: string) {
  try {
    await env.SCRAPE_QUEUE.send(job);
  } catch {
    console.error({
      event: "scrape_enqueue_failed",
      message,
      linkId: job.linkId,
      nextAction: "The task remains in D1; cron can retry delivery.",
    });
  }
}

/** Sends the first message after a save. A failed send is only logged. */
export async function enqueueScrape(env: QueueEnv, job: ScrapeJob) {
  await send(env, job, "Could not enqueue a scrape task.");
}

/** Starts a failed job again. Returns false when this user has no failed job for the link. */
export async function retryScrape(
  env: QueueEnv & { DB: D1Database },
  userId: string,
  linkId: number,
): Promise<boolean> {
  const key = await scrapingRepository(env.DB).reset(linkId, userId);
  if (!key) return false;
  await send(
    env,
    { linkId, userId, key },
    "Could not enqueue a manually retried scrape task.",
  );
  return true;
}

export async function recoverPendingScrapes(
  env: QueueEnv & { DB: D1Database },
) {
  const scrapes = scrapingRepository(env.DB);
  await scrapes.rescheduleExhausted();
  for (const { linkId, userId, key } of await scrapes.dueJobs(now()))
    if (key) {
      let phase = "reserve_dispatch";
      try {
        if (!(await scrapes.markDispatched(linkId, key, now()))) continue;
        phase = "enqueue";
        await env.SCRAPE_QUEUE.send({ linkId, userId, key });
      } catch (error) {
        console.error({
          event: "scrape_recovery_enqueue_failed",
          message: "Cron could not reserve or enqueue a pending scrape task.",
          phase,
          linkId,
          errorType: errorType(error),
          nextAction:
            "The task remains in D1; a later cron run can retry delivery.",
        });
        // Continue to other jobs; this job becomes eligible after its dispatch delay.
      }
    }
}

export async function cleanupScrapeObjects(env: {
  DB: D1Database;
  SCRAPE_CONTENT: R2Bucket;
}) {
  const scrapes = scrapingRepository(env.DB);
  const stored = pageContent(env.SCRAPE_CONTENT);
  for (const { key } of await scrapes.cleanupCandidates(now())) {
    if (await scrapes.isReferenced(key)) {
      await scrapes.forgetReferenced(key);
      continue;
    }
    await stored.remove(key);
    await scrapes.forgetCleanup(key);
  }
}

export async function processScrape(
  job: ScrapeJob,
  env: {
    DB: D1Database;
    SCRAPE_CONTENT: R2Bucket;
    FIRECRAWL_API_KEY: string;
    FIRECRAWL_MAX_CONCURRENCY?: string;
    FIRECRAWL_REQUESTS_PER_MINUTE?: string;
    ENRICH_QUEUE?: { send(job: EnrichmentJob): Promise<void> };
    metadataFetch?: typeof fetch;
  },
) {
  const savedLinks = linksRepository(env.DB);
  const scrapes = scrapingRepository(env.DB);
  const lease = crypto.randomUUID();
  const scrape = await scrapes.claim(job, lease, now());
  if (!scrape) return;
  const contentKey = `${job.key}/${lease}`;
  let phase: ScrapePhase = "load_link";
  try {
    const link = await savedLinks.find(job.linkId, job.userId);
    if (!link) return;
    phase = "metadata_fetch";
    let page: Awaited<ReturnType<typeof fetchLinkMetadata>>;
    try {
      page = await fetchLinkMetadata(link.url, env.metadataFetch ?? fetch);
    } catch (error) {
      if (error instanceof InvalidPublicUrlError)
        throw new ScrapeError("unsafe_redirect", false);
      if (error instanceof LinkFetchError)
        throw new ScrapeError(
          error.reason === "page_not_found"
            ? "metadata_page_not_found"
            : "metadata_fetch_failed",
          error.reason === "fetch_failed" || error.reason === "fetch_timeout",
        );
      throw error;
    }
    const metadata = {
      title: page.title || link.title,
      description: page.description || link.description,
      image: page.image || link.image,
    };
    const stillOwned = await savedLinks.updateDetails(
      job.linkId,
      job.userId,
      metadata,
      scrapes.holdsLease(job.linkId, lease),
    );
    if (!stillOwned) return;

    phase = "configuration";
    const { pages } = createProviders(env);
    if (!pages.configured) throw new ScrapeError("configuration_error", false);
    let capacity: ReturnType<typeof pageCapacity>;
    try {
      capacity = pageCapacity(env);
    } catch (error) {
      if (error instanceof LimitConfigError)
        throw new ScrapeError("configuration_error", false);
      throw error;
    }
    phase = "provider_quota";
    if (!(await capacity.reserve(lease))) {
      await scrapes.defer(job, lease, now() + 60);
      return;
    }
    phase = "provider_request";
    let content: PageContent;
    try {
      content = await pages.scrape(page.finalUrl);
    } finally {
      await capacity.release(lease);
    }
    let image = metadata.image;
    if (content.image) {
      try {
        const candidate = new URL(content.image, page.finalUrl);
        if (
          (candidate.protocol === "https:" || candidate.protocol === "http:") &&
          !candidate.username &&
          !candidate.password
        )
          image = candidate.href;
      } catch {
        /* Keep the existing image. */
      }
    }
    phase = "content_storage";
    await scrapes.addCleanup(contentKey, now() + CLEANUP_DELAY_SECONDS);
    await pageContent(env.SCRAPE_CONTENT).save(contentKey, content.markdown);
    phase = "persistence";
    await scrapes.complete(
      job,
      lease,
      contentKey,
      savedLinks.detailsStatement(
        job.linkId,
        job.userId,
        {
          title: content.title?.trim() || metadata.title,
          description: content.description?.trim() || metadata.description,
          image,
        },
        scrapes.completed(job.linkId, contentKey),
      ),
    );
    phase = "enrichment_dispatch";
    await dispatchEnrichment(env, {
      linkId: job.linkId,
      userId: job.userId,
      contentKey,
    });
  } catch (error) {
    const failure = classifyScrapeError(error, phase);
    const { retryable } = failure;
    const attempts = scrape.scrapeAttempts + 1;
    const delay = Math.max(
      retryDelay(scrape.scrapeAttempts),
      failure.retryAfterSeconds ?? 0,
    );
    const code = failure.status
      ? `${failure.reason}:${failure.status}`
      : failure.reason;
    const retryAt = retryable ? now() + delay : null;
    const updated = await scrapes.fail(job, lease, {
      status: retryable ? "pending" : "failed",
      attempts,
      retryAt,
      error: code,
    });
    console.error({
      event: "scrape_processing_failed",
      message: failure.message,
      linkId: job.linkId,
      phase,
      reason: failure.reason,
      errorType: errorType(error),
      statusSource: failure.statusSource,
      httpStatus: failure.status,
      ...retryDetails(retryable, delay, retryAt, attempts, null),
      nextAction: !updated
        ? "Task state was not updated because the lease was lost, the task completed, or the task was removed."
        : retryable
          ? "Cron recovery can retry after the recorded time."
          : "Automatic retries stopped; inspect the cause before manually retrying.",
      stateUpdated: updated,
    });
  }
}
