import type { D1Database } from "@cloudflare/workers-types";
import { jobFingerprint } from "../background/job-fingerprint";
import { readIssues, type Issue, type Receipt } from "./repository";

export async function getIssues(
  db: D1Database,
  now = Math.floor(Date.now() / 1000),
) {
  const issues = await readIssues(db, now);
  // A numeric link ID can be reused after deletion. Only associate state when the job identity matches.
  const verify = async (rows: Receipt[]) =>
    Promise.all(
      rows.map(async (row) => {
        const task =
          row.task === "scrape" || row.task === "enrichment" ? row.task : null;
        const fingerprint = task
          ? await jobFingerprint(task, row.link_id, row.owner, row.current_key)
          : null;
        const matches =
          fingerprint !== null && fingerprint === row.job_fingerprint;
        return {
          ...row,
          current_status: matches ? row.current_status : null,
          attempts: matches ? row.attempts : null,
          reason: matches ? row.reason : null,
        };
      }),
    );
  return {
    ...issues,
    unreviewed: await verify(issues.unreviewed),
    reviewed: await verify(issues.reviewed),
  };
}

const escape = (value: unknown) =>
  String(value ?? "—").replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ]!,
  );
const timestamp = (seconds: number | null) =>
  seconds && Number.isFinite(seconds)
    ? new Date(seconds * 1000)
        .toISOString()
        .replace("T", " ")
        .replace(".000Z", " UTC")
    : "—";
const issueRows = (items: Issue[]) =>
  items
    .map(
      (item) =>
        `<tr><td>${escape(item.task)}</td><td>${escape(item.link_id)}</td><td>${escape(item.attempts)}</td><td>${escape(item.reason)}</td><td>${escape(timestamp(item.ready_since))}</td></tr>`,
    )
    .join("");
const receiptRows = (items: Receipt[], reviewable: boolean) =>
  items
    .map(
      (item) =>
        `<tr><td>${escape(timestamp(item.received_at))}</td><td>${escape(item.task)}</td><td>${escape(item.link_id)}</td><td>${escape(item.current_status ?? "missing, replaced, or unverified")}</td><td>${escape(item.attempts)}</td><td>${escape(item.reason)}</td><td>${reviewable ? `<form method="post" action="/admin/review"><input type="hidden" name="id" value="${escape(item.id)}"><button type="submit">Mark reviewed</button></form>` : escape(timestamp(item.reviewed_at))}</td></tr>`,
    )
    .join("");
const table = (headings: string[], rows: string) =>
  rows
    ? `<div class="table-wrap" role="region" aria-label="Issue details" tabindex="0"><table><thead><tr>${headings.map((label) => `<th scope="col">${escape(label)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`
    : '<p class="empty">Nothing to show.</p>';

export function renderIssues(data: Awaited<ReturnType<typeof getIssues>>) {
  const receiptHeadings = [
    "Received UTC",
    "Task",
    "Link ID",
    "Current status",
    "Attempts",
    "Current reason",
    "Action",
  ];
  const issueHeadings = [
    "Task",
    "Link ID",
    "Attempts",
    "Last reason",
    "Ready since UTC",
  ];
  return `<section aria-labelledby="issues"><h2 id="issues">Background issues</h2><p>Review the current task state and logs before retrying. DLQ records are historical and are not retried automatically.</p>
  <div class="card section"><h3>Unreviewed dead letters <span class="count">${data.unreviewedCount}</span></h3><p>Showing up to 100. Current state may have changed since the message entered the DLQ.</p>${table(receiptHeadings, receiptRows(data.unreviewed, true))}</div>
  <div class="card section"><h3>Failed tasks <span class="count">${data.failedCount}</span></h3><p>Showing up to 100. The database does not record when these failures occurred.</p>${table(issueHeadings, issueRows(data.failed))}</div>
  <div class="card section"><h3>Repeated failures <span class="count">${data.repeatedCount}</span></h3><p>Pending tasks with at least five failures, including those waiting for their next retry. Showing up to 100.</p>${table(["Task", "Link ID", "Attempts", "Last reason", "Next retry UTC"], issueRows(data.repeated))}</div>
  <div class="card section"><h3>Repeated recovery dispatch attempts <span class="count">${data.recoveryCount}</span></h3><p>Pending tasks with at least five recovery dispatch attempts without a successful claim. Attempts include failed or uncertain queue sends; investigate the queue and logs. Showing up to 100.</p>${table(["Task", "Link ID", "Dispatch attempts", "Last reason", "Next dispatch UTC"], issueRows(data.recovery))}</div>
  <div class="card section"><h3>Ready but waiting over 30 minutes <span class="count">${data.delayedCount}</span></h3><p>Showing up to 100. Active leases and future retry times are excluded. For tasks without a retry time, link creation is an approximate start time.</p>${table(issueHeadings, issueRows(data.delayed))}</div>
  <div class="card section"><h3>Recently reviewed</h3><p>Showing the latest 20 records.</p>${table([...receiptHeadings.slice(0, -1), "Reviewed UTC"], receiptRows(data.reviewed, false))}</div></section>`;
}
