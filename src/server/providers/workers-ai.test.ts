import { describe, expect, it, mock, spyOn } from "bun:test";
import { createProviders, TextError, type TextInput } from "./index";

const input: TextInput = {
  system: "Follow the rules.",
  user: "Page text",
  schema: { type: "object", properties: { title: { type: "string" } } },
  maxOutputTokens: 100,
  temperature: 0.5,
};
const generate = (run: (...args: unknown[]) => Promise<unknown>) =>
  createProviders({ AI: { run } }).text.generate("llama-3.1-8b-fast", input);
const failure = (run: (...args: unknown[]) => Promise<unknown>) =>
  generate(run).then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(TextError);
      return error as TextError;
    },
  );
const failsWith = (error: unknown) =>
  failure(async () => {
    throw error;
  });

describe("Workers AI request", () => {
  it("sends the whole request in the format of Workers AI", async () => {
    const calls: unknown[] = [];
    await generate(async (...args) => {
      calls.push(args);
      return { response: {} };
    });
    // Written by hand on purpose: importing the constants would hide a change.
    expect(calls).toEqual([
      [
        "@cf/meta/llama-3.1-8b-instruct-fp8-fast",
        {
          messages: [
            { role: "system", content: "Follow the rules." },
            { role: "user", content: "Page text" },
          ],
          response_format: {
            type: "json_schema",
            json_schema: {
              type: "object",
              properties: { title: { type: "string" } },
            },
          },
          max_tokens: 100,
          temperature: 0.5,
        },
      ],
    ]);
  });

  it("describes the provider and model for logs", () => {
    expect(createProviders({}).text.describe("llama-3.1-8b-fast")).toEqual({
      provider: "workers_ai",
      model: "@cf/meta/llama-3.1-8b-instruct-fp8-fast",
    });
  });

  it("is configured only with an AI binding", () => {
    expect(createProviders({}).text.configured).toBe(false);
    expect(
      createProviders({ AI: { run: async () => ({}) } }).text.configured,
    ).toBe(true);
  });
});

describe("Workers AI answer", () => {
  it("returns an object, plain JSON text and fenced JSON text as the same value", async () => {
    const value = { title: "Page" };
    for (const response of [
      value,
      '{"title":"Page"}',
      '```json\n{"title":"Page"}\n```',
      '  ```\n{"title":"Page"}\n```\n',
    ])
      expect(await generate(async () => ({ response }))).toEqual(value);
  });

  it("reports the length and fence of text that is not JSON, without the text", async () => {
    for (const [response, details] of [
      ['{"title":"secret', { responseChars: 16, fenced: false }],
      ['```json\n{"title":"secret\n```', { responseChars: 16, fenced: true }],
      ['```json\n{"title":"secret', { responseChars: 24, fenced: true }],
    ] as const) {
      const error = await failure(async () => ({ response }));
      expect(error).toMatchObject({
        reason: "invalid_json",
        retry: "later",
        ...details,
      });
      expect(String(error)).not.toContain("secret");
    }
  });

  it("reports an answer without a response", async () => {
    expect(await failure(async () => ({}))).toMatchObject({
      reason: "invalid_response",
      retry: "later",
      validation: { field: "response", code: "invalid_type" },
    });
    for (const answer of [null, undefined, "text"]) {
      const error = await failure(async () => answer);
      expect(error).toMatchObject({
        reason: "invalid_response",
        retry: "later",
      });
      expect(error.validation).toEqual({ code: "invalid_type" });
    }
  });
});

describe("Workers AI failure classification", () => {
  it("distinguishes quota, capacity and configuration errors", async () => {
    expect(await failsWith(new Error("3036: daily limit"))).toMatchObject({
      reason: "provider_quota",
      retry: "next_day",
      code: "3036",
    });
    expect(await failsWith(new Error("3040: capacity"))).toMatchObject({
      reason: "provider_error",
      retry: "later",
      code: "3040",
    });
    expect(await failsWith(new Error("3042: invalid model"))).toMatchObject({
      reason: "provider_error",
      retry: "never",
      code: "3042",
    });
    expect(
      await failsWith(new SyntaxError("provider parsing issue")),
    ).toMatchObject({ reason: "processing_error", retry: "later" });
    const unknown = await failsWith(new Error("unknown secret"));
    expect(unknown).toMatchObject({
      reason: "processing_error",
      retry: "later",
    });
    expect(unknown.code).toBeUndefined();
    expect(String(unknown)).not.toContain("secret");
  });

  it("does not retry any code that cannot succeed later", async () => {
    // Written by hand on purpose, like the request above.
    for (const code of [
      "3003",
      "3006",
      "3023",
      "3039",
      "3041",
      "3042",
      "5004",
      "5005",
      "5007",
      "5016",
      "5018",
      "5019",
      "5028",
      "5035",
    ])
      expect(await failsWith(new Error(`${code}: failed`))).toMatchObject({
        reason: "provider_error",
        retry: "never",
        code,
      });
  });

  it("reads the code from the error, or else from the start of its message", async () => {
    const coded = (code: unknown, message: string) =>
      Object.assign(new Error(message), { code });
    for (const [error, code] of [
      [coded(3036, "3040: capacity"), "3036"],
      [coded("3042", "failed"), "3042"],
      [coded(12, "3040: capacity"), "3040"],
      [{ code: 3040 }, "3040"],
      [new Error("failed with 3036: quota"), undefined],
      [new Error("3036 quota"), undefined],
      [new Error("30361: other"), undefined],
      ["3036: quota", undefined],
      [undefined, undefined],
    ] as const)
      expect((await failsWith(error)).code).toBe(code);
  });

  it("clears its timer after an answer", async () => {
    const handle = { timer: "ai" };
    const set = spyOn(globalThis, "setTimeout").mockImplementation(
      (() => handle) as unknown as typeof setTimeout,
    );
    const clear = spyOn(globalThis, "clearTimeout").mockImplementation(
      () => {},
    );
    try {
      expect(await generate(async () => ({ response: { ok: true } }))).toEqual({
        ok: true,
      });
      expect(set).toHaveBeenCalledTimes(1);
      expect(clear.mock.calls as unknown[][]).toEqual([[handle]]);
    } finally {
      clear.mockRestore();
      set.mockRestore();
    }
  });

  it("stops waiting after 240 seconds", async () => {
    const timers: { delay?: number; fire: () => void }[] = [];
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      fire: () => void,
      delay?: number,
    ) => {
      timers.push({ delay, fire });
      return 0;
    }) as unknown as typeof setTimeout);
    try {
      const run = mock(() => new Promise<never>(() => {}));
      const result = failure(run);
      expect(run).toHaveBeenCalledTimes(1);
      expect(timers.map(({ delay }) => delay)).toEqual([240_000]);
      timers[0].fire();
      expect(await result).toMatchObject({
        reason: "timeout",
        retry: "later",
      });
    } finally {
      timer.mockRestore();
    }
  });
});
