import type { R2Bucket } from "@cloudflare/workers-types";

const MAX_CONTENT_BYTES = 4 * 1024 * 1024;

type StoredContent =
  | { state: "ok"; markdown: string }
  | { state: "missing" }
  | { state: "too_large" };

/** Page Markdown in R2. Callers choose the key; errors from R2 are thrown. */
export function pageContent(bucket: R2Bucket) {
  return {
    async save(key: string, markdown: string): Promise<void> {
      await bucket.put(key, markdown, {
        httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      });
    },
    async read(key: string): Promise<StoredContent> {
      const object = await bucket.get(key);
      if (!object) return { state: "missing" };
      // Checked before the body is read into memory.
      if (object.size > MAX_CONTENT_BYTES) return { state: "too_large" };
      return { state: "ok", markdown: await object.text() };
    },
    async remove(key: string): Promise<void> {
      await bucket.delete(key);
    },
  };
}
