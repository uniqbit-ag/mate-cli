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
  promptRefusalOf,
  workActionRefusalOf,
  openspecStageOf,
} from "../../../lib/workset/projection";
import { createOutcome, WorksetError } from "../../../lib/workset/record";
import { branchProbe, linkedRepositoryIdentities } from "../../../lib/workset/repositories";
import {
  deriveWorksetStage,
  editedLeftoverProblem,
  memberProblem,
  missingProblem,
} from "../../../lib/workset/stage";
import { collectChangeFacts } from "../../../lib/workset/stages";
import {
  claimGroupOf,
  confirmShare,
  planGaps,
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
import { companionHasOpenSpec } from "../../../runtime/policy";
import { promptsFor, type PromptTarget, promptTargetsFor, WORK_ACTIONS } from "./actions";
import type { StudioSkillInventory } from "./mate-inventory";
import type { StudioChange, StudioShippedChange } from "./payload";

export interface WorkLaunchOffer {
  action: string;
  subject: string;
  label: string;
  prompts: Partial<Record<PromptTarget, string>>;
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
  operator: Operator | null;
  gitBacked: boolean;
  team: StudioWorkTeam;
  cards: StudioWorkCard[];
  linkedRepositories: string[];
  ticketFormat: string;
  diagnostics: string[];
  /** Why no runtime can get a prompt, with the remedy. */
  promptProblem?: string;
}

export interface WorkInput {
  changes: readonly StudioChange[];
  shipped: readonly StudioShippedChange[];
  /** Why `changes` or `shipped` could not be read; stages derived without them are wrong. */
  changesProblem?: string;
  skills?: StudioSkillInventory;
  allowedAgents: readonly string[];
  promptProblem?: string;
  linkedRepositories?: string[];
  ticketFormat?: string;
}

function needsPerson(card: WorkCard, { stage, stageProblem }: WorkFacts): boolean {
  if (card.bucket !== "local" || stageProblem) return false;
  if (card.done) return stage.turn === "human";
  return ["human-review", "merge-wait", "publish"].includes(card.stage);
}

function teamOf(status: TeamStatus): StudioWorkTeam {
  return {
    ...(status.shared ? { remote: status.shared.remote, branch: status.shared.branch } : {}),
    ...(status.fetchedAt ? { fetchedAt: status.fetchedAt } : {}),
    ...(status.failure ? { failure: status.failure.message } : {}),
  };
}

interface WantedOffer {
  id: string;
  subject: string;
}

function wantedOffers(facts: WorkFacts): WantedOffer[] {
  const { inventory: entry, members } = facts;
  const active = activeMembers(entry);
  if (entry.record.changes.length === 0) {
    return [
      { id: "explore-workset", subject: entry.id },
      { id: "propose-workset", subject: entry.id },
    ];
  }
  if (active.length === 0) {
    if (entry.members.some((member) => member.kind === "active")) return [];
    const id = facts.stage.stage === "clarify-intent" ? "explore-workset" : "propose-workset";
    return [{ id, subject: entry.id }];
  }
  const own = openspecStageOf(facts);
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

function offersFor(
  companionPath: string,
  wanted: readonly WantedOffer[],
  { skills, allowedAgents }: WorkInput,
): { offers: WorkLaunchOffer[]; problems: string[] } {
  if (!skills) return { offers: [], problems: [] };
  const targetsOf = (skill: string) => promptTargetsFor(skill, skills, allowedAgents);
  const offers: WorkLaunchOffer[] = [];
  const lacking = new Set<string>();
  for (const { id, subject } of wanted) {
    const action = WORK_ACTIONS.find((candidate) => candidate.id === id)!;
    const copy = targetsOf(action.skill);
    if (copy.length === 0) lacking.add(action.skill);
    else {
      offers.push({
        action: action.id,
        subject,
        label: action.label,
        prompts: promptsFor(action, copy, subject),
      });
    }
  }
  const namesLacking =
    lacking.size > 0 &&
    WORK_ACTIONS.some(({ skill }) => targetsOf(skill).length > 0) &&
    companionHasOpenSpec(companionPath);
  return {
    offers,
    problems: namesLacking
      ? [...lacking].map(
          (skill) =>
            `the agents this companion allows lack the ${skill} skill; run \`mate companion setup\` in the companion with the openspec capability selected to install it, then reload`,
        )
      : [],
  };
}

async function startableOffers(
  companionPath: string,
  facts: WorkFacts,
  input: WorkInput,
): Promise<{ offers: WorkLaunchOffer[]; problems: string[]; blocked: boolean }> {
  const wanted = await Promise.all(
    wantedOffers(facts).map(async (offer) => ({
      ...offer,
      problems:
        offer.id === "apply-change" ? ((await planGaps(companionPath, offer.subject)) ?? []) : [],
    })),
  );
  const startable = wanted.filter(({ problems }) => problems.length === 0);
  const { offers, problems } = offersFor(companionPath, startable, input);
  return {
    offers,
    blocked: wanted.length > 0 && startable.length === 0,
    problems: [...wanted.flatMap((offer) => offer.problems), ...problems],
  };
}

function namingTake(entry: InventoryWorkset, onInbox: ReadonlySet<string>): InventoryWorkset {
  const taken = new Map<string, string>();
  const members = entry.members.map((member) => {
    if (member.kind !== "missing" || member.problem || !onInbox.has(member.name)) return member;
    const problem = `${member.name} is on the inbox; take it with \`mate artifact take ${member.name}\``;
    taken.set(missingProblem(member), problem);
    return { ...member, problem };
  });
  if (taken.size === 0) return entry;
  return {
    ...entry,
    members,
    diagnostics: [
      ...entry.diagnostics.flatMap((diagnostic) => taken.get(diagnostic) ?? []),
      ...entry.diagnostics.filter((diagnostic) => !taken.has(diagnostic)),
    ],
  };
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
  const remote = remoteOnlyEntries(backlog, local, inventory.idOf);
  const shadowed = new Set(remote.filter((entry) => localIds.has(entry.id)).map((e) => e.id));
  const onInbox = new Set(backlog.changes.keys());
  const entries = [
    ...inventory.worksets.map((entry) => {
      const named = namingTake(entry, onInbox);
      if (!shadowed.has(entry.id)) return named;
      const problem = `shared work on the inbox is also named ${entry.id}; rename one of them`;
      return { ...named, diagnostics: [...named.diagnostics, problem], actionable: false };
    }),
    ...remote.filter((entry) => !shadowed.has(entry.id)),
  ];
  const awaiting = new Set(pending.map((change) => change.name));
  const published = new Set(input.shipped.map((change) => change.anchor));
  const reads = {
    branchHere: branchProbe(companionPath),
    recorded: gitBacked ? readSubmittedFolders(companionPath) : {},
  };
  const changeFacts = await collectChangeFacts(
    companionPath,
    entries
      .flatMap((entry) => entry.members)
      .filter((member) => !inventory.declared.has(member.name)),
    input.changes,
    published,
    { submitted: awaiting, recorded: reads.recorded },
  );
  for (const [name, declared] of inventory.declared) {
    if (declared.facts) changeFacts.set(name, declared.facts);
  }
  const context: WorkContext = {
    ...(operator ? { operator } : {}),
    gitBacked,
  };
  const facts = new Map<string, WorkFacts>();
  await Promise.all(
    entries.map(async (entry) => {
      const unproposed = entry.members.filter(
        (member) =>
          member.kind === "missing" && (member.problem === undefined || onInbox.has(member.name)),
      );
      const decidesStage =
        unproposed.length > 0 && !entry.members.some((member) => member.kind === "active");
      const stage = deriveWorksetStage(
        entry.record,
        decidesStage ? unproposed : entry.members,
        (name) => changeFacts.get(name),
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
        const memberStage =
          fact || unproposed.includes(member)
            ? deriveWorksetStage({ ...entry.record, changes: [member.name] }, [member], () => fact)
            : stage;
        return {
          name: member.name,
          stage: memberStage.stage,
          stageLabel: memberStage.label,
          delivered: memberStage.stage === "done",
          ...(member.kind === "missing" ? { problem: memberProblem(member) } : {}),
          ...(member.kind === "conflict" ? { problem: "listed by another Workset" } : {}),
          ...(fact?.leftover?.edited
            ? { problem: editedLeftoverProblem(fact.leftover.path, member.name) }
            : {}),
        };
      });
      const unread =
        !ownership.sharing.remoteOnly &&
        (activeMembers(entry).some((name) => {
          const fact = changeFacts.get(name);
          return !fact || (fact.submitted && !awaiting.has(name));
        }) ||
          entry.members.some(
            (member) => member.kind === "archived" && !inventory.declared.has(member.name),
          ));
      facts.set(entry.id, {
        inventory: entry,
        stage,
        members,
        ...ownership,
        ...(input.changesProblem && unread
          ? {
              stageProblem: `its stage is unknown because the companion's changes could not be read: ${input.changesProblem}`,
            }
          : {}),
      });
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
  const cards = await Promise.all(
    [...model.facts.values()].map(async (facts): Promise<StudioWorkCard> => {
      const card = projectWorkCard(facts, model.context);
      const entry = facts.inventory;
      const { offers, problems } = promptRefusalOf(facts, model.context)
        ? { offers: [], problems: [] }
        : await startableOffers(companionPath, facts, input);
      return {
        ...card,
        diagnostics: [...card.diagnostics, ...problems],
        title: entry.record.title,
        memberNames: activeMembers(entry),
        claimMemberNames: claimGroupOf(entry, model.backlog),
        offers,
        needsYou: needsPerson(card, facts),
      };
    }),
  );
  return {
    operator: model.context.operator ?? null,
    gitBacked: model.context.gitBacked,
    team: teamOf(model.backlog.status),
    cards: cards.toSorted((a, b) => a.id.localeCompare(b.id)),
    linkedRepositories: input.linkedRepositories ?? [],
    ticketFormat: input.ticketFormat ?? "none",
    diagnostics: model.diagnostics,
    ...(input.promptProblem ? { promptProblem: input.promptProblem } : {}),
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
      offers?: WorkLaunchOffer[];
      /** Why some of its changes got no prompt. */
      problems?: string[];
      needsTake?: string[];
    }
  | { ok: false; kind: WorkRefusalKind; reason: string };

export interface WorkServiceDeps {
  inputFor: (companionPath: string, refresh?: boolean) => Promise<WorkInput>;
}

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
    if (request.action === "capture") return capture(companionPath, request);

    const input = await deps.inputFor(companionPath);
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
        const { offers, problems, blocked } = await startableOffers(companionPath, facts, input);
        if (blocked) return refusal("conflict", problems.join("; "));
        return { ok: true, offers, ...(problems.length > 0 ? { problems } : {}) };
      }
    }
  }

  return {
    async work(companionPath: string): Promise<StudioWorkPayload> {
      return assembleWork(
        companionPath,
        await deps.inputFor(companionPath),
        failures.get(companionPath),
      );
    },
    act,
  };
}
