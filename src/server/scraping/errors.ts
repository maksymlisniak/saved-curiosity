import { PageError } from "../providers";

export type ScrapePhase =
  | "load_link"
  | "metadata_fetch"
  | "configuration"
  | "provider_quota"
  | "provider_request"
  | "content_storage"
  | "persistence"
  | "enrichment_dispatch";

type OwnReason =
  | "unsafe_redirect"
  | "metadata_page_not_found"
  | "metadata_fetch_failed"
  | "configuration_error";

const ownMessages: Record<OwnReason, string> = {
  unsafe_redirect: "The page redirected to a non-public URL.",
  metadata_page_not_found: "The target page was not found or is gone.",
  metadata_fetch_failed:
    "Fetching page metadata or following redirects failed.",
  configuration_error:
    "The page provider's credentials or request limits are not configured correctly.",
};

/** For failures without a known reason. */
const phaseMessages: Record<ScrapePhase, string> = {
  load_link: "Loading the saved link failed.",
  metadata_fetch: "Fetching or saving page metadata failed.",
  configuration: "Checking the page provider's configuration failed.",
  provider_quota: "Reserving page provider capacity in the database failed.",
  provider_request:
    "Requesting the page or releasing its provider capacity failed.",
  content_storage: "Saving scraped content or its cleanup record failed.",
  persistence: "Saving the scrape result failed.",
  enrichment_dispatch:
    "The scrape completed but preparing AI enrichment failed.",
};

/** Failures of page preparation itself; the page provider has its own error class. */
export class ScrapeError extends Error {
  constructor(
    readonly reason: OwnReason,
    readonly retryable: boolean,
  ) {
    super(ownMessages[reason]);
  }
}

type Classification = {
  /** Stored in D1, so it must not be renamed. */
  reason: string;
  retryable: boolean;
  message: string;
  status?: number;
  statusSource?: PageError["statusSource"];
  retryAfterSeconds?: number;
};

export function classifyScrapeError(
  error: unknown,
  phase: ScrapePhase,
): Classification {
  if (error instanceof PageError)
    return {
      reason: error.reason,
      retryable: error.retryable,
      message: error.message,
      status: error.status,
      statusSource: error.statusSource,
      retryAfterSeconds: error.retryAfterSeconds,
    };
  if (error instanceof ScrapeError)
    return {
      reason: error.reason,
      retryable: error.retryable,
      message: error.message,
    };
  return {
    reason: "internal_error",
    retryable: true,
    message: phaseMessages[phase],
  };
}
