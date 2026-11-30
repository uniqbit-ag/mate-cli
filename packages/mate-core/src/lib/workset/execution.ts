import type { SubmittedFolder } from "../../runtime/companion-git-state";
import { claimAs, type Operator } from "./claims";
import { activeMembers, type InventoryWorkset, type WorkInventory } from "./inventory";
import type { Claim, OwnershipFacts, Progress } from "./projection";
import { branchProbe } from "./repositories";
import { claimGroupOf, compareWorkset, type RemoteBacklog, remoteOnlyEntries } from "./sharing";

function claimOf(
  entry: InventoryWorkset,
  backlog: RemoteBacklog,
  operator: Operator | undefined,
): Claim {
  return claimAs(
    claimGroupOf(entry, backlog).flatMap((name) => {
      const remote = backlog.changes.get(name);
      return remote ? [remote.owner] : [];
    }),
    operator,
  );
}

async function progressOf(
  entry: InventoryWorkset,
  backlog: RemoteBacklog,
  branchHere: (branch: string) => Promise<boolean>,
): Promise<Progress> {
  const branches = [
    ...new Set([
      ...entry.branches,
      ...activeMembers(entry).flatMap((name) => backlog.changes.get(name)?.links.branches ?? []),
    ]),
  ];
  if (branches.length === 0) return { kind: "none" };
  for (const branch of branches) {
    // oxlint-disable-next-line no-await-in-loop -- usually one branch per Workset
    if (await branchHere(branch)) return { kind: "here", branch };
  }
  return { kind: "elsewhere", branch: branches[0]! };
}

export interface OwnershipReads {
  branchHere?: (branch: string) => Promise<boolean>;
  recorded?: Record<string, SubmittedFolder>;
}

export async function ownershipFacts(
  companionPath: string,
  entry: InventoryWorkset,
  backlog: RemoteBacklog,
  operator: Operator | undefined,
  reads: OwnershipReads = {},
): Promise<OwnershipFacts> {
  const [sharing, progress] = await Promise.all([
    compareWorkset(companionPath, entry, backlog, { recorded: reads.recorded }),
    progressOf(entry, backlog, reads.branchHere ?? branchProbe(companionPath)),
  ]);
  return { sharing, claim: claimOf(entry, backlog, operator), progress };
}

export function findEntry(
  inventory: WorkInventory,
  backlog: RemoteBacklog,
  id: string,
): InventoryWorkset | undefined {
  const local = inventory.worksets.find((entry) => entry.id === id);
  if (local) return local;
  const changes = new Set(
    inventory.worksets.flatMap((entry) => entry.members.map((member) => member.name)),
  );
  return remoteOnlyEntries(backlog, changes).find((entry) => entry.id === id);
}
