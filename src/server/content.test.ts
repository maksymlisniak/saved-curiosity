import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import type { R2Bucket } from "@cloudflare/workers-types";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { pageContent } from "./content";

const limit = 4 * 1024 * 1024;
let miniflare: Miniflare | undefined;
let bucket: R2Bucket;
beforeAll(async () => {
  miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response('test'); } }",
      r2Buckets: ["SCRAPE_CONTENT"],
      compatibilityDate: "2026-12-05",
    }),
  );
  bucket = (await miniflare.getR2Bucket(
    "SCRAPE_CONTENT",
  )) as unknown as R2Bucket;
});
afterAll(async () => {
  await miniflare?.dispose();
});

describe("page content", () => {
  it("saves Markdown with its content type and reads it back", async () => {
    const content = pageContent(bucket);
    await content.save("scrapes/page.md/lease", "# Página");
    expect(await content.read("scrapes/page.md/lease")).toEqual({
      state: "ok",
      markdown: "# Página",
    });
    expect(
      (await bucket.head("scrapes/page.md/lease"))?.httpMetadata,
    ).toMatchObject({ contentType: "text/markdown; charset=utf-8" });
  });

  it("reports content that does not exist", async () => {
    expect(await pageContent(bucket).read("unknown")).toEqual({
      state: "missing",
    });
  });

  it("reads exactly 4 MiB and rejects one byte more", async () => {
    const content = pageContent(bucket);
    await content.save("largest", "x".repeat(limit));
    const largest = await content.read("largest");
    expect(largest.state).toBe("ok");
    expect(largest.state === "ok" && largest.markdown.length).toBe(limit);
    await content.save("larger", "x".repeat(limit + 1));
    expect(await content.read("larger")).toEqual({ state: "too_large" });
  });

  it("does not read the body of content that is too large", async () => {
    const text = mock(async () => "");
    const large = {
      get: async () => ({ size: limit + 1, text }),
    } as unknown as R2Bucket;
    expect(await pageContent(large).read("large")).toEqual({
      state: "too_large",
    });
    expect(text).not.toHaveBeenCalled();
  });

  it("removes only the given key", async () => {
    const content = pageContent(bucket);
    await content.save("scrapes/old", "old");
    await content.save("scrapes/older", "older");
    await content.remove("scrapes/old");
    expect(await content.read("scrapes/old")).toEqual({ state: "missing" });
    expect(await content.read("scrapes/older")).toEqual({
      state: "ok",
      markdown: "older",
    });
  });

  it("passes on errors from R2", async () => {
    const unavailable = async () => {
      throw new Error("R2 unavailable");
    };
    const content = pageContent({
      put: unavailable,
      get: unavailable,
      delete: unavailable,
    } as unknown as R2Bucket);
    await expect(content.save("key", "text")).rejects.toThrow("R2 unavailable");
    await expect(content.read("key")).rejects.toThrow("R2 unavailable");
    await expect(content.remove("key")).rejects.toThrow("R2 unavailable");
  });

  it("does not use the bucket before a method is called", () => {
    const unusable = new Proxy({} as R2Bucket, {
      get: (_, key) => {
        throw new Error(`The bucket was used: ${String(key)}`);
      },
    });
    expect(() => pageContent(unusable)).not.toThrow();
  });
});
