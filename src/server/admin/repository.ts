import type { D1Database } from "@cloudflare/workers-types";

export type Issue = {
  task: string;
  link_id: number;
  status: string;
  attempts: number;
  reason: string | null;
  ready_since: number | null;
};
export type Receipt = {
  id: string;
  task: string;
  link_id: number | null;
  received_at: number;
  reviewed_at: number | null;
  current_status: string | null;
  attempts: number | null;
  reason: string | null;
  job_fingerprint: string | null;
  owner: string | null;
  current_key: string | null;
};
const failedSql = `SELECT 'scrape' AS task, link_id, scrape_status AS status, scrape_attempts AS attempts, scrape_error AS reason, NULL AS ready_since FROM link_scrapes WHERE scrape_status = 'failed'
UNION ALL SELECT 'enrichment', link_id, status, attempts, last_error, NULL FROM link_enrichments WHERE status = 'failed'`;
const repeatedSql = `SELECT 'scrape' AS task, link_id, scrape_status AS status, scrape_attempts AS attempts, scrape_error AS reason, scrape_retry_at AS ready_since FROM link_scrapes WHERE scrape_status = 'pending' AND scrape_attempts >= 5
UNION ALL SELECT 'enrichment', link_id, status, attempts, last_error, retry_at FROM link_enrichments WHERE status = 'pending' AND attempts >= 5`;
const recoverySql = `SELECT 'scrape' AS task, link_id, scrape_status AS status, recovery_attempts AS attempts, scrape_error AS reason, recovery_next_at AS ready_since FROM link_scrapes WHERE scrape_status = 'pending' AND recovery_attempts >= 5
UNION ALL SELECT 'enrichment', link_id, status, recovery_attempts, last_error, recovery_next_at FROM link_enrichments WHERE status = 'pending' AND recovery_attempts >= 5`;
// Initial tasks do not have a creation timestamp; link creation is an approximate proxy and may predate enrichment.
const delayedSql = `SELECT 'scrape' AS task, s.link_id, s.scrape_status AS status, s.scrape_attempts AS attempts, s.scrape_error AS reason, COALESCE(s.scrape_retry_at, l.created_at) AS ready_since
FROM link_scrapes s JOIN links l ON l.id = s.link_id WHERE s.scrape_status = 'pending' AND s.scrape_key IS NOT NULL AND COALESCE(s.scrape_retry_at, l.created_at) <= ? AND (s.scrape_lease_until IS NULL OR s.scrape_lease_until < ?)
UNION ALL SELECT 'enrichment', e.link_id, e.status, e.attempts, e.last_error, COALESCE(e.retry_at, l.created_at)
FROM link_enrichments e JOIN links l ON l.id = e.link_id WHERE e.status = 'pending' AND COALESCE(e.retry_at, l.created_at) <= ? AND (e.lease_until IS NULL OR e.lease_until < ?)`;
const receiptsSql = `SELECT d.id, d.task, d.link_id, d.received_at, d.reviewed_at, d.job_fingerprint, l.user_id AS owner, CASE d.task WHEN 'scrape' THEN s.scrape_key ELSE e.content_key END AS current_key,
CASE d.task WHEN 'scrape' THEN s.scrape_status ELSE e.status END AS current_status,
CASE d.task WHEN 'scrape' THEN s.scrape_attempts ELSE e.attempts END AS attempts,
CASE d.task WHEN 'scrape' THEN s.scrape_error ELSE e.last_error END AS reason
FROM dead_letter_receipts d LEFT JOIN links l ON l.id = d.link_id LEFT JOIN link_scrapes s ON d.task = 'scrape' AND s.link_id = d.link_id LEFT JOIN link_enrichments e ON d.task = 'enrichment' AND e.link_id = d.link_id`;

/** Rows for the issue lists and their counts. The list and count of delayed jobs use the same time. */
export async function readIssues(db: D1Database, now: number) {
  const cutoff = now - 30 * 60;
  const [
    unreviewed,
    reviewed,
    failed,
    delayed,
    repeated,
    recovery,
    unreviewedCount,
    failedCount,
    delayedCount,
    repeatedCount,
    recoveryCount,
  ] = await Promise.all([
    db
      .prepare(
        `${receiptsSql} WHERE d.reviewed_at IS NULL ORDER BY d.received_at DESC, d.id DESC LIMIT 100`,
      )
      .all<Receipt>(),
    db
      .prepare(
        `${receiptsSql} WHERE d.reviewed_at IS NOT NULL ORDER BY d.reviewed_at DESC, d.id DESC LIMIT 20`,
      )
      .all<Receipt>(),
    db
      .prepare(`SELECT * FROM (${failedSql}) ORDER BY link_id DESC LIMIT 100`)
      .all<Issue>(),
    db
      .prepare(
        `SELECT * FROM (${delayedSql}) ORDER BY ready_since, link_id LIMIT 100`,
      )
      .bind(cutoff, now, cutoff, now)
      .all<Issue>(),
    db
      .prepare(
        `SELECT * FROM (${repeatedSql}) ORDER BY attempts DESC, link_id LIMIT 100`,
      )
      .all<Issue>(),
    db
      .prepare(
        `SELECT * FROM (${recoverySql}) ORDER BY attempts DESC, link_id LIMIT 100`,
      )
      .all<Issue>(),
    db
      .prepare(
        "SELECT COUNT(*) AS count FROM dead_letter_receipts WHERE reviewed_at IS NULL",
      )
      .first<{ count: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS count FROM (${failedSql})`)
      .first<{ count: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS count FROM (${delayedSql})`)
      .bind(cutoff, now, cutoff, now)
      .first<{ count: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS count FROM (${repeatedSql})`)
      .first<{ count: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS count FROM (${recoverySql})`)
      .first<{ count: number }>(),
  ]);
  return {
    unreviewed: unreviewed.results,
    reviewed: reviewed.results,
    failed: failed.results,
    delayed: delayed.results,
    repeated: repeated.results,
    recovery: recovery.results,
    unreviewedCount: unreviewedCount?.count ?? 0,
    failedCount: failedCount?.count ?? 0,
    delayedCount: delayedCount?.count ?? 0,
    repeatedCount: repeatedCount?.count ?? 0,
    recoveryCount: recoveryCount?.count ?? 0,
  };
}

export function readEnrichmentCounts(db: D1Database) {
  return db
    .prepare(
      "SELECT SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed, SUM(CASE WHEN status = 'complete' THEN 1 ELSE 0 END) AS complete, MIN(CASE WHEN status = 'pending' THEN (SELECT created_at FROM links WHERE links.id = link_enrichments.link_id) END) AS oldest FROM link_enrichments",
    )
    .first<{
      pending: number | null;
      failed: number | null;
      complete: number | null;
      oldest: number | null;
    }>();
}

export function readWaitingUsers(db: D1Database) {
  return db
    .prepare(
      "SELECT COUNT(DISTINCT links.user_id) AS users FROM link_enrichments JOIN links ON links.id = link_enrichments.link_id WHERE link_enrichments.status = 'pending'",
    )
    .first<{ users: number }>();
}
