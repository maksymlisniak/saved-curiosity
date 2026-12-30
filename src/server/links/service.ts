import type { D1Database } from "@cloudflare/workers-types";
import { parsePublicUrl } from "../public-url";
import { scrapingRepository } from "../scraping/repository";
import { linksRepository } from "./repository";

/** Every word must match, as a whole word or as the start of one. */
const searchExpression = (search: string) =>
  search
    .match(/[\p{L}\p{N}]+/gu)
    ?.map((word) => `"${word}"*`)
    .join(" AND ") || '""';

export function createLinksService(database: D1Database, userId: string) {
  const links = linksRepository(database);
  const scrapes = scrapingRepository(database);
  return {
    async exportBookmarks() {
      return links.exportRows(userId);
    },
    async save(url: string, scrapeKey?: string) {
      const requestedUrl = parsePublicUrl(url);
      const saved = await links.create(
        {
          userId,
          url: requestedUrl.href,
          host: requestedUrl.host,
          title: requestedUrl.host,
          description: null,
          image: null,
        },
        scrapes.createStatement(scrapeKey ?? null),
      );
      return {
        ...saved,
        scrapeStatus: scrapeKey ? "pending" : "not_requested",
        scrapeKey: scrapeKey ?? null,
      };
    },
    async list(page: number, limit: number, search = "") {
      const rows = await links.listPage(userId, {
        page,
        limit,
        search: search ? searchExpression(search) : undefined,
      });
      const visibleRows = rows.slice(0, limit);
      const userTags = visibleRows.length
        ? await links.tagsFor(
            userId,
            visibleRows.map((row) => row.id),
          )
        : [];
      return {
        items: visibleRows.map((row) => ({
          ...row,
          enrichmentStatus:
            row.enrichmentStatus ??
            (row.scrapeStatus === "complete" ? "pending" : null),
          tags: userTags
            .filter((tag) => tag.linkId === row.id)
            .map((tag) => tag.name),
        })),
        page,
        limit,
        hasMore: rows.length > limit,
      };
    },
    async delete(id: number) {
      return links.remove(id, userId, scrapes.cleanupStatement(id, userId));
    },
    /** For a deleted account. Returns whether more links may remain. */
    async deleteBatch() {
      return links.removeAccountBatch(
        userId,
        scrapes.accountCleanupStatement(userId),
      );
    },
  };
}
