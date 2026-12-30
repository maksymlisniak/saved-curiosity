import { describe, expect, it, mock, spyOn } from "bun:test";
import type { MessageBatch } from "@cloudflare/workers-types";
import { useTestDatabase } from "../../../test/database";
import type { AppEnv } from "../middlewares/auth";
import worker from "../index";
import { markReviewed } from "./dead-letters";

const testDb = useTestDatabase();
const env = () => ({ DB: testDb.database }) as AppEnv["Bindings"];

describe("dead-letter recording", () => {
  it("records each message once, acknowledges duplicates and does not process or store payload", async () => {
    const ack = mock(() => {}),
      retry = mock(() => {});
    const body = {
      kind: "enrichment" as const,
      linkId: 17,
      userId: "private-user",
      contentKey: "private-secret",
    };
    const batch = {
      queue: "link-shelf-enrich-dev-dlq",
      messages: [{ id: "message-id", body, attempts: 1, ack, retry }],
    } as unknown as MessageBatch<typeof body>;
    await worker.queue(batch, env());
    await worker.queue(batch, env());
    expect(ack).toHaveBeenCalledTimes(2);
    expect(retry).not.toHaveBeenCalled();
    const rows = await testDb.database
      .prepare("SELECT * FROM dead_letter_receipts")
      .all();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]).toMatchObject({
      task: "enrichment",
      link_id: 17,
      message_id: "message-id",
      reviewed_at: null,
    });
    expect(JSON.stringify(rows.results)).not.toContain("private");
  });
  it("preserves a malformed payload as a receipt with no link id", async () => {
    const ack = mock(() => {}),
      retry = mock(() => {});
    const batch = {
      queue: "link-shelf-scrape-dev-dlq",
      messages: [
        { id: "malformed", body: "private payload", attempts: 1, ack, retry },
      ],
    } as unknown as MessageBatch<never>;
    await worker.queue(batch, env());
    expect(ack).toHaveBeenCalledTimes(1);
    const row = await testDb.database
      .prepare("SELECT task, link_id FROM dead_letter_receipts")
      .first();
    expect(row).toEqual({ task: "scrape", link_id: null });
  });
  it("retries rather than acknowledging when D1 cannot persist the message", async () => {
    const ack = mock(() => {}),
      retry = mock(() => {});
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const batch = {
        queue: "link-shelf-enrich-dev-dlq",
        messages: [{ id: "id", body: { linkId: 3 }, attempts: 4, ack, retry }],
      } as unknown as MessageBatch<never>;
      await worker.queue(batch, {} as AppEnv["Bindings"]);
      expect(ack).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledWith({ delaySeconds: 900 });
      expect(log.mock.calls[0][0]).toMatchObject({
        event: "dead_letter_record_failed",
        task: "enrichment",
        deliveryAttempt: 4,
      });
    } finally {
      log.mockRestore();
    }
  });
});

describe("marking a dead letter as reviewed", () => {
  const receipts = async () =>
    (
      await testDb.database
        .prepare("SELECT * FROM dead_letter_receipts ORDER BY id")
        .all()
    ).results;

  it("sets the time of only this receipt and keeps it at a second review", async () => {
    await testDb.database
      .prepare(
        "INSERT INTO dead_letter_receipts(id,queue,message_id,task) VALUES ('one','dlq','1','scrape'), ('two','dlq','2','scrape')",
      )
      .run();
    const [one, two] = await receipts();
    const start = Math.floor(Date.now() / 1000);
    await markReviewed(testDb.database, "one");
    const [reviewed, other] = await receipts();
    expect(reviewed).toEqual({ ...one, reviewed_at: expect.any(Number) });
    expect(Number(reviewed.reviewed_at)).toBeGreaterThanOrEqual(start - 1);
    expect(other).toEqual(two);

    // Both reviews can fall in one second, so move the first one to the past.
    await testDb.database
      .prepare(
        "UPDATE dead_letter_receipts SET reviewed_at = 1000 WHERE id = 'one'",
      )
      .run();
    await markReviewed(testDb.database, "one");
    await markReviewed(testDb.database, "unknown");
    expect(await receipts()).toEqual([{ ...one, reviewed_at: 1000 }, two]);
  });
});
