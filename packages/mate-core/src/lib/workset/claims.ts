import { parse, stringify } from "yaml";

import { OWNER_FILE } from "../../runtime/submitted-arrivals";

import type { Claim } from "./projection";

export { OWNER_FILE };

export interface Operator {
  id: string;
  label: string;
}

export type OwnerRead =
  | { status: "absent" }
  | { status: "owned"; owner: Operator }
  | { status: "invalid"; diagnostic: string };

const OPERATOR_ID = /^[^\s@]+@[^\s@]+$/;

export function isOperatorId(id: string): boolean {
  return id.length <= 254 && OPERATOR_ID.test(id);
}

export function parseOwner(source: string | null): OwnerRead {
  if (source === null) return { status: "absent" };
  let document: unknown;
  try {
    document = parse(source);
  } catch {
    return { status: "invalid", diagnostic: `${OWNER_FILE} is not YAML` };
  }
  const owner = (document as { owner?: unknown } | null)?.owner as
    | { id?: unknown; label?: unknown }
    | undefined;
  if (
    !owner ||
    typeof owner.id !== "string" ||
    !isOperatorId(owner.id) ||
    typeof owner.label !== "string" ||
    !owner.label.trim() ||
    owner.label.length > 128
  ) {
    return {
      status: "invalid",
      diagnostic: `${OWNER_FILE} names no owner with an email and a name`,
    };
  }
  return { status: "owned", owner: { id: owner.id.toLowerCase(), label: owner.label.trim() } };
}

export function serializeOwner(owner: Operator): string {
  return stringify({ owner: { id: owner.id, label: owner.label } });
}

export type GroupClaim =
  | { kind: "none" }
  | { kind: "owned"; owner: Operator }
  | { kind: "conflict"; diagnostic: string };

export function groupClaim(reads: readonly OwnerRead[]): GroupClaim {
  const invalid = reads.find((read) => read.status === "invalid");
  if (invalid?.status === "invalid") return { kind: "conflict", diagnostic: invalid.diagnostic };
  const owners = reads.flatMap((read) => (read.status === "owned" ? [read.owner] : []));
  if (owners.length === 0) return { kind: "none" };
  const ids = new Set(owners.map((owner) => owner.id));
  if (ids.size > 1) {
    return {
      kind: "conflict",
      diagnostic: `its changes name different owners (${[...new Set(owners.map((o) => o.label))].join(", ")})`,
    };
  }
  if (owners.length < reads.length) {
    return { kind: "conflict", diagnostic: "only some of its changes are claimed" };
  }
  return { kind: "owned", owner: owners[0]! };
}

export function claimAs(reads: readonly OwnerRead[], operator: Operator | null | undefined): Claim {
  const claim = groupClaim(reads);
  if (claim.kind !== "owned") return claim;
  return claim.owner.id === operator?.id.toLowerCase()
    ? { kind: "mine", label: claim.owner.label }
    : { kind: "other", label: claim.owner.label };
}
