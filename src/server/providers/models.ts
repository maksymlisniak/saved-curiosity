/** The model catalog. Other modules name a model; only this file knows its full ID. */
export const textModels = {
  "llama-3.1-8b-fast": "@cf/meta/llama-3.1-8b-instruct-fp8-fast",
} as const;

export type TextModel = keyof typeof textModels;
