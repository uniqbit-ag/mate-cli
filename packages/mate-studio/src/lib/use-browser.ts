import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

export function useBrowserValue<T>(browser: () => T, server: T): T {
  return useSyncExternalStore(subscribe, browser, () => server);
}

export function useBrowser(): boolean {
  return useBrowserValue(() => true, false);
}
