import type { AccountCredentials, ProviderType, UsageSnapshot } from '../../models/types';

/** Result returned by a provider adapter's `fetchUsage` call. */
export type ProviderFetchResult = {
  snapshot: UsageSnapshot;
  updatedCredentials?: AccountCredentials;
};

export interface FetchUsageOptions {
  /** Probe even though CLIProxy reports the credential as disabled (FQD disabled it itself). */
  allowDisabled?: boolean;
}

/** Adapter contract for validating account credentials and fetching usage quotas. */
export type UsageProvider = {
  readonly id: string;
  readonly type: ProviderType;
  readonly name: string;
  validateCredentials(credentials: AccountCredentials): boolean;
  fetchUsage(accountId: string, credentials: AccountCredentials, options?: FetchUsageOptions): Promise<ProviderFetchResult>;
};
