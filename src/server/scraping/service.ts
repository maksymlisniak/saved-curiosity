import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import { and, eq, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { pageContent } from "../content";
import { getDb, withD1Errors } from "../db/db";
import { links, linkScrapes, scrapeCleanup } from "../db/schema";
import { classifyScrapeError, ScrapeError, type ScrapePhase } from "./errors";
import type { EnrichmentJob } from "../enrichment/service";
import { dispatchEnrichment } from "../enrichment/dispatch";
import { LimitConfigError, pageCapacity } from "../limits";
import { createProviders, type PageContent } from "../providers";
import { retryDelay } from "../retry";
import { errorType, retryDetails } from "../log";
import { fetchLinkMetadata, LinkFetchError } from "./metadata";
import { InvalidPublicUrlError } from "../public-url";
import { recoverExhausted } from "../background/recover-exhausted";

export type ScrapeJob = { linkId: number; userId: string; key: string };
const LEASE_SECONDS = 120;
const CLEANUP_DELAY_SECONDS = 20 * 60;
const now = () => Math.floor(Date.now() / 1000);

export async function recoverPendingScrapes(env: {
  DB: D1Database;
  SCRAPE_QUEUE: { send(job: ScrapeJob): Promise<void> };
}) {
  await recoverExhausted(env.DB, "scrape");
  const db = getDb(env.DB);
  const time = now();
  const pending = await withD1Errors(
    db
      .select({
        id: links.id,
        userId: links.userId,
        key: linkScrapes.scrapeKey,
      })
      .from(linkScrapes)
      .innerJoin(links, eq(links.id, linkScrapes.linkId))
      .where(
        and(
          eq(linkScrapes.scrapeStatus, "pending"),
          isNotNull(linkScrapes.scrapeKey),
          or(
            isNull(linkScrapes.recoveryNextAt),
            lte(linkScrapes.recoveryNextAt, time),
          ),
          or(
            isNull(linkScrapes.scrapeLeaseUntil),
            lt(linkScrapes.scrapeLeaseUntil, now()),
          ),
          or(
            isNull(linkScrapes.scrapeRetryAt),
            lt(linkScrapes.scrapeRetryAt, now()),
          ),
        ),
      )
      .orderBy(links.createdAt, links.id)
      .limit(100)
      .all(),
  );
  for (const link of pending)
    if (link.key) {
      let phase = "reserve_dispatch";
      try {
        const dispatchTime = now();
        const [marked] = await withD1Errors(
          db
            .update(linkScrapes)
            .set({
              recoveryNextAt: sql`${dispatchTime} + CASE WHEN ${linkScrapes.recoveryAttempts} >= 4 THEN 21600 ELSE 900 END`,
              recoveryAttempts: sql`${linkScrapes.recoveryAttempts} + 1`,
            })
            .where(
              and(
                eq(linkScrapes.linkId, link.id),
                eq(linkScrapes.scrapeKey, link.key),
                eq(linkScrapes.scrapeStatus, "pending"),
                or(
                  isNull(linkScrapes.recoveryNextAt),
                  lte(linkScrapes.recoveryNextAt, dispatchTime),
                ),
                or(
                  isNull(linkScrapes.scrapeLeaseUntil),
                  lt(linkScrapes.scrapeLeaseUntil, dispatchTime),
                ),
                or(
                  isNull(linkScrapes.scrapeRetryAt),
                  lt(linkScrapes.scrapeRetryAt, dispatchTime),
                ),
              ),
            )
            .returning({ id: linkScrapes.linkId })
            .all(),
        );
        if (!marked) continue;
        phase = "enqueue";
        await env.SCRAPE_QUEUE.send({
          linkId: link.id,
          userId: link.userId,
          key: link.key,
        });
      } catch (error) {
        console.error({
          event: "scrape_recovery_enqueue_failed",
          message: "Cron could not reserve or enqueue a pending scrape task.",
          phase,
          linkId: link.id,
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
  const db = getDb(env.DB);
  const stored = pageContent(env.SCRAPE_CONTENT);
  const candidates = await withD1Errors(
    db
      .select()
      .from(scrapeCleanup)
      .where(lt(scrapeCleanup.notBefore, now()))
      .limit(100)
      .all(),
  );
  for (const candidate of candidates) {
    const referenced = await withD1Errors(
      db
        .select({ id: linkScrapes.linkId })
        .from(linkScrapes)
        .where(eq(linkScrapes.scrapeContentKey, candidate.key))
        .get(),
    );
    if (referenced) {
      await withD1Errors(
        db
          .delete(scrapeCleanup)
          .where(
            and(
              eq(scrapeCleanup.key, candidate.key),
              sql`exists (select 1 from ${linkScrapes} where ${linkScrapes.scrapeContentKey} = ${candidate.key})`,
            ),
          )
          .run(),
      );
      continue;
    }
    await stored.remove(candidate.key);
    await withD1Errors(
      db
        .delete(scrapeCleanup)
        .where(eq(scrapeCleanup.key, candidate.key))
        .run(),
    );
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
  const db = getDb(env.DB);
  const condition = and(
    eq(linkScrapes.linkId, job.linkId),
    eq(linkScrapes.scrapeKey, job.key),
    sql`exists (select 1 from ${links} where ${links.id} = ${linkScrapes.linkId} and ${links.userId} = ${job.userId})`,
  );
  const lease = crypto.randomUUID();
  const [scrape] = await withD1Errors(
    db
      .update(linkScrapes)
      .set({
        scrapeLease: lease,
        scrapeLeaseUntil: now() + LEASE_SECONDS,
        recoveryNextAt: null,
        recoveryAttempts: 0,
      })
      .where(
        and(
          condition,
          eq(linkScrapes.scrapeStatus, "pending"),
          or(
            isNull(linkScrapes.scrapeLeaseUntil),
            lt(linkScrapes.scrapeLeaseUntil, now()),
          ),
          or(
            isNull(linkScrapes.scrapeRetryAt),
            lt(linkScrapes.scrapeRetryAt, now()),
          ),
        ),
      )
      .returning()
      .all(),
  );
  if (!scrape) return;
  const owned = and(
    condition,
    eq(linkScrapes.scrapeStatus, "pending"),
    eq(linkScrapes.scrapeLease, lease),
  );
  const contentKey = `${job.key}/${lease}`;
  let phase: ScrapePhase = "load_link";
  try {
    const link = await withD1Errors(
      db
        .select()
        .from(links)
        .where(and(eq(links.id, job.linkId), eq(links.userId, job.userId)))
        .get(),
    );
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
    const updatedMetadata = await withD1Errors(
      db
        .update(links)
        .set({
          title: page.title || link.title,
          description: page.description || link.description,
          image: page.image || link.image,
        })
        .where(
          and(
            eq(links.id, job.linkId),
            eq(links.userId, job.userId),
            sql`exists (select 1 from ${linkScrapes} where ${linkScrapes.linkId} = ${links.id} and ${linkScrapes.scrapeStatus} = 'pending' and ${linkScrapes.scrapeLease} = ${lease})`,
          ),
        )
        .returning({ id: links.id })
        .all(),
    );
    if (!updatedMetadata.length) return;
    const metadataLink = {
      ...link,
      title: page.title || link.title,
      description: page.description || link.description,
      image: page.image || link.image,
    };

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
      await withD1Errors(
        db
          .update(linkScrapes)
          .set({
            scrapeLease: null,
            scrapeLeaseUntil: null,
            scrapeRetryAt: now() + 60,
          })
          .where(owned)
          .run(),
      );
      return;
    }
    phase = "provider_request";
    let content: PageContent;
    try {
      content = await pages.scrape(page.finalUrl);
    } finally {
      await capacity.release(lease);
    }
    let image = metadataLink.image;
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
    await withD1Errors(
      db
        .insert(scrapeCleanup)
        .values({ key: contentKey, notBefore: now() + CLEANUP_DELAY_SECONDS })
        .run(),
    );
    await pageContent(env.SCRAPE_CONTENT).save(contentKey, content.markdown);
    const completed = sql`exists (select 1 from ${linkScrapes} where ${linkScrapes.linkId} = ${links.id} and ${linkScrapes.scrapeContentKey} = ${contentKey})`;
    phase = "persistence";
    await withD1Errors(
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
          .where(owned),
        db
          .update(links)
          .set({
            title: content.title?.trim() || metadataLink.title,
            description:
              content.description?.trim() || metadataLink.description,
            image,
          })
          .where(
            and(
              eq(links.id, job.linkId),
              eq(links.userId, job.userId),
              completed,
            ),
          ),
        db
          .delete(scrapeCleanup)
          .where(
            and(
              eq(scrapeCleanup.key, contentKey),
              sql`exists (select 1 from ${linkScrapes} where ${linkScrapes.scrapeContentKey} = ${contentKey})`,
            ),
          ),
      ]),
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
    const updated = await withD1Errors(
      db
        .update(linkScrapes)
        .set({
          scrapeLease: null,
          scrapeLeaseUntil: null,
          scrapeStatus: retryable ? "pending" : "failed",
          scrapeAttempts: attempts,
          scrapeRetryAt: retryAt,
          scrapeError: code,
        })
        .where(owned)
        .returning({ linkId: linkScrapes.linkId })
        .all(),
    );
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
      nextAction: !updated.length
        ? "Task state was not updated because the lease was lost, the task completed, or the task was removed."
        : retryable
          ? "Cron recovery can retry after the recorded time."
          : "Automatic retries stopped; inspect the cause before manually retrying.",
      stateUpdated: updated.length > 0,
    });
  }
}
