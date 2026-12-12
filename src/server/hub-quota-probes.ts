import { clearableDeadline } from "../lib/abort";
import type { OcxConfig, OcxProviderConfig } from "../types";
import { hubQuotaOwnership, MAX_HUB_QUOTA_ACCOUNTS, type HubQuotaReaders, type HubQuotaSnapshot } from "./hub-quota-snapshot";

const requestsByKey = new Map<string, number>();
let requestCount = 0;
let probeCount = 0;

// Two clients may share a key. Other keys keep capacity even when one client stalls.
export function admitHubQuotaRequest(key: string): (() => void) | undefined {
  const count = requestsByKey.get(key) ?? 0;
  if (count >= 2 || requestCount >= 8) return undefined;
  requestCount++;
  requestsByKey.set(key, count + 1);
  return () => {
    requestCount--;
    const remaining = requestsByKey.get(key)! - 1;
    if (remaining) requestsByKey.set(key, remaining);
    else requestsByKey.delete(key);
  };
}

type Reader = HubQuotaReaders[keyof HubQuotaReaders];
interface Probe {
  ownership: string;
  source: OcxProviderConfig | undefined;
  reader: Reader;
  controller: AbortController;
  signal: AbortSignal;
  result: Promise<HubQuotaSnapshot>;
  waiters: number;
  settled: boolean;
  cached?: { rows: HubQuotaSnapshot; expires: number };
}

const probes = new WeakMap<OcxConfig, Map<keyof HubQuotaReaders, Probe>>();

export async function readHubQuota(config: OcxConfig, provider: keyof HubQuotaReaders, reader: Reader, caller: AbortSignal): Promise<HubQuotaSnapshot> {
  caller.throwIfAborted();
  const slots = probes.get(config) ?? new Map<keyof HubQuotaReaders, Probe>();
  probes.set(config, slots);
  const source = config.providers[provider];
  const ownership = hubQuotaOwnership(config, provider);
  let probe = slots.get(provider);
  if (probe?.reader !== reader || probe.source !== source || probe.ownership !== ownership) probe = undefined;
  if (probe?.cached && probe.cached.expires > Date.now() && probe.cached.rows.isCurrent?.()) return probe.cached.rows;
  if (!probe || probe.settled || probe.signal.aborted) {
    // Count physical reads until they actually settle, even if a reader ignores its deadline.
    if (probeCount >= 4) throw new Error("Quota unavailable");
    probeCount++;
    const controller = new AbortController();
    const deadline = clearableDeadline(20_000, controller.signal);
    const result = Promise.resolve().then(() => reader(config, deadline.signal)).then(rows => {
      if (!deadline.signal.aborted && rows.length <= MAX_HUB_QUOTA_ACCOUNTS && rows.isCurrent && rows.every(row => row.quota != null)) {
        started.cached = { rows, expires: Date.now() + 1_000 };
      }
      return rows;
    }).finally(() => {
      probeCount--;
      started.settled = true;
      deadline.clear();
      if (!started.cached && slots.get(provider) === started) slots.delete(provider);
    });
    const started: Probe = { ownership, source, reader, controller, signal: deadline.signal, result, waiters: 0, settled: false };
    slots.set(provider, started);
    probe = started;
  }
  probe.waiters++;
  const signal = AbortSignal.any([caller, probe.signal]);
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(signal.reason);
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", onAbort, { once: true });
    return await Promise.race([probe.result, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (--probe.waiters === 0 && !probe.settled && !probe.cached) probe.controller.abort();
  }
}
