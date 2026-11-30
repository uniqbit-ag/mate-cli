import type { SubmittedFolder } from "../../runtime/companion-git-state";
import { claimAs, type Operator } from "./claims";
import { configuredOperator, workGit } from "./git-transaction";
import {
  activeMembers,
  type InventoryWorkset,
  readWorkInventory,
  type WorkInventory,
} from "./inventory";
import { type Claim, type OwnershipFacts, type Progress, startRefusalOf } from "./projection";
import { branchProbe } from "./repositories";
import {
  compareWorkset,
  planProblems,
  type RemoteBacklog,
  readTeamBacklog,
  remoteOnlyEntries,
} from "./sharing";

function claimOf(
  entry: InventoryWorkset,
  backlog: RemoteBacklog,
  operator: Operator | undefined,
): Claim {
  return claimAs(
    activeMembers(entry).flatMap((name) => {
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

export interface StartCheck {
  needsPlan: boolean;
  inventory?: WorkInventory;
}

export async function startRefusal(
  companionPath: string,
  id: string,
  check: StartCheck,
): Promise<string | null> {
  const [inventory, backlog] = await Promise.all([
    check.inventory ?? readWorkInventory(companionPath),
    readTeamBacklog(companionPath),
  ]);
  const entry = findEntry(inventory, backlog, id);
  if (!entry) return `no Workset ${id}`;
  if (!entry.actionable) return entry.diagnostics[0] ?? "it cannot be started";
  const operator = (await configuredOperator(workGit(companionPath))) ?? undefined;
  const refusal = startRefusalOf(await ownershipFacts(companionPath, entry, backlog, operator));
  if (refusal) return refusal;
  const members = activeMembers(entry);
  if (check.needsPlan && members.length > 0) {
    const problems = await planProblems(companionPath, members);
    if (problems.length > 0) return problems.join("; ");
  }
  return null;
}

export async function reserveManualLaunch(
  companionPath: string,
  subject: { kind: "workset" | "change"; name: string },
): Promise<string | null> {
  const inventory = await readWorkInventory(companionPath);
  const entry = inventory.worksets.find((candidate) =>
    subject.kind === "workset"
      ? candidate.id === subject.name
      : candidate.members.some(
          (member) => member.kind === "active" && member.name === subject.name,
        ),
  );
  if (!entry) return `this companion has no ${subject.kind} named ${subject.name}`;
  return startRefusal(companionPath, entry.id, { needsPlan: subject.kind === "change", inventory });
}
