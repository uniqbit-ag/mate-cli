import type { StudioConnectionState } from "@uniqbit/mate-core/studio";

import { Button } from "../components/ui/button";
import { useConnectionState } from "../stores/connection";

const MESSAGES: Record<Exclude<StudioConnectionState, "online">, string> = {
  offline: "Connection to Studio lost",
  "signed-out": "Connection to Studio lost — reload to sign in again",
  expired: "Session expired — open the address Studio printed when it started",
  "host-refused": "Studio does not answer to this host",
  restart: "Studio's files changed on disk — stop this Studio and start it again, then reload",
};

const reloadPage = () => location.reload();

export function ConnectionBanner({ reload = reloadPage }: { reload?: () => void }) {
  const state = useConnectionState((current) => current.state);
  // The live region stays mounted, so a screen reader announces the text when it appears.
  return (
    <div role="status" aria-live="polite">
      {state === "online" ? null : (
        <div className="mx-8 mt-3 flex items-center gap-3 rounded-card border border-warn bg-warn-soft px-4 py-2.5 text-sm max-sm:mx-4">
          <span className="flex-1">{MESSAGES[state]}</span>
          {state === "host-refused" ? null : (
            <Button size="sm" onClick={reload}>
              Reload
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
