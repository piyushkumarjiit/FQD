import { PROVIDER_NAMES } from '../../constants/theme';
import type { ProviderType } from '../../models/types';
import { RECIPE_PROVIDERS } from '../../models/types';
import { AntigravityProvider } from './AntigravityProvider';
import { ChatGPTProvider } from './ChatGPTProvider';
import { ClaudeProvider } from './ClaudeProvider';
import { GeminiProvider } from './GeminiProvider';
import { RecipeProvider } from './recipe';
import type { UsageProvider } from './UsageProvider';

const defaultCustomProvider = new RecipeProvider('custom', 'Custom');

const providerMap: Partial<Record<ProviderType, UsageProvider>> = {
  antigravity: new AntigravityProvider(),
  claude: new ClaudeProvider(),
  chatgpt: new ChatGPTProvider(),
  gemini: new GeminiProvider(),
  custom: defaultCustomProvider,
};

for (const recipeProviderType of RECIPE_PROVIDERS) {
  const displayName = PROVIDER_NAMES[recipeProviderType] || recipeProviderType;
  providerMap[recipeProviderType] = new RecipeProvider(recipeProviderType, displayName);
}

/** Resolve the `UsageProvider` adapter for a given provider type, falling back to `custom`. */
export function getProvider(providerType: ProviderType): UsageProvider {
  return providerMap[providerType] ?? defaultCustomProvider;
}

export * from './AntigravityProvider';
export { ChatGPTProvider, parseChatGPTUsage } from './ChatGPTProvider';
export { ClaudeProvider, parseClaudeUsage } from './ClaudeProvider';
export { GeminiProvider } from './GeminiProvider';
export { RecipeProvider, applyRecipe, autoDetectWindows, mapWindow, resolvePath } from './recipe';
export type { FetchUsageOptions, ProviderFetchResult, UsageProvider } from './UsageProvider';
