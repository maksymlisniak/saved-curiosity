import { z } from "zod";
import { textModels, type TextModel } from "./models";

const TIMEOUT_MS = 240_000;

export type TextInput = {
  system: string;
  user: string;
  /** JSON schema of the answer. */
  schema: object;
  maxOutputTokens: number;
  temperature: number;
};

type TextReason =
  | "timeout"
  | "invalid_json"
  | "invalid_response"
  | "provider_quota"
  | "provider_error"
  | "processing_error";

const messages: Record<TextReason, string> = {
  timeout: "The AI request exceeded the 240-second processing timeout.",
  invalid_json: "The AI response could not be parsed as JSON.",
  invalid_response: "The AI response did not match the expected structure.",
  provider_quota: "The AI provider daily quota was reached.",
  provider_error: "The AI provider returned an error.",
  processing_error: "The AI request failed without a known provider code.",
};

type TextErrorDetails = {
  code?: string;
  responseChars?: number;
  fenced?: boolean;
  /** No field when the answer is not an object. */
  validation?: { field?: string; code: string };
};

/** message is a fixed, safe description. reason is stored in D1 and must not be renamed. */
export class TextError extends Error {
  readonly code?: string;
  readonly responseChars?: number;
  readonly fenced?: boolean;
  readonly validation?: TextErrorDetails["validation"];

  constructor(
    readonly reason: TextReason,
    readonly retry: "later" | "next_day" | "never",
    details: TextErrorDetails = {},
  ) {
    super(messages[reason]);
    this.code = details.code;
    this.responseChars = details.responseChars;
    this.fenced = details.fenced;
    this.validation = details.validation;
  }
}

const DAILY_QUOTA_CODE = "3036";
const permanentCodes = new Set([
  "5007",
  "5004",
  "3039",
  "3003",
  "5018",
  "5016",
  "3023",
  "3041",
  "5035",
  "5019",
  "5005",
  "3042",
  "5028",
  "3006",
]);

/** The code is a property of the error, or else the start of its message: "3040: capacity". */
function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (
    (typeof code === "number" || typeof code === "string") &&
    /^\d{4}$/.test(String(code))
  )
    return String(code);
  return typeof message === "string"
    ? message.match(/^(\d{4})(?=:)/)?.[1]
    : undefined;
}

function callError(error: unknown): TextError {
  const code = errorCode(error);
  if (!code) return new TextError("processing_error", "later");
  if (code === DAILY_QUOTA_CODE)
    return new TextError("provider_quota", "next_day", { code });
  return new TextError(
    "provider_error",
    permanentCodes.has(code) ? "never" : "later",
    { code },
  );
}

const envelope = z.object({ response: z.unknown() });

function parseAnswer(answer: unknown): unknown {
  const parsed = envelope.safeParse(answer);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    throw new TextError("invalid_response", "later", {
      validation: {
        field: issue.path[0] === "response" ? "response" : undefined,
        code: issue.code,
      },
    });
  }
  const { response } = parsed.data;
  if (typeof response !== "string") return response;
  // Some models wrap otherwise valid JSON in a Markdown fence.
  const text = response.trim();
  const json = text.replace(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i, "$1");
  try {
    return JSON.parse(json);
  } catch {
    throw new TextError("invalid_json", "later", {
      responseChars: json.length,
      fenced: text.startsWith("```"),
    });
  }
}

export function createTextProvider(
  ai: { run(model: string, input: unknown): Promise<unknown> } | undefined,
) {
  async function request(model: TextModel, input: TextInput) {
    let answer: unknown;
    try {
      if (!ai) throw new Error("The AI binding is missing");
      answer = await ai.run(textModels[model], {
        messages: [
          { role: "system", content: input.system },
          { role: "user", content: input.user },
        ],
        response_format: { type: "json_schema", json_schema: input.schema },
        max_tokens: input.maxOutputTokens,
        temperature: input.temperature,
      });
    } catch (error) {
      throw callError(error);
    }
    return parseAnswer(answer);
  }

  return {
    configured: Boolean(ai),
    /** For logs. */
    describe(model: TextModel): { provider: string; model: string } {
      return { provider: "workers_ai", model: textModels[model] };
    },
    /** Returns the parsed JSON answer. Throws TextError. */
    async generate(model: TextModel, input: TextInput): Promise<unknown> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // The timeout stops waiting; it does not cancel the request.
      return Promise.race([
        request(model, input),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new TextError("timeout", "later")),
            TIMEOUT_MS,
          );
        }),
      ]).finally(() => clearTimeout(timer));
    },
  };
}
