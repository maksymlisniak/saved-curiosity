import type { D1Database } from "@cloudflare/workers-types";
import { and, eq, exists, isNotNull, sql, type SQL } from "drizzle-orm";
import { getDb } from "../db/db";
import { links, linkScrapes, scrapeCleanup } from "../db/schema";
import type { Statement } from "../links/repository";

export function scrapingRepository(database: D1Database) {
  const db = getDb(database);
  const jobExists = (...conditions: SQL[]) =>
    exists(
      db
        .select({ found: sql`1` })
        .from(linkScrapes)
        .where(and(...conditions)),
    );

  return {
    /** Creates the job of the link inserted by the statement directly before this one. */
    createStatement(key: string | null): Statement {
      return db.insert(linkScrapes).values({
        linkId: sql`last_insert_rowid()`,
        scrapeKey: key,
        scrapeStatus: key ? "pending" : "not_requested",
      });
    },
    /** Schedules the content of a link for deletion. Run it before the link is deleted. */
    cleanupStatement(linkId: number, userId: string): Statement {
      return db
        .insert(scrapeCleanup)
        .select(
          db
            .select({
              key: linkScrapes.scrapeContentKey,
              notBefore: sql<number>`unixepoch()`.as("not_before"),
            })
            .from(links)
            .innerJoin(linkScrapes, eq(linkScrapes.linkId, links.id))
            .where(
              and(
                eq(links.id, linkId),
                eq(links.userId, userId),
                isNotNull(linkScrapes.scrapeContentKey),
              ),
            ),
        )
        .onConflictDoUpdate({
          target: scrapeCleanup.key,
          set: { notBefore: sql`unixepoch()` },
        });
    },
    /** True in SQL while this worker owns the job. */
    holdsLease(linkId: number, lease: string): SQL {
      return jobExists(
        eq(linkScrapes.linkId, linkId),
        eq(linkScrapes.scrapeStatus, "pending"),
        eq(linkScrapes.scrapeLease, lease),
      );
    },
    /** True in SQL once the job has saved exactly this content. */
    completed(linkId: number, contentKey: string): SQL {
      return jobExists(
        eq(linkScrapes.linkId, linkId),
        eq(linkScrapes.scrapeContentKey, contentKey),
      );
    },
  };
}
