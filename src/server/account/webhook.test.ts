import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { signedWebhook, SIGNING_SECRET } from "../../../test/clerk-webhook";
import { app } from "../index";
import type { AccountDeletionJob } from "./deletion";

type Sent = { body: AccountDeletionJob; delaySeconds?: number }[];

let logs: ReturnType<typeof spyOn>[] = [];
beforeEach(() => {
  logs = (["info", "warn", "error"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => {}),
  );
});
afterEach(() => logs.forEach((log) => log.mockRestore()));
const logged = () => JSON.stringify(logs.map((log) => log.mock.calls));

const deleted = (id: unknown = "user_deleted") => ({
  type: "user.deleted",
  object: "event",
  data: { id, object: "user", deleted: true },
});

function setup(options: { secret?: string; queueDown?: boolean } = {}) {
  const sent: Sent[] = [];
  const env = {
    CLERK_WEBHOOK_SIGNING_SECRET:
      "secret" in options ? options.secret : SIGNING_SECRET,
    SCRAPE_QUEUE: {
      sendBatch: async (messages: Sent) => {
        if (options.queueDown) throw new Error("queue down user_deleted");
        sent.push(messages);
      },
    },
  };
  const post = (init: RequestInit) =>
    app.request("/api/webhooks/clerk", { method: "POST", ...init }, env);
  return { sent, post };
}

describe("Clerk webhook", () => {
  it("queues two deletion passes without a session", async () => {
    const { sent, post } = setup();
    expect((await post(signedWebhook(deleted()))).status).toBe(200);
    const body = { kind: "account_deletion", userId: "user_deleted" } as const;
    expect(sent).toEqual([[{ body }, { body, delaySeconds: 600 }]]);
    expect(logged()).not.toContain("user_deleted");
  });

  it("answers 503 without a signing secret", async () => {
    const { sent, post } = setup({ secret: undefined });
    expect((await post(signedWebhook(deleted()))).status).toBe(503);
    expect(sent).toEqual([]);
  });

  it("rejects an unsigned, forged, changed, stale or future request", async () => {
    const { sent, post } = setup();
    const valid = signedWebhook(deleted());
    const now = Math.floor(Date.now() / 1000);
    const requests: Record<string, RequestInit> = {
      unsigned: { body: valid.body },
      forged: signedWebhook(deleted(), {
        secret: `whsec_${Buffer.from("another secret").toString("base64")}`,
      }),
      changed: { ...valid, body: JSON.stringify(deleted("user_other")) },
      stale: signedWebhook(deleted(), { timestamp: now - 6 * 60 }),
      future: signedWebhook(deleted(), { timestamp: now + 6 * 60 }),
    };
    for (const [name, request] of Object.entries(requests))
      expect([name, (await post(request)).status]).toEqual([name, 401]);
    expect(sent).toEqual([]);
    expect(logged()).not.toContain("user_");
  });

  it("checks the signature before the content of the body", async () => {
    const { post } = setup();
    expect((await post({ body: "not JSON" })).status).toBe(401);
  });

  it("ignores other signed events", async () => {
    const { sent, post } = setup();
    for (const type of ["user.created", "user.updated", "session.ended"]) {
      const event = { type, object: "event", data: { id: "user_deleted" } };
      expect((await post(signedWebhook(event))).status).toBe(200);
    }
    expect(sent).toEqual([]);
  });

  it("answers 400 to a signed deletion without a user ID", async () => {
    const { sent, post } = setup();
    for (const event of [
      deleted(""),
      deleted(7),
      deleted(null),
      { type: "user.deleted" },
      { type: "user.deleted", data: null },
    ])
      expect((await post(signedWebhook(event))).status).toBe(400);
    expect(sent).toEqual([]);
  });

  it("limits the body size, also when no length is declared", async () => {
    const { sent, post } = setup();
    const large = signedWebhook({ ...deleted(), padding: "x".repeat(65536) });
    expect((await post(large)).status).toBe(413);
    const declared = {
      ...large,
      headers: { ...large.headers, "content-length": "70000" },
    };
    expect((await post(declared)).status).toBe(413);
    expect(sent).toEqual([]);
  });

  it("answers 503 when the queue is unavailable, so that Clerk retries", async () => {
    const { post } = setup({ queueDown: true });
    expect((await post(signedWebhook(deleted()))).status).toBe(503);
    expect(logged()).toContain("account_deletion_enqueue_failed");
    expect(logged()).not.toContain("user_deleted");
  });
});
