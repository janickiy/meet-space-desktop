import type { QueryClient } from "@tanstack/react-query";

/** Discard only the departing session. React may detach its observers after
 * clear(), when the entries are no longer reachable through the cache.
 * Disarm GC on those objects so unsubscribe and a cancelled fetch's finally
 * cannot keep them alive for another five minutes. New entries keep their TTL. */
export function clearSessionCache(client: QueryClient) {
  for (const query of client.getQueryCache().getAll()) query.gcTime = Infinity;
  for (const mutation of client.getMutationCache().getAll()) {
    mutation.gcTime = Infinity;
    // Unlike QueryCache.clear, MutationCache.clear doesn't destroy its timers.
    mutation.destroy();
  }
  client.clear();
}
