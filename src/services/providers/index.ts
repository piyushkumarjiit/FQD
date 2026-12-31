import { PROVIDER_NAMES } from '../../constants/theme';
import type { ProviderType } from '../../models/types';
import { AntigravityProvider } from './AntigravityProvider';
import { ChatGPTProvider } from './ChatGPTProvider';
import { ClaudeProvider } from './ClaudeProvider';
import { failureSnapshot } from './common';
import type { ProviderFetchResult, UsageProvider } from './UsageProvider';

/**
 * Fallback adapter for provider types that no longer have a direct-polling
 * implementation (removed recipe/cookie scrapers or `custom`), so stored
 * accounts surface an honest `not_configured` status instead of crashing.
 */
class UnsupportedProvider implements UsageProvider {
  readonly id: string;
  readonly type: ProviderType;
  readonly name: string;

  constructor(type: ProviderType) {
    this.id = type;
    this.type = type;
    this.name = PROVIDER_NAMES[type] || String(type);
  }

  validateCredentials(): boolean {
    return false;
  }

  async fetchUsage(accountId: string): Promise<ProviderFetchResult> {
    return {
      snapshot: failureSnapshot(
        accountId,
        this.type,
        'not_configured',
        `Direct ${this.name} polling is not supported. Use CLIProxy or local reporting instead.`
      ),
    };
  }
}

const providerMap: Partial<Record<ProviderType, UsageProvider>> = {
  antigravity: new AntigravityProvider(),
  claude: new ClaudeProvider(),
  chatgpt: new ChatGPTProvider(),
};

/** Resolve the `UsageProvider` adapter for a given provider type, falling back to `UnsupportedProvider`. */
export function getProvider(providerType: ProviderType): UsageProvider {
  return providerMap[providerType] ?? new UnsupportedProvider(providerType);
}

export * from './AntigravityProvider';
export { ChatGPTProvider, parseChatGPTUsage } from './ChatGPTProvider';
export { ClaudeProvider, parseClaudeUsage } from './ClaudeProvider';
export type { FetchUsageOptions, ProviderFetchResult, UsageProvider } from './UsageProvider';
