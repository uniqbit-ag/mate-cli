import { formatCollectedAt } from "@uniqbit/mate-core/studio";

import { useBrowserValue } from "../lib/use-browser";

/**
 * A moment in the viewer's own time zone. The shell is rendered on the server, whose zone may
 * differ (the factory appliance runs in UTC), so the time is filled in after the page hydrates.
 */
export function LocalTime({ at }: { at: number }) {
  const text = useBrowserValue(() => formatCollectedAt(at), "");
  return <time dateTime={new Date(at).toISOString()}>{text}</time>;
}
