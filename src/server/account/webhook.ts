import { verifyWebhook } from "@clerk/hono/webhooks";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { errorType } from "../log";
import type { AppEnv } from "../middlewares/auth";
import { requestAccountDeletion } from "./deletion";

const MAX_BODY_BYTES = 64 * 1024;

/** Called by Clerk without a session: the signature is the only proof of the sender. */
export const clerkWebhook = new Hono<AppEnv>();

clerkWebhook.post("/", bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  const signingSecret = c.env.CLERK_WEBHOOK_SIGNING_SECRET;
  if (!signingSecret) {
    console.error({
      event: "clerk_webhook_failed",
      reason: "configuration_error",
      nextAction: "Set CLERK_WEBHOOK_SIGNING_SECRET; Clerk retries delivery.",
    });
    return c.json({ error: "Webhook is not configured" }, 503);
  }
  let event: Awaited<ReturnType<typeof verifyWebhook>>;
  try {
    // Checks the signature and its age (5 minutes) before it parses the body.
    event = await verifyWebhook(c, { signingSecret });
  } catch {
    console.warn({
      event: "clerk_webhook_rejected",
      reason: "invalid_signature",
    });
    return c.json({ error: "Invalid signature" }, 401);
  }
  if (event.type !== "user.deleted") return c.json({ status: "ignored" });
  const userId: unknown = event.data?.id;
  if (typeof userId !== "string" || !userId)
    return c.json({ error: "Invalid user.deleted event" }, 400);
  try {
    await requestAccountDeletion(c.env, userId);
  } catch (error) {
    console.error({
      event: "account_deletion_enqueue_failed",
      message: "Could not queue the deletion of an account's data.",
      errorType: errorType(error),
      nextAction: "Clerk retries delivery.",
    });
    return c.json({ error: "Unable to queue the deletion" }, 503);
  }
  return c.json({ status: "accepted" });
});
