import type { AccountCredentials, ProviderType, UsageSnapshot } from '../../models/types';
export type FetchUsageOptions = { allowDisabled?: boolean };
/** Result returned by a provider adapter's `fetchUsage` call. */
export type ProviderFetchResult = { snapshot: UsageSnapshot; updatedCredentials?: AccountCredentials };
/** Adapter contract for validating account credentials and fetching usage quotas. */
export type UsageProvider = {
  readonly id: string; readonly type: ProviderType; readonly name: string;
  fetchUsage: (
    accountId: string,
    credentials: AccountCredentials,
    options?: FetchUsageOptions
  ) => Promise<ProviderFetchResult>;
  validateCredentials: (credentials: AccountCredentials) => boolean;
};
