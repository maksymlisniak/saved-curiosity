import { createHmac } from "node:crypto";

const key = Buffer.from("test signing secret");
export const SIGNING_SECRET = `whsec_${key.toString("base64")}`;

/** A request signed as Clerk signs its webhooks. */
export function signedWebhook(
  event: unknown,
  {
    secret = SIGNING_SECRET,
    timestamp = Math.floor(Date.now() / 1000),
  }: { secret?: string; timestamp?: number } = {},
) {
  const body = JSON.stringify(event);
  const signature = createHmac(
    "sha256",
    Buffer.from(secret.replace("whsec_", ""), "base64"),
  )
    .update(`msg_test.${timestamp}.${body}`)
    .digest("base64");
  return {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "svix-id": "msg_test",
      "svix-timestamp": String(timestamp),
      "svix-signature": `v1,${signature}`,
    } as Record<string, string>,
  };
}
