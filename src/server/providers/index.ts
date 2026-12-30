import { createTextProvider } from "./workers-ai";

export type { TextModel } from "./models";
export { TextError, type TextInput } from "./workers-ai";

export type ProviderEnv = {
  AI?: { run(model: string, input: unknown): Promise<unknown> };
};

export type Providers = ReturnType<typeof createProviders>;

export function createProviders(env: ProviderEnv) {
  return { text: createTextProvider(env.AI) };
}
