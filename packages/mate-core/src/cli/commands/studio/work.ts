import { companionTicketFormat, TICKETS_OFF } from "../../../lib/delivery/branches";
import type { Operator } from "../../../lib/workset/claims";
import { findEntry, ownershipFacts } from "../../../lib/workset/execution";
import {
  configuredOperator,
  type GitFailure,
  isGitBacked,
  workGit,
} from "../../../lib/workset/git-transaction";
import {
  activeMembers,
  type InventoryWorkset,
  readWorkInventory,
} from "../../../lib/workset/inventory";
import {
  LOCAL_ONLY,
  NO_OPERATOR,
  projectWorkCard,
  type WorkActionId,
  type WorkCard,
  type WorkContext,
  type WorkFacts,
  type WorkMemberStatus,
  unsynced,
  workActionRefusalOf,
  declaredStartRefusalOf,
} from "../../../lib/workset/projection";
import { createOutcome, WorksetError } from "../../../lib/workset/record";
import { branchProbe, linkedRepositoryIdentities } from "../../../lib/workset/repositories";
import {
  deriveWorksetStage,
  memberProblem,
  WORKSET_STAGE_ORDER,
  type WorksetStageId,
} from "../../../lib/workset/stage";
import { collectChangeFacts } from "../../../lib/workset/stages";
import {
  claimGroupOf,
  confirmShare,
  planProblems,
  previewShare,
  readTeamBacklog,
  refreshTeam,
  type RemoteBacklog,
  remoteOnlyEntries,
  type SharePreview,
  type TeamStatus,
} from "../../../lib/workset/sharing";
import { sameMembers, updateClaim } from "../../../lib/workset/transactions";
import { readSubmittedFolders } from "../../../runtime/companion-git-state";
import { pendingSubmittedChanges } from "../../../runtime/pending-records";
import { WORK_ACTIONS, skillInstalledFor } from "./actions";
import type { StudioSkillInventory } from "./mate-inventory";
import type { StudioChange, StudioShippedChange } from "./payload";
import { runtimesWith } from "../../../runtime/agent-runtimes";
import type { TerminalAgent } from "./terminal";

export interface WorkLaunchOffer {
  action: string;
  subject: string;
  label: string;
  prompts: Partial<Record<TerminalAgent, string>>;
  runAgents: TerminalAgent[];
}

export interface StudioWorkCard extends WorkCard {
  title: string;
  memberNames: string[];
  claimMemberNames: string[];
  offers: WorkLaunchOffer[];
  needsYou: boolean;
}

export interface StudioWorkTeam {
  remote?: string;
  branch?: string;
  fetchedAt?: string;
  failure?: string;
}

export interface StudioWorkPayload {
  writable: boolean;
  operator: Operator | null;
  gitBacked: boolean;
  team: StudioWorkTeam;
  cards: StudioWorkCard[];
  linkedRepositories: string[];
  ticketFormat: string;
  diagnostics: string[];
}

export interface WorkInput {
  changes: readonly StudioChange[];
  shipped: readonly StudioShippedChange[];
  writable: boolean;
  skills?: StudioSkillInventory;
  terminalAgents?: TerminalAgent[];
  linkedRepositories?: string[];
  ticketFormat?: string;
}

function needsPerson(card: WorkCard): boolean {
  if (card.done || card.bucket !== "local") return false;
  return ["human-review", "merge-wait", "publish"].includes(card.stage);
}

function teamOf(status: TeamStatus): StudioWorkTeam {
  return {
    ...(status.shared ? { remote: status.shared.remote, branch: status.shared.branch } : {}),
    ...(status.fetchedAt ? { fetchedAt: status.fetchedAt } : {}),
    ...(status.failure ? { failure: status.failure.message } : {}),
  };
}

function earliestStage(
  stages: readonly WorksetStageId[],
  fallback: WorksetStageId,
): WorksetStageId {
  if (stages.length === 0) return fallback;
  return stages.reduce((a, b) =>
    WORKSET_STAGE_ORDER.indexOf(b) < WORKSET_STAGE_ORDER.indexOf(a) ? b : a,
  );
}

function wantedOffers(
  entry: InventoryWorkset,
  stage: WorksetStageId,
  members: readonly WorkMemberStatus[],
): { id: string; subject: string }[] {
  const active = activeMembers(entry);
  if (entry.record.changes.length === 0) {
    return [
      { id: "explore-workset", subject: entry.id },
      { id: "propose-workset", subject: entry.id },
    ];
  }
  if (active.length === 0) {
    if (entry.members.some((member) => member.kind === "active")) return [];
    const id = stage === "clarify-intent" ? "explore-workset" : "propose-workset";
    return [{ id, subject: entry.id }];
  }
  const own = earliestStage(
    members.filter((member) => active.includes(member.name)).map((member) => member.stage),
    stage,
  );
  if (own === "propose") return [{ id: "propose-workset", subject: entry.id }];
  if (own === "human-review" || own === "apply") {
    const waiting = new Set(
      members
        .filter((member) => member.stage !== "human-review" && member.stage !== "apply")
        .map((member) => member.name),
    );
    return active
      .filter((change) => !waiting.has(change))
      .map((change) => ({ id: "apply-change", subject: change }));
  }
  return [];
}

function offersFor(facts: WorkFacts, input: WorkInput): WorkLaunchOffer[] {
  if (!input.skills) return [];
  return wantedOffers(facts.inventory, facts.stage.stage, facts.members).flatMap(
    ({ id, subject }) => {
      const action = WORK_ACTIONS.find((candidate) => candidate.id === id)!;
      const copy = runtimesWith("studioTerminal").filter((agent) =>
        skillInstalledFor(input.skills!, action.skill, agent),
      );
      if (copy.length === 0) return [];
      return [
        {
          action: action.id,
          subject,
          label: action.label,
          prompts: Object.fromEntries(copy.map((agent) => [agent, action.prompts[agent](subject)])),
          runAgents: copy.filter((agent) => input.terminalAgents?.includes(agent)),
        },
      ];
    },
  );
}

interface WorkModel {
  context: WorkContext;
  facts: Map<string, WorkFacts>;
  backlog: RemoteBacklog;
  diagnostics: string[];
}

async function readWorkModel(
  companionPath: string,
  input: WorkInput,
  lastFailure?: GitFailure,
): Promise<WorkModel> {
  const git = workGit(companionPath);
  const gitBacked = await isGitBacked(git);
  const [inventory, backlog, operator, pending] = await Promise.all([
    readWorkInventory(companionPath),
    readTeamBacklog(companionPath, lastFailure),
    gitBacked ? configuredOperator(git) : Promise.resolve(null),
    gitBacked ? pendingSubmittedChanges(companionPath) : Promise.resolve([]),
  ]);
  const local = new Set(
    inventory.worksets.flatMap((entry) => entry.members.map((member) => member.name)),
  );
  const localIds = new Set(inventory.worksets.map((entry) => entry.id));
  const remote = remoteOnlyEntries(backlog, local);
  const shadowed = new Set(remote.filter((entry) => localIds.has(entry.id)).map((e) => e.id));
  const entries = [
    ...inventory.worksets.map((entry) =>
      shadowed.has(entry.id)
        ? {
            ...entry,
            diagnostics: [
              ...entry.diagnostics,
              `shared work on the inbox is also named ${entry.id}; rename one of them`,
            ],
            actionable: false,
          }
        : entry,
    ),
    ...remote.filter((entry) => !shadowed.has(entry.id)),
  ];
  const published = new Set(input.shipped.map((change) => change.anchor));
  const changeFacts = await collectChangeFacts(
    companionPath,
    entries
      .flatMap((entry) => entry.members)
      .filter((member) => !inventory.declared.has(member.name)),
    input.changes,
    published,
    { submitted: new Set(pending.map((change) => change.name)) },
  );
  for (const [name, declared] of inventory.declared) {
    if (declared.facts) changeFacts.set(name, declared.facts);
  }
  const reads = {
    branchHere: branchProbe(companionPath),
    recorded: gitBacked ? readSubmittedFolders(companionPath) : {},
  };
  const context: WorkContext = {
    writable: input.writable,
    ...(operator ? { operator } : {}),
    gitBacked,
  };
  const facts = new Map<string, WorkFacts>();
  await Promise.all(
    entries.map(async (entry) => {
      const stage = deriveWorksetStage(entry.record, entry.members, (name) =>
        changeFacts.get(name),
      );
      const ownership = gitBacked
        ? await ownershipFacts(companionPath, entry, backlog, operator ?? undefined, reads)
        : {
            sharing: LOCAL_ONLY,
            claim: { kind: "none" as const },
            progress: { kind: "none" as const },
          };
      const members: WorkMemberStatus[] = entry.members.map((member) => {
        const fact = changeFacts.get(member.name);
        const memberStage = fact
          ? deriveWorksetStage({ ...entry.record, changes: [member.name] }, [member], () => fact)
          : stage;
        return {
          name: member.name,
          stage: memberStage.stage,
          stageLabel: memberStage.label,
          delivered: memberStage.stage === "done",
          ...(member.kind === "missing" ? { problem: memberProblem(member) } : {}),
          ...(member.kind === "conflict" ? { problem: "listed by another Workset" } : {}),
        };
      });
      facts.set(entry.id, { inventory: entry, stage, members, ...ownership });
    }),
  );
  return {
    context,
    facts,
    backlog,
    diagnostics: inventory.diagnostics,
  };
}

async function assembleWork(
  companionPath: string,
  input: WorkInput,
  lastFailure?: GitFailure,
): Promise<StudioWorkPayload> {
  const model = await readWorkModel(companionPath, input, lastFailure);
  const cards = [...model.facts.values()]
    .map((facts): StudioWorkCard => {
      const card = projectWorkCard(facts, model.context);
      const entry = facts.inventory;
      const holdsSharedCopy = card.bucket !== "remote" && !unsynced(facts.sharing);
      return {
        ...card,
        title: entry.record.title,
        memberNames: activeMembers(entry),
        claimMemberNames: claimGroupOf(entry, model.backlog),
        offers: holdsSharedCopy ? offersFor(facts, input) : [],
        needsYou: needsPerson(card),
      };
    })
    .toSorted((a, b) => a.id.localeCompare(b.id));
  return {
    writable: input.writable,
    operator: model.context.operator ?? null,
    gitBacked: model.context.gitBacked,
    team: teamOf(model.backlog.status),
    cards,
    linkedRepositories: input.linkedRepositories ?? [],
    ticketFormat: input.ticketFormat ?? "none",
    diagnostics: model.diagnostics,
  };
}

export type WorkRequest =
  | { action: "capture"; text: string; repository?: string; ticket?: string }
  | { action: "refresh" }
  | { action: "share-preview"; workset: string; include?: string[] }
  | { action: "share"; workset: string; hash: string; include?: string[]; key: string }
  | { action: "claim" | "release"; workset: string; members: string[]; key: string }
  | { action: "start-manual"; workset: string; members: string[] };

export type WorkRefusalKind = "prerequisite" | "access" | "conflict" | "stale" | "failed";

export type WorkResult =
  | {
      ok: true;
      preview?: SharePreview;
      prompts?: Partial<Record<TerminalAgent, string>>[];
      needsTake?: string[];
    }
  | { ok: false; kind: WorkRefusalKind; reason: string };

export interface WorkServiceDeps {
  writable: boolean;
  inputFor: (companionPath: string, refresh?: boolean) => Promise<Omit<WorkInput, "writable">>;
}

const NOT_WRITABLE = "start Studio with --writable to change Work";

function refusal(kind: WorkRefusalKind, reason: string): WorkResult {
  return { ok: false, kind, reason };
}

function policyActionOf(
  action: Exclude<WorkRequest["action"], "refresh" | "capture">,
): WorkActionId {
  return action === "share-preview" ? "share" : action;
}

async function capture(
  companionPath: string,
  request: Extract<WorkRequest, { action: "capture" }>,
): Promise<WorkResult> {
  const ticket = request.ticket?.trim();
  if (ticket && (await companionTicketFormat(companionPath)) !== "jira") {
    throw new WorksetError(TICKETS_OFF);
  }
  await createOutcome(
    companionPath,
    { text: request.text, repository: request.repository ?? "", ...(ticket ? { ticket } : {}) },
    await linkedRepositoryIdentities(companionPath),
  );
  return { ok: true };
}

export function createWorkServices(deps: WorkServiceDeps) {
  const failures = new Map<string, GitFailure>();

  const inputOf = async (companionPath: string): Promise<WorkInput> => ({
    ...(await deps.inputFor(companionPath)),
    writable: deps.writable,
  });

  async function act(companionPath: string, request: WorkRequest): Promise<WorkResult> {
    if (request.action === "refresh") {
      const [refreshed] = await Promise.all([
        refreshTeam(companionPath),
        deps.inputFor(companionPath, true).catch(() => undefined),
      ]);
      if ("failure" in refreshed) {
        failures.set(companionPath, refreshed.failure);
        return refusal("failed", refreshed.failure.message);
      }
      failures.delete(companionPath);
      return { ok: true };
    }
    if (!deps.writable) return refusal("access", NOT_WRITABLE);
    if (request.action === "capture") return capture(companionPath, request);

    const input = await inputOf(companionPath);
    const model = await readWorkModel(companionPath, input, failures.get(companionPath));
    const facts = model.facts.get(request.workset);
    if (!facts) return refusal("prerequisite", `no Workset ${request.workset}`);
    const entry = facts.inventory;
    const refused = workActionRefusalOf(policyActionOf(request.action), facts, model.context);
    if (refused) return refusal(refused.kind, refused.reason);
    const operator = model.context.operator;
    const members = activeMembers(facts.inventory);
    const bound =
      request.action === "claim" || request.action === "release"
        ? claimGroupOf(entry, model.backlog)
        : members;
    if ("members" in request && !sameMembers(bound, request.members)) {
      return refusal("stale", `its changes are now ${bound.join(", ")}; review it again`);
    }

    switch (request.action) {
      case "share-preview": {
        const preview = await previewShare(companionPath, entry, model.backlog, {
          include: request.include,
        });
        return "refusal" in preview
          ? refusal("prerequisite", preview.refusal)
          : { ok: true, preview: preview.preview };
      }
      case "share": {
        const outcome = await confirmShare(
          companionPath,
          { hash: request.hash, include: request.include, transactionId: `tx-${request.key}` },
          {
            inventoryEntry: async (backlog) =>
              findEntry(await readWorkInventory(companionPath), backlog, request.workset),
          },
        );
        if (outcome.status === "shared") {
          failures.delete(companionPath);
          return { ok: true };
        }
        if (outcome.status === "failed") return refusal("failed", outcome.failure.message);
        return refusal(outcome.status === "stale" ? "stale" : "conflict", outcome.reason);
      }
      case "claim":
      case "release": {
        if (!operator) return refusal("prerequisite", NO_OPERATOR);
        const outcome = await updateClaim(companionPath, {
          action: request.action,
          members: request.members,
          operator,
          transactionId: `tx-${request.key}`,
          workset: entry.id,
        });
        if (outcome.status === "accepted") {
          failures.delete(companionPath);
          return {
            ok: true,
            ...(outcome.needsTake.length > 0 ? { needsTake: outcome.needsTake } : {}),
          };
        }
        if (outcome.status === "failed") return refusal("failed", outcome.failure.message);
        if (outcome.status === "stale") return refusal("stale", outcome.reason);
        return refusal(outcome.kind, outcome.reason);
      }
      case "start-manual": {
        const offers = offersFor(facts, input);
        const needsPlan = offers.some((offer) => offer.action === "apply-change");
        const problems = needsPlan ? await planProblems(companionPath, members) : [];
        if (problems.length > 0) return refusal("conflict", problems.join("; "));
        return { ok: true, prompts: offers.map((offer) => offer.prompts) };
      }
    }
  }

  async function reserveStart(
    companionPath: string,
    subject: { kind: "workset" | "change"; name: string },
  ): Promise<string | null> {
    const model = await readWorkModel(
      companionPath,
      await inputOf(companionPath),
      failures.get(companionPath),
    );
    const facts = [...model.facts.values()].find(({ inventory }) =>
      subject.kind === "workset"
        ? inventory.id === subject.name
        : inventory.members.some(
            (member) => member.kind === "active" && member.name === subject.name,
          ),
    );
    if (!facts) return `this companion has no ${subject.kind} named ${subject.name}`;
    const { inventory } = facts;
    const declared =
      subject.kind === "change" &&
      inventory.members.some(
        (member) =>
          member.kind === "active" &&
          member.name === subject.name &&
          member.artifactType !== undefined,
      );
    if (declared) {
      const own = facts.members.find((member) => member.name === subject.name)?.stage;
      return declaredStartRefusalOf(facts, model.context, own)?.reason ?? null;
    }
    const members = activeMembers(inventory);
    if (members.length === 0) {
      if (!inventory.actionable) return inventory.diagnostics[0] ?? "it cannot be started";
      if (!inventory.members.some((member) => member.kind === "active")) return null;
      return declaredStartRefusalOf(facts, model.context)?.reason ?? null;
    }
    const refused = workActionRefusalOf("start-manual", facts, model.context);
    if (refused) return refused.reason;
    const problems = subject.kind === "change" ? await planProblems(companionPath, members) : [];
    return problems.length > 0 ? problems.join("; ") : null;
  }

  return {
    async work(companionPath: string): Promise<StudioWorkPayload> {
      return assembleWork(companionPath, await inputOf(companionPath), failures.get(companionPath));
    },
    act,
    reserveStart,
  };
}
