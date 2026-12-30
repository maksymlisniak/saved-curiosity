import { z } from "zod";

// Bound the encoded JSON response, including metadata, before parsing it.
export const MAX_SCRAPE_RESPONSE_BYTES = 4 * 1024 * 1024;

const scrapeResponse = z.object({
  success: z.literal(true),
  data: z.object({
    markdown: z.string(),
    metadata: z
      .object({
        title: z.string().nullish(),
        description: z.string().nullish(),
        ogImage: z.string().nullish(),
        statusCode: z.number().optional(),
      })
      .passthrough()
      .optional(),
  }),
});

export type PageContent = {
  markdown: string;
  title?: string | null;
  description?: string | null;
  image?: string | null;
};

type PageReason =
  | "request_failed"
  | "invalid_response"
  | "response_too_large"
  | "page_not_found"
  | "page_unavailable";

const messages: Record<PageReason, string> = {
  request_failed: "The Firecrawl request failed or returned an error status.",
  invalid_response:
    "Firecrawl returned a response that did not match the expected structure.",
  response_too_large:
    "The provider response exceeded the processing size limit.",
  page_not_found: "The target page was not found or is gone.",
  page_unavailable: "The target page returned an error status.",
};

type PageErrorDetails = {
  status?: number;
  /** Set whenever status is. */
  statusSource?: "firecrawl" | "target_page";
  retryAfterSeconds?: number;
};

/** message is a fixed, safe description. reason is stored in D1 and must not be renamed. */
export class PageError extends Error {
  readonly status?: number;
  readonly statusSource?: PageErrorDetails["statusSource"];
  readonly retryAfterSeconds?: number;

  constructor(
    readonly reason: PageReason,
    readonly retryable: boolean,
    details: PageErrorDetails = {},
  ) {
    super(messages[reason]);
    this.status = details.status;
    this.statusSource = details.statusSource;
    this.retryAfterSeconds = details.retryAfterSeconds;
  }
}

export async function scrapePage(
  url: string,
  apiKey: string,
  fetcher: typeof fetch = fetch,
) {
  let response: Response;
  try {
    response = await fetcher("https://api.firecrawl.dev/v2/scrape", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        url,
        formats: ["markdown"],
        onlyMainContent: true,
      }),
      signal: AbortSignal.timeout(60000),
    });
  } catch {
    throw new PageError("request_failed", true);
  }
  if (!response.ok) {
    const retryAfter = response.headers.get("retry-after");
    let retryAfterSeconds: number | undefined;
    if (retryAfter && /^\d+$/.test(retryAfter))
      retryAfterSeconds = Number(retryAfter);
    else if (retryAfter) {
      const date = Date.parse(retryAfter);
      if (Number.isFinite(date))
        retryAfterSeconds = Math.max(0, Math.ceil((date - Date.now()) / 1000));
    }
    if (
      !Number.isSafeInteger(retryAfterSeconds) ||
      retryAfterSeconds! > 2592000
    )
      retryAfterSeconds = undefined;
    throw new PageError(
      "request_failed",
      response.status === 408 ||
        response.status === 429 ||
        response.status >= 500,
      { status: response.status, statusSource: "firecrawl", retryAfterSeconds },
    );
  }
  let body = "";
  let bytes = 0;
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_SCRAPE_RESPONSE_BYTES)
          throw new PageError("response_too_large", false);
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    }
  } catch (error) {
    if (error instanceof PageError) throw error;
    throw new PageError("request_failed", true);
  } finally {
    if (reader) await reader.cancel().catch(() => {});
  }
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new PageError("invalid_response", true);
  }
  const parsed = scrapeResponse.safeParse(json);
  if (!parsed.success) throw new PageError("invalid_response", true);
  if (
    parsed.data.data.metadata?.statusCode === 404 ||
    parsed.data.data.metadata?.statusCode === 410
  )
    throw new PageError("page_not_found", false, {
      status: parsed.data.data.metadata?.statusCode,
      statusSource: "target_page",
    });
  const status = parsed.data.data.metadata?.statusCode;
  if (status && status >= 400)
    throw new PageError(
      "page_unavailable",
      status === 408 || status === 429 || status >= 500,
      { status, statusSource: "target_page" },
    );
  return parsed.data.data;
}

export function createPageProvider(apiKey: string | undefined) {
  return {
    configured: Boolean(apiKey),
    /** Throws PageError. */
    async scrape(url: string): Promise<PageContent> {
      if (!apiKey) throw new PageError("request_failed", false);
      const { markdown, metadata } = await scrapePage(url, apiKey);
      return {
        markdown,
        title: metadata?.title,
        description: metadata?.description,
        image: metadata?.ogImage,
      };
    },
  };
}
