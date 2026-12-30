import { describe, expect, it } from "bun:test";
import { ZodError } from "zod";
import { TextError } from "../providers";
import {
  classifyEnrichmentError,
  ContentMissingError,
  ContentTooLargeError,
} from "./errors";

describe("enrichment failure classification", () => {
  it("keeps the reason, retry and message of the text provider", () => {
    const error = new TextError("provider_quota", "next_day", { code: "3036" });
    expect(classifyEnrichmentError(error, "ai")).toEqual({
      reason: "provider_quota",
      retry: "next_day",
      code: "3036",
      message: "The AI provider daily quota was reached.",
    });
  });

  it("distinguishes enrichment's own failures", () => {
    expect(
      classifyEnrichmentError(new Error("missing"), "configuration"),
    ).toEqual({
      reason: "configuration_error",
      retry: "never",
      message: "The AI binding is missing.",
    });
    expect(
      classifyEnrichmentError(new ContentTooLargeError(), "content"),
    ).toEqual({
      reason: "content_too_large",
      retry: "never",
      message: "The saved page content exceeds the processing size limit.",
    });
    expect(
      classifyEnrichmentError(new ContentMissingError(), "content"),
    ).toEqual({
      reason: "processing_error",
      retry: "later",
      message: "The saved page content was not found in storage.",
    });
  });

  it("names only known fields of an answer that breaks the schema", () => {
    const invalid = (field: string) =>
      new ZodError([
        { code: "custom", path: [field], message: "secret", input: "secret" },
      ]);
    expect(classifyEnrichmentError(invalid("summary"), "ai")).toEqual({
      reason: "invalid_response",
      retry: "later",
      message: "The AI response did not match the expected structure.",
      validation: { field: "summary", code: "custom" },
    });
    expect(classifyEnrichmentError(invalid("secret"), "ai").validation).toEqual(
      { code: "custom" },
    );
  });

  it("names the phase of an unknown failure without its text", () => {
    for (const [phase, message] of [
      ["content", "Reading the saved page content failed."],
      ["quota", "Reserving an AI attempt in the database failed."],
      ["ai", "Processing the AI request or its response failed."],
      ["persistence", "Saving the AI result failed."],
    ] as const)
      expect(
        classifyEnrichmentError(new Error("unknown secret"), phase),
      ).toEqual({ reason: "processing_error", retry: "later", message });
  });
});
