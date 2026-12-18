import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { connectionStateOf } from "@uniqbit/mate-core/studio";

import { type ConnectionMonitor, startConnectionMonitor } from "../stores/connection";

const MAX_RETRIES = 3;

export const retryUnlessRestart = (failures: number, error: unknown): boolean =>
  failures < MAX_RETRIES && connectionStateOf(error) !== "restart";

/**
 * The page's query client. In the browser every failed query or mutation makes the page's
 * connection monitor probe; during SSR there is no monitor, so `window` stays untouched.
 */
export function createStudioQueryClient(): QueryClient {
  const browser = typeof window !== "undefined";
  let monitor: ConnectionMonitor | null = null;
  const suspect = () => monitor?.suspect();
  const queryClient = new QueryClient({
    queryCache: new QueryCache({ onError: suspect }),
    mutationCache: new MutationCache({ onError: suspect }),
    defaultOptions: {
      queries: { staleTime: 5_000, gcTime: Infinity, retry: browser ? retryUnlessRestart : 0 },
    },
  });
  if (browser) monitor = startConnectionMonitor({ queryClient });
  return queryClient;
}
