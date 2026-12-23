import { changeNameOf, knownChangeNames, locateAmong, type ChangeLayout } from "../change-layout";
import { companionBranchTemplate, type ConfiguredBranchTemplate } from "./branches";
import type { DeliveryCheckout, HasRef, ListRefs } from "./checkout";
import { declaredDependencies } from "./overlap";
import { changeLayoutsOf } from "./staging/registry";
import {
  changesOutside,
  findWorkset,
  readWorksets,
  resolveWorksetBranch,
  resolveWorksetOf,
} from "../workset/record";
import {
  branchTemplatePrefixes,
  DEFAULT_BRANCH_TEMPLATE,
  hasKind,
  matchBranchTemplate,
  NO_KINDS,
  type BranchTemplate,
} from "../../runtime/branch-template";
import {
  defaultDeliveryBranch,
  findDelivery,
  readDeliveryRecord,
  type DeliveryRecord,
} from "./record";

/** Where the resolved branch lives: a local branch, only `origin/<branch>`, or nowhere yet. */
export type BranchSource = "local" | "remote" | "new";

export type DeliverySubject = {
  companionPath: string;
  /** Null when no repository is known; recorded branches are then not consulted. */
  repository: string | null;
} & ({ change: string } | { worksetId: string });

export interface DeliveryBranchOptions {
  /**
   * Names the branch with the template and this ticket, even over an existing branch without
   * one; never renames a recorded or inherited one. Defaults to the explicit Workset record's
   * ticket, which yields to any existing branch the template names for the Workset.
   */
  ticket?: string | null;
  /**
   * With `{kind}` in the template: looks for existing branches under this kind only and names a
   * new branch with it; a recorded or inherited branch still wins. When only a branch under
   * another kind exists, none is named; one under a previous template is only named in
   * `diagnostics`. Without it, every configured kind is searched and a new branch takes the
   * kind of the Workset's existing or recorded branches, else the default kind.
   */
  kind?: string | null;
  /**
   * The kind of the Workset's branches in its other repositories: names a new branch when neither
   * `kind` nor a recorded or existing branch gives one.
   */
  siblingKind?: string | null;
}

export interface DeliveryBranchResolution {
  /** Null on a Workset identity problem or an ambiguous branch. */
  branch: string | null;
  /** Null when `branch` is null or no checkout was probed. */
  source: BranchSource | null;
  /** The `dependsOn` changes whose branch `branch` is; empty when it is not inherited. */
  inheritedFrom: string[];
  diagnostics: string[];
  /** The kind a new branch keeps from the Workset's existing branch in this repository. */
  keptKind?: string;
  /** What the companion's branch settings leave unused: an invalid template, or one overridden. */
  templateDiagnostic?: string;
}

interface Member {
  change: string;
  dir: string;
  record: DeliveryRecord | null;
}

async function members(
  companionPath: string,
  layouts: readonly ChangeLayout[],
  changes: readonly string[],
): Promise<Member[]> {
  const found = await Promise.all(
    changes.map(async (change) => {
      const location = await locateAmong(companionPath, layouts, change);
      if (!location) return null;
      return { change, dir: location.dir, record: await readDeliveryRecord(location.dir) };
    }),
  );
  return found.filter((member): member is Member => member !== null);
}

function distinct(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

async function sourceOf(branch: string, hasRef: HasRef): Promise<BranchSource> {
  if (await hasRef(`refs/heads/${branch}`)) return "local";
  if (await hasRef(`refs/remotes/origin/${branch}`)) return "remote";
  return "new";
}

const BRANCH_REF = /^refs\/(?:heads|remotes\/origin)\//;

function ticketKeyOf(
  branch: string,
  worksetId: string,
  template: BranchTemplate,
  kinds: readonly string[],
): string | null {
  return matchBranchTemplate(template, branch, worksetId, kinds)?.ticket ?? null;
}

function namesOf(
  worksetId: string,
  ticket: string | null,
  template: BranchTemplate,
  kinds: readonly string[],
): string[] {
  return (hasKind(template) ? kinds : [null]).map((kind) =>
    defaultDeliveryBranch(worksetId, ticket, template, { kind, kinds }),
  );
}

async function ticketedBranches(
  worksetId: string,
  listRefs: ListRefs,
  template: BranchTemplate,
  kinds: readonly string[],
): Promise<string[]> {
  if (!template.includes("{ticket}")) return [];
  const prefixes = branchTemplatePrefixes(template, kinds);
  if (prefixes.length === 0) return [];
  const refs = await listRefs(
    prefixes.flatMap((prefix) => [`refs/heads/${prefix}`, `refs/remotes/origin/${prefix}`]),
  );
  return distinct(
    refs.map((ref) => {
      if (!BRANCH_REF.test(ref)) return undefined;
      const branch = ref.replace(BRANCH_REF, "");
      return ticketKeyOf(branch, worksetId, template, kinds) ? branch : undefined;
    }),
  ).toSorted();
}

async function otherIdentities(
  companionPath: string,
  layouts: readonly ChangeLayout[],
  worksetId: string,
  changes: readonly string[],
): Promise<string[]> {
  const own = new Set([worksetId, ...changes.map(changeNameOf)]);
  const [{ worksets }, ...names] = await Promise.all([
    readWorksets(companionPath),
    ...layouts.map((layout) => knownChangeNames(companionPath, layout)),
  ]);
  return distinct([
    ...worksets.flatMap((record) => [record.id, ...record.changes.map(changeNameOf)]),
    ...names.flat(),
  ]).filter((id) => !own.has(id));
}

function withoutBranches(
  checkout: DeliveryCheckout,
  foreign: ReadonlySet<string>,
): DeliveryCheckout {
  return {
    ...checkout,
    listRefs: async (prefixes) =>
      (await checkout.listRefs(prefixes)).filter(
        (ref) => !foreign.has(ref.replace(BRANCH_REF, "")),
      ),
  };
}

const DROPPED = "closed-unmerged";
const SETTLED: ReadonlySet<string> = new Set(["merged", DROPPED]);

interface OthersBranches {
  /** Branch to the change that still delivers it. */
  delivering: Map<string, string>;
  /** Branch to the change that was dropped with it. */
  dropped: Map<string, string>;
}

async function branchesOfOthers(
  companionPath: string,
  layouts: readonly ChangeLayout[],
  worksetId: string,
  own: readonly string[],
  repository: string,
): Promise<OthersBranches> {
  const others = await changesOutside(companionPath, worksetId, own);
  const delivering = new Map<string, string>();
  const dropped = new Map<string, string>();
  for (const change of others) {
    const location = await locateAmong(companionPath, layouts, change);
    const record = location ? await readDeliveryRecord(location.dir).catch(() => null) : null;
    const delivery = record ? findDelivery(record, repository) : undefined;
    if (!delivery?.branch || delivery.direct) continue;
    const state = delivery.merge?.state ?? "";
    if (state === DROPPED) dropped.set(delivery.branch, change);
    else if (!SETTLED.has(state)) delivering.set(delivery.branch, change);
  }
  return { delivering, dropped };
}

function hidingBranches(
  checkout: DeliveryCheckout,
  hidden: ReadonlyMap<string, string>,
): DeliveryCheckout {
  const shown = (ref: string) => !hidden.has(ref.replace(BRANCH_REF, ""));
  return {
    ...checkout,
    hasRef: async (ref) => shown(ref) && (await checkout.hasRef(ref)),
    listRefs: async (prefixes) => (await checkout.listRefs(prefixes)).filter(shown),
  };
}

/** A lower-case key may be words of another Workset's id: `oauth-2` in `bugfix/oauth-2-login`. */
function isCertainKey(key: string | null, ticket: string | null): boolean {
  return key === null || key !== key.toLowerCase() || key.toUpperCase() === ticket?.toUpperCase();
}

async function candidateNames(
  worksetId: string,
  template: BranchTemplate,
  kinds: readonly string[],
  listRefs: ListRefs,
): Promise<string[]> {
  return distinct([
    ...namesOf(worksetId, null, template, kinds),
    ...(await ticketedBranches(worksetId, listRefs, template, kinds)),
  ]);
}

interface Found {
  branch: string;
  source: BranchSource;
}

async function existingAmong(names: readonly string[], hasRef: HasRef): Promise<Found[]> {
  const found: Found[] = [];
  for (const branch of names) {
    const source = await sourceOf(branch, hasRef);
    if (source !== "new") found.push({ branch, source });
  }
  return found;
}

function severalKindsMessage(worksetId: string, branches: readonly string[]): string {
  return `Workset ${worksetId} has branches under several kinds (${branches.join(", ")}); select a branch explicitly.`;
}

type Existing = Found | "ambiguous" | null;

async function existingOf(
  names: readonly string[],
  worksetId: string,
  hasRef: HasRef,
  diagnostics: string[],
): Promise<Existing> {
  const found = await existingAmong(names, hasRef);
  if (found.length > 1) {
    const listed = found.map((entry) => entry.branch).join(", ");
    diagnostics.push(
      `Workset ${worksetId} has several branches (${listed}); select a branch explicitly.`,
    );
    return "ambiguous";
  }
  return found[0] ?? null;
}

async function existingBranch(
  worksetId: string,
  template: BranchTemplate,
  kinds: readonly string[],
  { hasRef, listRefs }: DeliveryCheckout,
  diagnostics: string[],
  { ticket, knownMissing = [] }: { ticket: string | null; knownMissing?: readonly string[] },
): Promise<Existing> {
  const plains = namesOf(worksetId, null, template, kinds).filter(
    (name) => !knownMissing.includes(name),
  );
  const plain = await existingOf(plains, worksetId, hasRef, diagnostics);
  if (plain === "ambiguous") return plain;
  const kinded = hasKind(template) && kinds.length > 1;
  if (plain && !kinded) return plain;
  // The ticket lives only in the branch name, so a branch created with one is found by name.
  const matching = await ticketedBranches(worksetId, listRefs, template, kinds);
  const certain = matching.filter((branch) =>
    isCertainKey(ticketKeyOf(branch, worksetId, template, kinds), ticket),
  );
  if (plain) {
    const kindOf = (branch: string) =>
      matchBranchTemplate(template, branch, worksetId, kinds)?.kind ?? null;
    const plainKind = kindOf(plain.branch);
    const rivals = certain.filter((branch) => kindOf(branch) !== plainKind);
    if (rivals.length === 0) return plain;
    diagnostics.push(severalKindsMessage(worksetId, [plain.branch, ...rivals]));
    return "ambiguous";
  }
  const ticketed = certain.length > 0 ? certain : matching;
  if (ticketed.length > 1) {
    diagnostics.push(
      `Workset ${worksetId} has several ticket branches (${ticketed.join(", ")}); select a branch explicitly.`,
    );
    return "ambiguous";
  }
  if (ticketed.length === 0) return null;
  return { branch: ticketed[0]!, source: await sourceOf(ticketed[0]!, hasRef) };
}

interface Inherited {
  branch: string;
  from: string[];
  unchecked: string[];
}

async function inheritedBranches(
  companionPath: string,
  layouts: readonly ChangeLayout[],
  found: Member[],
  repository: string,
  checkout: DeliveryCheckout | null,
  diagnostics: string[],
): Promise<Inherited[]> {
  const own = new Set(found.map((member) => member.change));
  const declared = await Promise.all(found.map((member) => declaredDependencies(member.dir)));
  const names = [...new Set(declared.flat().filter((name) => !own.has(name)))].toSorted();
  const open = await Promise.all(
    names.map(async (name) => {
      const location = await locateAmong(companionPath, layouts, name);
      const record = location ? await readDeliveryRecord(location.dir) : null;
      const delivery = record ? findDelivery(record, repository) : undefined;
      if (!delivery?.branch || delivery.direct || SETTLED.has(delivery.merge?.state ?? "")) {
        return null;
      }
      const { branch } = delivery;
      if (checkout && (await sourceOf(branch, checkout.hasRef)) === "new") return null;
      if (delivery.merge !== undefined) return { name, branch, unchecked: false };
      const probed = checkout ? await checkout.mergeProbe(branch, delivery.head) : null;
      if (probed === null) return { name, branch, unchecked: true };
      if (probed === "open") return { name, branch, unchecked: false };
      diagnostics.push(
        probed === "merged"
          ? `${branch} of ${name} is merged into the default branch; it is not inherited.`
          : `${branch} of ${name} looks squash-merged into the default branch; it is not inherited. If it is still open, run \`mate artifact link ${name} --confirm-open\`.`,
      );
      return null;
    }),
  );
  const branches = new Map<string, Inherited>();
  for (const entry of open) {
    if (!entry) continue;
    const inherited = branches.get(entry.branch) ?? {
      branch: entry.branch,
      from: [],
      unchecked: [],
    };
    inherited.from.push(entry.name);
    if (entry.unchecked) inherited.unchecked.push(entry.name);
    branches.set(entry.branch, inherited);
  }
  return [...branches.values()];
}

async function kindedBranches(
  worksetId: string,
  template: BranchTemplate,
  kinds: readonly string[],
  ticket: string | null,
  { hasRef, listRefs }: DeliveryCheckout,
): Promise<Array<{ branch: string; kind: string }>> {
  const names = await candidateNames(worksetId, template, kinds, listRefs);
  return (await existingAmong(names, hasRef)).flatMap(({ branch }) => {
    const match = matchBranchTemplate(template, branch, worksetId, kinds);
    return match?.kind && isCertainKey(match.ticket, ticket) ? [{ branch, kind: match.kind }] : [];
  });
}

async function passedOver(
  worksetId: string,
  template: BranchTemplate,
  kinds: readonly string[],
  kind: string,
  previousTemplates: readonly BranchTemplate[],
  { hasRef, listRefs }: DeliveryCheckout,
): Promise<string[]> {
  const others = kinds.filter((name) => name !== kind);
  const candidates = await candidateNames(worksetId, template, others, listRefs);
  for (const previous of previousTemplates) {
    candidates.push(...(await candidateNames(worksetId, previous, [], listRefs)));
  }
  return (await existingAmong(distinct(candidates), hasRef)).map(({ branch }) => branch);
}

async function mergedDiagnostic(
  checkout: DeliveryCheckout,
  branch: string,
): Promise<string | null> {
  const probed = await checkout.mergeProbe(branch, undefined);
  if (probed === null || probed === "open") return null;
  const base = `origin/${await checkout.defaultBranch()}`;
  const state = probed === "merged" ? "is already merged" : "looks squash-merged";
  return `${branch} ${state} into ${base}; rebase it onto ${base} before continuing on it, or record a new branch with --branch.`;
}

async function branchOf(
  repositoryCheckout: DeliveryCheckout | null,
  subject: DeliverySubject,
  options: DeliveryBranchOptions,
  { template, kinds, replaced }: ConfiguredBranchTemplate,
  worksetId: string,
): Promise<DeliveryBranchResolution> {
  const { companionPath, repository } = subject;
  const workset = await findWorkset(companionPath, worksetId);
  const known = workset?.changes ?? [worksetId];
  const askedAlone =
    "change" in subject &&
    !known.some((name) => changeNameOf(name) === changeNameOf(subject.change));
  const consulted = askedAlone ? [...known, subject.change] : known;
  const layouts = changeLayoutsOf(companionPath);
  const ticket = options.ticket ?? workset?.ticket ?? null;
  const diagnostics: string[] = [];
  const kind = hasKind(template) ? (options.kind ?? null) : null;
  if (options.kind && !kind) {
    diagnostics.push(
      `Kind ${options.kind} is not in the branch name: the branch template ${template} has no {kind}.`,
    );
  }
  if (kind && !kinds.includes(kind)) {
    diagnostics.push(`Unknown kind ${kind}; the branch template's kinds are ${kinds.join(", ")}.`);
    return { branch: null, source: null, inheritedFrom: [], diagnostics };
  }
  const searched = kind ? [kind] : kinds;
  const previousTemplates = distinct([replaced, DEFAULT_BRANCH_TEMPLATE]).filter(
    (name) => name !== template,
  );
  const previousNames = (withTicket: string | null) =>
    previousTemplates.map((name) => defaultDeliveryBranch(worksetId, withTicket, name, NO_KINDS));
  const ticketedPrevious = previousTemplates
    .filter((name) => name.includes("{ticket}") || !template.includes("{ticket}"))
    .map((previous) => ({
      previous,
      branch: defaultDeliveryBranch(worksetId, ticket, previous, NO_KINDS),
    }));
  const checkout =
    repositoryCheckout &&
    withoutBranches(
      repositoryCheckout,
      new Set(
        (await otherIdentities(companionPath, layouts, worksetId, consulted)).flatMap((id) => [
          ...namesOf(id, null, template, kinds),
          ...previousTemplates.flatMap((name) => namesOf(id, null, name, [])),
        ]),
      ),
    );
  const found = await members(companionPath, layouts, consulted);
  const records = found.flatMap((member) => (member.record ? [member.record] : []));
  const changes = found.map((member) => member.change).join(" ") || "<change>";
  const linkCommand = (branch: string) =>
    `mate artifact link ${changes}${repository ? ` --repository ${repository}` : ""} --branch ${branch}`;
  const recordedKinds = distinct(
    records.flatMap((record) =>
      record.deliveries.map((delivery) =>
        delivery.branch
          ? (matchBranchTemplate(template, delivery.branch, worksetId, kinds)?.kind ?? undefined)
          : undefined,
      ),
    ),
  );
  const unrecordedKind = recordedKinds.length === 0 ? options.siblingKind : null;
  let named = defaultDeliveryBranch(worksetId, ticket, template, {
    kind: kind ?? (recordedKinds.length === 1 ? recordedKinds[0] : unrecordedKind),
    kinds,
  });
  if (options.ticket && !template.includes("{ticket}")) {
    diagnostics.push(
      `Ticket ${options.ticket} is not in the branch name: the branch template ${template} has no {ticket}.`,
    );
  }
  const unresolved = (): DeliveryBranchResolution => ({
    branch: null,
    source: null,
    inheritedFrom: [],
    diagnostics,
  });
  const resolved = async (
    branch: string,
    { source, inheritedFrom = [] }: { source?: BranchSource; inheritedFrom?: string[] } = {},
  ): Promise<DeliveryBranchResolution> => {
    if (
      ticket &&
      !ticketedPrevious.some((entry) => entry.branch === branch) &&
      !namesOf(worksetId, ticket, template, kinds).includes(branch)
    ) {
      diagnostics.push(
        `Ticket ${ticket} does not name the branch: ${branch} already delivers Workset ${worksetId}.`,
      );
    }
    if (kind && !matchBranchTemplate(template, branch, worksetId, [kind])) {
      diagnostics.push(
        `Kind ${kind} does not name the branch: ${branch} already delivers Workset ${worksetId}.`,
      );
    }
    const at = source ?? (checkout ? await sourceOf(branch, checkout.hasRef) : null);
    if (checkout && at !== null && at !== "new" && inheritedFrom.length === 0) {
      const merged = await mergedDiagnostic(checkout, branch);
      if (merged) diagnostics.push(merged);
    }
    return { branch, source: at, inheritedFrom, diagnostics };
  };

  if (repository) {
    const recorded = distinct(
      records.map((record) => {
        const delivery = findDelivery(record, repository);
        return delivery?.direct ? undefined : delivery?.branch;
      }),
    );
    if (recorded.length > 1) {
      diagnostics.push(
        `Workset ${worksetId}'s changes record different branches for ${repository} (${recorded.join(", ")}); select a branch explicitly.`,
      );
      return unresolved();
    }
    if (recorded.length === 1) {
      const branch = recorded[0]!;
      const match = matchBranchTemplate(template, branch, worksetId, kinds);
      const key =
        match?.ticket ??
        previousTemplates.map((name) => ticketKeyOf(branch, worksetId, name, [])).find(Boolean);
      if (
        options.ticket &&
        template.includes("{ticket}") &&
        key &&
        key.toUpperCase() !== options.ticket.toUpperCase()
      ) {
        const renamed = defaultDeliveryBranch(worksetId, options.ticket, template, {
          kind: kind ?? match?.kind ?? null,
          kinds,
        });
        diagnostics.push(
          `To change the ticket of ${branch} before it is pushed, run \`git branch -m ${branch} ${renamed}\`, then \`${linkCommand(renamed)}\`.`,
        );
      }
      return resolved(branch);
    }

    const inherited = await inheritedBranches(
      companionPath,
      layouts,
      found,
      repository,
      checkout,
      diagnostics,
    );
    if (inherited.length > 1) {
      const names = inherited.map((entry) => entry.branch).join(", ");
      diagnostics.push(
        `Workset ${worksetId}'s dependencies record different branches for ${repository} (${names}); none is inherited.`,
      );
    }
    if (inherited.length === 1) {
      const { branch, from, unchecked } = inherited[0]!;
      if (unchecked.length > 0) {
        diagnostics.push(
          `${branch} is inherited from ${unchecked.join(", ")}, whose merge state was never checked; if it is merged, run \`mate artifact link ${unchecked[0]} --refresh\`.`,
        );
      }
      return resolved(branch, { inheritedFrom: from });
    }
  }

  const plains = namesOf(worksetId, null, template, searched);
  const followsOlder = (branch: string, source: BranchSource, previous: BranchTemplate) => {
    const origin =
      previous === DEFAULT_BRANCH_TEMPLATE
        ? "the default template"
        : "the openspec capability's branchTemplate";
    diagnostics.push(
      `${branch} follows ${origin} ${previous}, not the branch template ${template}; it is used because it already exists.`,
    );
    return resolvedExisting({ branch, source });
  };
  if (!checkout) return resolved(named);
  const { delivering, dropped } = repository
    ? await branchesOfOthers(companionPath, layouts, worksetId, consulted, repository)
    : { delivering: new Map<string, string>(), dropped: new Map<string, string>() };
  const resolvedExisting = ({ branch, source }: Found): Promise<DeliveryBranchResolution> => {
    const change = dropped.get(branch);
    if (change) {
      diagnostics.push(
        `${branch} delivered change ${change}, which was dropped; check that its commits belong in Workset ${worksetId}.`,
      );
    }
    return resolved(branch, { source });
  };
  const lookup = hidingBranches(checkout, delivering);
  const { hasRef } = lookup;
  const passed = new Map<string, string>();
  const notUsed = (branch: string, reason: string) => {
    if (!passed.has(branch)) passed.set(branch, reason);
  };
  const reportNotUsed = () => {
    for (const [branch, reason] of passed) {
      diagnostics.push(
        `Existing ${branch} is not used: ${reason} names ${named}; to keep it, run \`${linkCommand(branch)}\`.`,
      );
    }
  };
  const rivalRemedy = async (
    rivals: ReadonlyArray<{ branch: string; ticket: string | null }>,
    chosen: string,
    { hasRef: has }: DeliveryCheckout,
  ): Promise<string> => {
    const viaBranch = `record the branch to deliver with \`${linkCommand("<branch>")}\`.`;
    if (rivals.length !== 1) return viaBranch;
    const rival = rivals[0]!;
    const localOnly =
      (await has(`refs/heads/${rival.branch}`)) &&
      !(await has(`refs/remotes/origin/${rival.branch}`));
    if (!localOnly) return viaBranch;
    const renamed = defaultDeliveryBranch(worksetId, options.ticket ?? rival.ticket, template, {
      kind: chosen,
      kinds,
    });
    return `to change its kind before it is pushed, run \`git branch -m ${rival.branch} ${renamed}\`, else ${viaBranch}`;
  };
  const noteUncertain = (
    branch: string,
    shape: BranchTemplate,
    shapeKinds: readonly string[],
  ): void => {
    const key = ticketKeyOf(branch, worksetId, shape, shapeKinds);
    if (isCertainKey(key, ticket)) return;
    diagnostics.push(
      `${branch} is used with ${key} read as its ticket, but it may be the branch of another Workset ${key}-${worksetId}; if so, do not work on it and select a branch explicitly.`,
    );
  };
  const newUnlessRivalled = async (): Promise<DeliveryBranchResolution> => {
    if (kind) {
      const others = kinds.filter((name) => name !== kind);
      const rivals: Array<{ branch: string; ticket: string | null }> = [];
      for (const branch of await passedOver(
        worksetId,
        template,
        kinds,
        kind,
        previousTemplates,
        lookup,
      )) {
        const match = matchBranchTemplate(template, branch, worksetId, others);
        if (match && isCertainKey(match.ticket, ticket))
          rivals.push({ branch, ticket: match.ticket });
        else notUsed(branch, `kind ${kind}`);
      }
      if (rivals.length > 0) {
        const listed = rivals.map((rival) => rival.branch).join(", ");
        diagnostics.push(
          `Workset ${worksetId} already has ${listed} under another kind; ${await rivalRemedy(rivals, kind, lookup)}`,
        );
        return unresolved();
      }
    }
    const deliveredChange = delivering.get(named);
    if (deliveredChange && (await sourceOf(named, checkout.hasRef)) !== "new") {
      const listing = workset
        ? `add ${deliveredChange} to the Workset's changes if it belongs there, else `
        : "";
      diagnostics.push(
        `${named} already delivers change ${deliveredChange}, which is not part of Workset ${worksetId}; ${listing}select a branch explicitly.`,
      );
      return unresolved();
    }
    reportNotUsed();
    return resolved(named, { source: "new" });
  };
  const kindedWithoutGivenKind = async () =>
    !kind && hasKind(template)
      ? await kindedBranches(worksetId, template, kinds, ticket, lookup)
      : [];
  const severalKinds = (kinded: ReadonlyArray<{ branch: string; kind: string }>) => {
    if (new Set(kinded.map((entry) => entry.kind)).size < 2) return false;
    const branches = kinded.map((entry) => entry.branch);
    diagnostics.push(severalKindsMessage(worksetId, branches));
    return true;
  };
  if (ticket) {
    const ticketed = namesOf(worksetId, ticket, template, searched);
    const existing = await existingOf(ticketed, worksetId, hasRef, diagnostics);
    if (existing === "ambiguous") return unresolved();
    if (existing) {
      if (severalKinds(await kindedWithoutGivenKind())) return unresolved();
      return resolvedExisting(existing);
    }
    if (!kind) {
      for (const { previous, branch } of ticketedPrevious) {
        if (ticketed.includes(branch)) continue;
        const source = await sourceOf(branch, hasRef);
        if (source !== "new") return followsOlder(branch, source, previous);
      }
    }
    if (options.ticket) {
      const kinded = await kindedWithoutGivenKind();
      if (severalKinds(kinded)) return unresolved();
      const kept = kinded[0]?.kind;
      if (kept) named = defaultDeliveryBranch(worksetId, ticket, template, { kind: kept, kinds });
      const otherTickets = await Promise.all([
        ticketedBranches(worksetId, lookup.listRefs, template, searched),
        ...(kind ? [] : previousTemplates).map((previous) =>
          ticketedBranches(worksetId, lookup.listRefs, previous, []),
        ),
      ]);
      const stale = distinct([...plains, ...previousNames(null), ...otherTickets.flat()]).filter(
        (branch) => branch !== named,
      );
      for (const branch of stale) {
        if ((await sourceOf(branch, hasRef)) !== "new") notUsed(branch, `ticket ${ticket}`);
      }
      const created = await newUnlessRivalled();
      return kept && created.source === "new" ? { ...created, keptKind: kept } : created;
    }
  }
  const existing = await existingBranch(worksetId, template, searched, lookup, diagnostics, {
    ticket,
  });
  if (existing === "ambiguous") return unresolved();
  if (existing) {
    noteUncertain(existing.branch, template, searched);
    return resolvedExisting(existing);
  }
  for (const previous of kind ? [] : previousTemplates) {
    const fallback = await existingBranch(worksetId, previous, [], lookup, diagnostics, {
      ticket,
      knownMissing: plains,
    });
    if (fallback === "ambiguous") return unresolved();
    if (fallback) {
      noteUncertain(fallback.branch, previous, []);
      return followsOlder(fallback.branch, fallback.source, previous);
    }
  }
  return newUnlessRivalled();
}

/**
 * The Delivery Branch link, worktree, and factory spawning share, for a change or a Workset in
 * `repository`: the Workset identity check, then the branch its changes record when they agree,
 * a branch inherited from a `dependsOn` change, then with a ticket the template's name with it
 * (a record's ticket yields to any existing Workset branch); without one an existing branch the
 * template names without a ticket, else the single one with any ticket, else the same under the
 * openspec capability's replaced template, then the default one, else the name without a ticket. The default template
 * gives `workset/<id>` and `workset/<TICKET>-<id>`. With `{kind}`, each lookup of an existing
 * branch searches the given kind, else every configured kind, matches under several kinds (plain
 * or with a ticket) leaving none, and
 * a computed name takes the given kind, else the single kind of the Workset's existing or
 * recorded branches, else `siblingKind`, else the default kind; a given kind skips the previous templates, naming
 * their branches in `diagnostics`, and names no new branch while one under another kind exists. A
 * branch that is another known Workset's or change's plain name is not this Workset's, and one with
 * a lower-case key, unless it is the ticket, counts only where no other branch does, with a
 * diagnostic. A branch another Workset's active change records is not used unless its delivery is
 * merged or dropped, and none is named when the computed name is such a branch. Direct
 * deliveries are not a Workset's branch. The template is the companion's; an invalid one
 * counts as the default. `templateDiagnostic` names an invalid or overridden setting. Existence and merges are read
 * in `checkout`, local branch first, so callers fetch before resolving; an existing branch that
 * is not inherited but already merged is kept, with a diagnostic. A null checkout gives
 * the computed name with `source` null. A damaged record throws, as when it is read on its own.
 */
export async function resolveDeliveryBranch(
  checkout: DeliveryCheckout | null,
  subject: DeliverySubject,
  options: DeliveryBranchOptions = {},
): Promise<DeliveryBranchResolution & { worksetId: string | null }> {
  const repository = subject.repository ?? undefined;
  const setting = await companionBranchTemplate(subject.companionPath);
  const templateField = setting.diagnostic ? { templateDiagnostic: setting.diagnostic } : {};
  const identity =
    "change" in subject
      ? await resolveWorksetOf(subject.companionPath, subject.change, repository)
      : await resolveWorksetBranch(subject.companionPath, subject.worksetId, repository);
  if (identity.id === null) {
    return {
      worksetId: null,
      branch: null,
      source: null,
      inheritedFrom: [],
      diagnostics: identity.diagnostics,
      ...templateField,
    };
  }
  const resolution = await branchOf(checkout, subject, options, setting, identity.id);
  return {
    ...resolution,
    worksetId: identity.id,
    diagnostics: [...identity.diagnostics, ...resolution.diagnostics],
    ...templateField,
  };
}

/**
 * Start point of a new branch: `origin/HEAD`, else `origin/main` or `origin/master`, else
 * `HEAD`. A clone whose remote HEAD was never set has no `origin/HEAD`.
 */
export async function newBranchBase(hasRef: HasRef): Promise<string> {
  for (const name of ["HEAD", "main", "master"]) {
    if (await hasRef(`refs/remotes/origin/${name}`)) return `origin/${name}`;
  }
  return "HEAD";
}

/** `git worktree add` arguments that put `target` on the resolved branch; `base` starts a new one. */
export function worktreeAddArgs(
  { branch, source }: { branch: string; source: BranchSource },
  target: string,
  base = "origin/HEAD",
): string[] {
  if (source === "local") return ["worktree", "add", "--end-of-options", target, branch];
  if (source === "remote") {
    return [
      "worktree",
      "add",
      "--track",
      "-b",
      branch,
      "--end-of-options",
      target,
      `origin/${branch}`,
    ];
  }
  return ["worktree", "add", "--no-track", "-b", branch, "--end-of-options", target, base];
}
