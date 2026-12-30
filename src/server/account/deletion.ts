import type { D1Database, Message } from "@cloudflare/workers-types";
import * as enrichment from "../enrichment";
import { aiBudget } from "../limits";
import { createLinksService } from "../links/service";
import { errorType } from "../log";

export type AccountDeletionJob = { kind: "account_deletion"; userId: string };

type Env = {
  DB: D1Database;
  SCRAPE_QUEUE: {
    send(job: AccountDeletionJob): Promise<unknown>;
    sendBatch(
      messages: { body: AccountDeletionJob; delaySeconds?: number }[],
    ): Promise<unknown>;
  };
};

/** A session token stays valid for about a minute after its account is deleted. */
const SECOND_PASS_DELAY_SECONDS = 10 * 60;
/** Long, so that the few retries of the queue and its DLQ outlast an outage of hours. */
const RETRY_DELAY_SECONDS = 15 * 60;

/**
 * Queues the deletion of everything the account owns. The second message removes what a
 * request with a still valid session saved after the first one. Throws when neither is queued.
 */
export async function requestAccountDeletion(env: Env, userId: string) {
  const body: AccountDeletionJob = { kind: "account_deletion", userId };
  await env.SCRAPE_QUEUE.sendBatch([
    { body },
    { body, delaySeconds: SECOND_PASS_DELAY_SECONDS },
  ]);
}

export function isAccountDeletion(
  message: Message<unknown>,
): message is Message<AccountDeletionJob> {
  const body = message.body as Partial<AccountDeletionJob> | null | undefined;
  return (
    body?.kind === "account_deletion" &&
    typeof body.userId === "string" &&
    body.userId !== ""
  );
}

/**
 * Deletes a limited amount and returns whether more may remain. Links go first: without
 * them, no background job can add tags or usage for this account.
 */
async function deleteBatch(env: Env, userId: string): Promise<boolean> {
  if (await createLinksService(env.DB, userId).deleteBatch()) return true;
  if (await enrichment.removeTags(env, userId)) return true;
  await aiBudget(env).forget(userId);
  return false;
}

/** Safe to repeat: every delivery deletes what is left. The next message is sent before the ack. */
export async function processAccountDeletion(
  message: Message<AccountDeletionJob>,
  env: Env,
) {
  try {
    if (await deleteBatch(env, message.body.userId))
      await env.SCRAPE_QUEUE.send(message.body);
    else
      console.info({
        event: "account_data_deleted",
        message: "An account deletion pass finished.",
        nextAction: "Cron deletes the stored page content.",
      });
    message.ack();
  } catch (error) {
    console.error({
      event: "account_deletion_failed",
      message: "The data of a deleted account could not be fully deleted.",
      errorType: errorType(error),
      deliveryAttempt: message.attempts,
      retryDelaySeconds: RETRY_DELAY_SECONDS,
      nextAction:
        "The queue will retry, then its dead-letter queue; their retry and retention limits apply.",
    });
    message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
  }
}
