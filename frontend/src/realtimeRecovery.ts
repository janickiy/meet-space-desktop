import {
  isCancelledError,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import {
  api,
  ApiError,
  getSessionGeneration,
  subscribeAccessToken,
} from "./api";

// A queued transport event can arrive after identity replacement but before
// React runs the previous effect's cleanup, even for the same account ID.
export function useCurrentSessionCheck() {
  const generation = useSyncExternalStore(
    subscribeAccessToken,
    getSessionGeneration,
    getSessionGeneration,
  );
  return useCallback(() => generation === getSessionGeneration(), [generation]);
}

/** Short-lived successful handshakes must not restart a one-second reconnect loop. */
export function reconnectBackoff() {
  let failures = 0;
  let openedAt: number | undefined;
  return {
    opened() {
      openedAt = Date.now();
    },
    delay() {
      if (openedAt !== undefined && Date.now() - openedAt >= 10_000)
        failures = 0;
      openedAt = undefined;
      const base = Math.min(24_000, 1000 * 2 ** failures);
      failures = Math.min(failures + 1, 5);
      return Math.round(base * (1 + Math.random() / 4));
    },
  };
}

/** A policy close can mean an expired short-lived ticket or revoked access. */
export async function reconnectAllowed(event: CloseEvent, signal: AbortSignal) {
  if (signal.aborted) return false;
  if (
    event.code !== 1008 ||
    [
      "broker_unavailable",
      "slow_client",
      "state_unavailable",
      "authentication_unavailable",
    ].includes(event.reason)
  )
    return true;
  if (
    !["authentication_expired", "authentication_revoked"].includes(event.reason)
  )
    return false;
  try {
    await api.me(signal);
  } catch (error) {
    if (
      error instanceof ApiError &&
      [401, 403, 404, 409].includes(error.status)
    )
      return false;
  }
  return !signal.aborted && event.reason === "authentication_expired";
}

// Polls, WSS and SSE can overlap. Query joins an active request when cancelRefetch
// is false, but that response may describe the world before the new event.
// Schedule at most one trailing refresh for this exact cache entry.
const pending = new WeakMap<object, Promise<unknown>>();

export function refreshRealtimeQuery(client: QueryClient, queryKey: QueryKey) {
  const cache = client.getQueryCache();
  for (const query of cache.findAll({ queryKey, fetchStatus: "fetching" })) {
    const current = query.promise;
    if (!current || pending.get(query) === current) continue;
    pending.set(query, current);
    const generation = getSessionGeneration();
    const refresh = (error?: unknown) => {
      if (pending.get(query) !== current) return;
      pending.delete(query);
      if (
        generation !== getSessionGeneration() ||
        isCancelledError(error) ||
        (error instanceof ApiError && [401, 403, 404].includes(error.status)) ||
        cache.get(query.queryHash) !== query ||
        (query.promise && query.promise !== current)
      )
        return;
      void client.invalidateQueries(
        { queryKey: query.queryKey, exact: true },
        { cancelRefetch: false },
      );
    };
    void current.then(() => refresh(), refresh);
  }
  void client.invalidateQueries(
    { queryKey, predicate: (query) => query.state.fetchStatus !== "fetching" },
    { cancelRefetch: false },
  );
}
