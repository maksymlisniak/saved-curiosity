import { createPageProvider } from "./firecrawl";
import { createTextProvider } from "./workers-ai";

export type { TextModel } from "./models";
export { PageError, type PageContent } from "./firecrawl";
export { TextError, type TextInput } from "./workers-ai";

export type ProviderEnv = {
  AI?: { run(model: string, input: unknown): Promise<unknown> };
  FIRECRAWL_API_KEY?: string;
};

export type Providers = ReturnType<typeof createProviders>;

export function createProviders(env: ProviderEnv) {
  return {
    text: createTextProvider(env.AI),
    pages: createPageProvider(env.FIRECRAWL_API_KEY),
  };
}
