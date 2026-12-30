import { ZodError } from "zod";
import { TextError } from "../providers";

export type EnrichmentPhase =
  "configuration" | "content" | "quota" | "ai" | "persistence";

type OwnReason =
  | "configuration_error"
  | "content_missing"
  | "content_too_large"
  | "invalid_response";

const ownMessages: Record<OwnReason, string> = {
  configuration_error: "The AI binding is missing.",
  content_missing: "The saved page content was not found in storage.",
  content_too_large:
    "The saved page content exceeds the processing size limit.",
  invalid_response: "The AI response did not match the expected structure.",
};

/** For failures without a known reason. */
const phaseMessages: Record<EnrichmentPhase, string> = {
  configuration: "Checking the AI configuration failed.",
  content: "Reading the saved page content failed.",
  quota: "Reserving an AI attempt in the database failed.",
  ai: "Processing the AI request or its response failed.",
  persistence: "Saving the AI result failed.",
};

export class ContentMissingError extends Error {}
export class ContentTooLargeError extends Error {}

type Classification = {
  /** Stored in D1, so it must not be renamed. */
  reason: string;
  retry: TextError["retry"];
  message: string;
  code?: string;
  validation?: { field?: string; code: string };
};

export function classifyEnrichmentError(
  error: unknown,
  phase: EnrichmentPhase,
): Classification {
  if (error instanceof ContentTooLargeError)
    return {
      reason: "content_too_large",
      retry: "never",
      message: ownMessages.content_too_large,
    };
  if (phase === "configuration")
    return {
      reason: "configuration_error",
      retry: "never",
      message: ownMessages.configuration_error,
    };
  if (error instanceof TextError)
    return {
      reason: error.reason,
      retry: error.retry,
      message: error.message,
      code: error.code,
      validation: error.validation,
    };
  if (error instanceof ZodError) {
    const [issue] = error.issues;
    const field = issue?.path[0];
    return {
      reason: "invalid_response",
      retry: "later",
      message: ownMessages.invalid_response,
      validation: issue && {
        field:
          typeof field === "string" &&
          ["summary", "keyPoints", "tags"].includes(field)
            ? field
            : undefined,
        code: issue.code,
      },
    };
  }
  return {
    reason: "processing_error",
    retry: "later",
    message:
      error instanceof ContentMissingError
        ? ownMessages.content_missing
        : phaseMessages[phase],
  };
}
