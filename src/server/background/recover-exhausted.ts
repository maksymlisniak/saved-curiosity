import type { D1Database } from "@cloudflare/workers-types";

// The old policy stopped after five attempts. Only codes that were unambiguously
// temporary under that policy can be safely rescheduled without operator input.
export async function recoverExhausted(db: D1Database) {
  const query = `UPDATE link_enrichments SET status = 'pending', retry_at = unixepoch() + 21600 + abs(random() % 3600), lease = NULL, lease_until = NULL
WHERE link_id IN (SELECT link_id FROM link_enrichments WHERE status = 'failed' AND attempts >= 5 AND last_error IN ('invalid_json', 'invalid_response', 'timeout', 'processing_error') ORDER BY link_id LIMIT 100)`;
  await db.prepare(query).run();
}
