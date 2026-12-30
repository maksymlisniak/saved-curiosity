import type { D1Database } from "@cloudflare/workers-types";
import {
  and,
  desc,
  eq,
  getTableColumns,
  sql,
  type AnyColumn,
  type SQL,
} from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { getDb, withD1Errors } from "../db/db";
import {
  linkEnrichments,
  links,
  linkScrapes,
  linkTags,
  tags,
  type Link,
  type NewLink,
} from "../db/schema";

/** Built by the module that owns the table and run by another one, in its transaction. */
export type Statement = BatchItem<"sqlite">;

type LinkDetails = Pick<Link, "title" | "description" | "image">;

const EXPORT_ROWS = 10_001;
const ACCOUNT_BATCH_LINKS = 100;

/** Columns are named in full, so this works in an update of either job table. */
export const ownedBy = (linkId: AnyColumn, userId: string): SQL =>
  sql`exists (select 1 from ${links} where ${links.id} = ${linkId} and ${links.userId} = ${userId})`;

/** The next links to delete with an account. The statements of one transaction get the same ones. */
export const inAccountBatch = (linkId: AnyColumn, userId: string): SQL =>
  sql`${linkId} in (select ${links.id} from ${links} where ${links.userId} = ${userId} order by ${links.createdAt}, ${links.id} limit ${ACCOUNT_BATCH_LINKS})`;

export function linksRepository(database: D1Database) {
  const db = getDb(database);
  const owned = (id: number, userId: string) =>
    and(eq(links.id, id), eq(links.userId, userId));
  const updateOwned = (
    id: number,
    userId: string,
    { title, description, image }: LinkDetails,
    guard: SQL,
  ) =>
    db
      .update(links)
      .set({ title, description, image })
      .where(and(owned(id, userId), guard));

  return {
    async find(id: number, userId: string): Promise<Link | undefined> {
      return withD1Errors(
        db.select().from(links).where(owned(id, userId)).get(),
      );
    },
    /** One row more than an export may have, so the caller can see that there are too many. */
    async exportRows(userId: string) {
      return withD1Errors(
        db
          .select({
            url: links.url,
            title: links.title,
            createdAt: links.createdAt,
          })
          .from(links)
          .where(eq(links.userId, userId))
          .orderBy(desc(links.createdAt), desc(links.id))
          .limit(EXPORT_ROWS)
          .all(),
      );
    },
    /** One row more than the page has, so the caller can see that there is a next page. */
    async listPage(
      userId: string,
      {
        page,
        limit,
        search,
      }: {
        page: number;
        limit: number;
        /** A full-text search expression. */
        search?: string;
      },
    ) {
      return withD1Errors(
        db
          .select({
            ...getTableColumns(links),
            scrapeStatus: linkScrapes.scrapeStatus,
            scrapedAt: linkScrapes.scrapedAt,
            aiSummary: linkEnrichments.summary,
            aiKeyPoints: linkEnrichments.keyPoints,
            readingMinutes: linkEnrichments.readingMinutes,
            enrichmentStatus: linkEnrichments.status,
          })
          .from(links)
          .leftJoin(linkScrapes, eq(linkScrapes.linkId, links.id))
          .leftJoin(linkEnrichments, eq(linkEnrichments.linkId, links.id))
          .where(
            and(
              eq(links.userId, userId),
              search
                ? sql`${links.id} IN (SELECT rowid FROM link_search WHERE link_search MATCH ${search})`
                : undefined,
            ),
          )
          .orderBy(desc(links.createdAt), desc(links.id))
          .limit(limit + 1)
          .offset((page - 1) * limit)
          .all(),
      );
    },
    async tagsFor(userId: string, linkIds: number[]) {
      return withD1Errors(
        db
          .select({ linkId: linkTags.linkId, name: tags.name })
          .from(linkTags)
          .innerJoin(tags, eq(tags.id, linkTags.tagId))
          .where(
            and(
              eq(tags.userId, userId),
              // One value for all IDs, because D1 allows 100 per query.
              sql`${linkTags.linkId} IN (SELECT value FROM json_each(${JSON.stringify(linkIds)}))`,
            ),
          )
          .all(),
      );
    },
    /** D1 runs a batch as one transaction. The job uses the ID of the row inserted just before it. */
    async create(link: NewLink, jobStatement: Statement): Promise<Link> {
      const [[saved]] = await withD1Errors(
        db.batch([db.insert(links).values(link).returning(), jobStatement]),
      );
      return saved;
    },
    /** The cleanup record goes first: deleting the link also deletes the job it reads. */
    async remove(
      id: number,
      userId: string,
      cleanupStatement: Statement,
    ): Promise<boolean> {
      const [, deleted] = await withD1Errors(
        db.batch([
          cleanupStatement,
          db.delete(links).where(owned(id, userId)).returning({ id: links.id }),
        ]),
      );
      return deleted.length > 0;
    },
    /** Deletes the next links of an account, as `remove` does. Returns whether more may remain. */
    async removeAccountBatch(
      userId: string,
      cleanupStatement: Statement,
    ): Promise<boolean> {
      const [, deleted] = await withD1Errors(
        db.batch([
          cleanupStatement,
          db
            .delete(links)
            .where(inAccountBatch(links.id, userId))
            .returning({ id: links.id }),
        ]),
      );
      return deleted.length === ACCOUNT_BATCH_LINKS;
    },
    detailsStatement(
      id: number,
      userId: string,
      details: LinkDetails,
      guard: SQL,
    ): Statement {
      return updateOwned(id, userId, details, guard);
    },
    async updateDetails(
      id: number,
      userId: string,
      details: LinkDetails,
      guard: SQL,
    ): Promise<boolean> {
      const updated = await withD1Errors(
        updateOwned(id, userId, details, guard)
          .returning({ id: links.id })
          .all(),
      );
      return updated.length > 0;
    },
  };
}
