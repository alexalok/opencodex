import { isCodexQuotaIdentityCurrent, sameCodexQuotaIdentity } from "../codex/auth-api/quota-identity";
import { codexAccountRecordFromSnapshot, loadCodexAccountRecordSnapshot } from "../codex/account-store";
import { createResetCreditWhamClient, listCodexAuthAccountsSnapshot } from "../codex/auth-api";
import { captureMainAccountIdentityGeneration, getMainQuotaCredentialGeneration, isMainAccountIdentityGenerationLive } from "../codex/main-account-cache";
import { fetchAnthropicHubAccountQuota } from "../providers/quota/hub-anthropic";
import { captureProviderAccountQuotaEpoch, type ProviderAccountQuota } from "../providers/quota/account-cache";
import { anthropicCredentialEvidenceKey, getAccountSet } from "../oauth/store";
import type { OcxConfig } from "../types";

export const MAX_HUB_QUOTA_ACCOUNTS = 128;
export interface HubQuotaAccount {
  id: string;
  alias?: string;
  email?: string;
  plan?: string | null;
  isMain?: boolean;
  paused?: boolean;
  autoSwitchThresholdOverride?: number | null;
  quota?: { weeklyPercent?: number; weeklyResetAt?: number; fiveHourPercent?: number } | null;
  resetCreditExpirations?: string[] | null;
}
export type HubQuotaSnapshot = HubQuotaAccount[] & { readonly isCurrent?: () => boolean };
function ownedSnapshot(rows: HubQuotaAccount[], isCurrent: () => boolean): HubQuotaSnapshot {
  if (!isCurrent()) throw new Error("Quota unavailable");
  Object.defineProperty(rows, "isCurrent", { value: isCurrent });
  return rows;
}
export interface HubQuotaReaders {
  openai(config: OcxConfig, signal?: AbortSignal): Promise<HubQuotaSnapshot>;
  anthropic(config: OcxConfig, signal?: AbortSignal): Promise<HubQuotaSnapshot>;
}

/** Capture the credential owners before sharing a physical read with another caller. */
export function hubQuotaOwnership(config: OcxConfig, provider: keyof HubQuotaReaders): string {
  if (provider === "openai") {
    const accounts = config.codexAccounts ?? [];
    if (accounts.length >= MAX_HUB_QUOTA_ACCOUNTS) throw new Error("Quota unavailable");
    const records = accounts.length ? loadCodexAccountRecordSnapshot() : {};
    return JSON.stringify([captureMainAccountIdentityGeneration(), getMainQuotaCredentialGeneration(),
      accounts.map(account => [account.id, codexAccountRecordFromSnapshot(records, account.id)?.generation])]);
  }
  const accounts = getAccountSet("anthropic")?.accounts ?? [];
  if (accounts.length > MAX_HUB_QUOTA_ACCOUNTS) throw new Error("Quota unavailable");
  return JSON.stringify([captureProviderAccountQuotaEpoch("anthropic"), accounts.map(account =>
    [account.id, account.paused, account.needsReauth, anthropicCredentialEvidenceKey(account)])]);
}

/** Existing quota reads may refresh cached metadata/credentials, never select or pause accounts. */
export const hubQuotaReaders: HubQuotaReaders = {
  async openai(config, signal) {
    signal?.throwIfAborted();
    if ((config.codexAccounts?.length ?? 0) >= MAX_HUB_QUOTA_ACCOUNTS) throw new Error("Quota unavailable");
    const snapshot = await listCodexAuthAccountsSnapshot(config);
    const pool = snapshot.accounts.filter(account => !account.isMain);
    const accounts = snapshot.accounts.filter(account => !account.isMain || !pool.some(other => sameCodexQuotaIdentity(account, other)));
    const roster = JSON.stringify(config.codexAccounts?.map(account => account.id) ?? []);
    const records = pool.length ? loadCodexAccountRecordSnapshot() : {};
    const generations = new Map(snapshot.accounts.filter(account => !account.isMain).map(account => [account.id, codexAccountRecordFromSnapshot(records, account.id)?.generation]));
    // Bound upstream concurrency; expiration failure preserves independently available quota.
    const rows: HubQuotaAccount[] = [];
    for (let offset = 0; offset < accounts.length; offset += 8) {
      signal?.throwIfAborted();
      const batch = await Promise.all(accounts.slice(offset, offset + 8).map(async account => {
        let resetCreditExpirations: string[] | null = null;
        if (account.hasCredential) {
          try {
            const result = await createResetCreditWhamClient(config, account.id).inspect();
            resetCreditExpirations = result.available_count === 0 ? [] : result.credits.flatMap(credit => credit.expires_at === null ? [] : [credit.expires_at]);
          } catch { /* Unknown remains null. Never expose upstream errors. */ }
        }
        return { ...account, resetCreditExpirations };
      }));
      rows.push(...batch);
    }
    signal?.throwIfAborted();
    const isCurrent = () => {
      const current = pool.length ? loadCodexAccountRecordSnapshot() : {};
      return isMainAccountIdentityGenerationLive(snapshot.mainIdentityGeneration)
      && snapshot.accounts.every(account => isCodexQuotaIdentityCurrent(account, current))
      && roster === JSON.stringify(config.codexAccounts?.map(account => account.id) ?? [])
      && rows.every(row => row.isMain || (config.codexAccounts?.some(account => account.id === row.id)
        && generations.get(row.id) === codexAccountRecordFromSnapshot(current, row.id)?.generation));
    };
    return ownedSnapshot(rows, isCurrent);
  },
  async anthropic(config, signal) {
    signal?.throwIfAborted();
    const provider = config.providers.anthropic;
    const accounts = getAccountSet("anthropic")?.accounts ?? [];
    if (accounts.length > MAX_HUB_QUOTA_ACCOUNTS) throw new Error("Quota unavailable");
    const roster = JSON.stringify(accounts.map(account => account.id));
    const rows: ProviderAccountQuota[] = [];
    for (let offset = 0; offset < accounts.length; offset += 8) {
      signal?.throwIfAborted();
      rows.push(...await Promise.all(accounts.slice(offset, offset + 8).map(account => fetchAnthropicHubAccountQuota(account.id))));
    }
    signal?.throwIfAborted();
    const current = getAccountSet("anthropic")?.accounts ?? [];
    const isCurrent = () => config.providers.anthropic === provider
      && roster === JSON.stringify(getAccountSet("anthropic")?.accounts.map(account => account.id) ?? [])
      && rows.every(row => row.isCurrent?.() !== false);
    return ownedSnapshot(current.map(account => ({
      id: account.id, alias: account.alias,
      quota: rows.find(row => row.accountId === account.id)?.quota ?? null,
    })), isCurrent);
  },
};
