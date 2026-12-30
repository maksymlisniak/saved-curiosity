import { Hono } from "hono";
import {
  isAccountDeletion,
  processAccountDeletion,
  type AccountDeletionJob,
} from "./account/deletion";
import { clerkWebhook } from "./account/webhook";
import { adminRoutes } from "./admin/routes";
import { errorType } from "./log";
import { deadLetterTask, recordDeadLetter } from "./background/dead-letters";
import { createLinksRoutes } from "./links/routes";
import {
  authenticateWithClerk,
  checkAuthConfig,
  requireUser,
  type AppEnv,
} from "./middlewares/auth";
import * as scraping from "./scraping";
import * as enrichment from "./enrichment";
import type { MessageBatch } from "@cloudflare/workers-types";
// import { protectStaging } from "./middleware/auth";
const app = new Hono<AppEnv>();

app.route("/admin", adminRoutes);
app.get("/api/health", (c) => c.json("Healthy"));
app.route("/api/webhooks/clerk", clerkWebhook);
app.use("/api/links/*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
});
app.use("/api/links/*", checkAuthConfig, authenticateWithClerk, requireUser);
app.route("/api/links", createLinksRoutes());

async function scheduledStep(name: string, run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    console.error({
      event: "background_scheduled_step_failed",
      message: "A scheduled background maintenance step failed.",
      step: name,
      errorType: errorType(error),
      nextAction: "The next scheduled run can try this step again.",
    });
    throw error;
  }
}

export { app };
export default {
  fetch: app.fetch,
  async scheduled(_event: unknown, env: AppEnv["Bindings"]) {
    try {
      await scheduledStep("recover_scrapes", () => scraping.recover(env));
    } finally {
      try {
        await scheduledStep("cleanup_scrape_objects", () =>
          scraping.cleanup(env),
        );
      } finally {
        await scheduledStep("recover_enrichments", () =>
          enrichment.recover(env),
        );
      }
    }
  },
  async queue(
    batch: MessageBatch<
      scraping.ScrapeJob | enrichment.EnrichmentJob | AccountDeletionJob
    >,
    env: AppEnv["Bindings"],
  ) {
    const deadLetter = deadLetterTask(batch.queue);
    for (const message of batch.messages) {
      // Also from the DLQ: a deletion must be finished, a receipt is not enough.
      if (isAccountDeletion(message)) {
        await processAccountDeletion(message, env);
        continue;
      }
      if (deadLetter) {
        await recordDeadLetter(batch.queue, deadLetter, message, env.DB);
        continue;
      }
      try {
        if ("kind" in message.body && message.body.kind === "enrichment") {
          const delay = await enrichment.process(message.body, env);
          if (delay) message.retry({ delaySeconds: delay });
          else message.ack();
        } else {
          await scraping.process(message.body as scraping.ScrapeJob, env);
          message.ack();
        }
      } catch (error) {
        // If a task could not persist its outcome, let Queues redeliver the message.
        const body: unknown = message.body;
        const record =
          body && typeof body === "object"
            ? (body as { kind?: unknown; linkId?: unknown })
            : undefined;
        console.error({
          event: "background_queue_processing_failed",
          message:
            "A queue message could not be processed or its outcome could not be saved.",
          task:
            record?.kind === "enrichment" ? "enrichment" : "scrape_or_unknown",
          linkId:
            typeof record?.linkId === "number" &&
            Number.isSafeInteger(record.linkId)
              ? record.linkId
              : undefined,
          queue: batch.queue,
          deliveryAttempt: message.attempts,
          errorType: errorType(error),
          retryDelaySeconds: 60,
          nextAction:
            "The queue will retry delivery; its configured retry and dead-letter limits apply.",
        });
        message.retry({ delaySeconds: 60 });
      }
    }
  },
};
