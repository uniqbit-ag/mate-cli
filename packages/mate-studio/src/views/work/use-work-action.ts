import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { WorkRequest, WorkResult } from "@uniqbit/mate-core/studio";

import { afterWorkAction } from "../../lib/studio-queries";
import { runWorkAction } from "../../server/work";

export function newWorkKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function useWorkAction(companion: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (request: WorkRequest): Promise<WorkResult> =>
      runWorkAction({ data: { companion, request } }),
    onSettled: (_result, _error, request) =>
      request.action === "share-preview" ? undefined : afterWorkAction(queryClient, companion),
  });
}

export function workResultOf(mutation: {
  data: WorkResult | undefined;
  error: unknown;
}): WorkResult | undefined {
  if (!mutation.error) return mutation.data;
  const { error } = mutation;
  return {
    ok: false,
    kind: "failed",
    reason: error instanceof Error && error.message ? error.message : "The request failed.",
  };
}

export const REFUSAL_HINTS: Record<string, string> = {
  stale: "Something changed meanwhile. Review the current state and confirm again.",
  access: "This needs write access, or it is someone else's.",
};
