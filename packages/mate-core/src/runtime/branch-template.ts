import { isBranchName } from "./pending-records";

export { isBranchName };

/**
 * A Delivery Branch template: a fixed prefix ending in `/`, `{workset}`, an optional `{ticket}`,
 * and an optional `{kind}` the prefix may start with.
 */
export type BranchTemplate = string;

export const DEFAULT_BRANCH_TEMPLATE: BranchTemplate = "workset/{ticket}-{workset}";

const PLACEHOLDER = /\{([^{}]*)\}/g;
const SEPARATORS = new Set(["-", "_", "/"]);
const jiraProject = (letters: string): string => `[${letters}][${letters}0-9_]*[${letters}0-9]`;
export const JIRA_PROJECT_UPPER = jiraProject("A-Z");
export const TICKET_KEY = `${jiraProject("A-Za-z")}-\\d+`;
const AFTER_WORD_SEPARATOR = "(?:(?<![A-Za-z0-9_])|(?<=[a-z0-9]_))";
const UPPER_CASE_KEY_IN_BRANCH = `${AFTER_WORD_SEPARATOR}${JIRA_PROJECT_UPPER}-\\d+(?!\\d)`;
const KEY_WITHOUT_UNDERSCORE_IN_BRANCH = "(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]+-\\d+(?!\\d)";
const JIRA_KEYS = new RegExp(
  `${UPPER_CASE_KEY_IN_BRANCH}|${KEY_WITHOUT_UNDERSCORE_IN_BRANCH}`,
  "g",
);

/** The Jira keys a branch name holds, as written. */
export function keysInBranch(branch: string): string[] {
  return branch.match(JIRA_KEYS) ?? [];
}

const KIND_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/** Kind names are lower case, so `--kind Bugfix` means `bugfix`. */
export function normalizeKind(kind: string): string {
  return kind.toLowerCase();
}

export interface BranchTemplateSetting {
  template: BranchTemplate;
  /** Configured kinds, default first, when `template` has `{kind}`; else empty. */
  kinds: string[];
  /** Set for an invalid or ignored setting; an invalid one counts as the default. */
  diagnostic: string | null;
}

export function hasKind(template: BranchTemplate): boolean {
  return template.includes("{kind}");
}

function withKind(template: BranchTemplate, kind: string | null): string {
  return kind === null ? template : template.replace("{kind}", kind);
}

function perKind(template: BranchTemplate, kinds: readonly string[]): string[] {
  return hasKind(template) ? kinds.map((kind) => withKind(template, kind)) : [template];
}

function brokenKinds(value: unknown): string | null {
  if (value === undefined)
    return "{kind} needs a kinds list; set branch.template and branch.kinds together in the workflow";
  if (!Array.isArray(value) || value.length === 0) {
    return `kinds ${JSON.stringify(value)} is not a non-empty list`;
  }
  const bad = value.find((kind) => typeof kind !== "string" || !KIND_NAME.test(kind));
  if (bad !== undefined) {
    return `kind ${JSON.stringify(bad)} is not a lower-case name of letters, digits, - or _`;
  }
  const keyed = value.find((kind) => keysInBranch(kind).length > 0);
  if (keyed !== undefined) {
    return `kind ${JSON.stringify(keyed)} holds ${JSON.stringify(keysInBranch(keyed)[0])}, which reads as a Jira key in a branch name`;
  }
  if (new Set(value).size !== value.length) return "kinds repeats a name";
  return null;
}

function brokenRule(template: string, kinds: readonly string[]): string | null {
  const names = [...template.matchAll(PLACEHOLDER)].map((match) => match[1]!);
  const unknown = names.find((name) => !["workset", "ticket", "kind"].includes(name));
  if (unknown !== undefined) {
    return `unknown placeholder {${unknown}}; only {workset}, {ticket} and {kind} exist`;
  }
  if (names.filter((name) => name === "workset").length !== 1) {
    return "{workset} must appear exactly once";
  }
  if (names.filter((name) => name === "ticket").length > 1) {
    return "{ticket} may appear at most once";
  }
  if (names.filter((name) => name === "kind").length > 1) return "{kind} may appear at most once";
  if (/[{}]/.test(template.replace(PLACEHOLDER, ""))) return "a brace is not part of a placeholder";
  if (hasKind(template)) {
    const at = template.indexOf("{kind}");
    const after = template.slice(at + "{kind}".length);
    const fixed = after.slice(0, after.indexOf("{"));
    if (template.indexOf("{") !== at || !fixed.includes("/")) {
      return "{kind} must sit in the prefix, before a / and every other placeholder";
    }
  }
  for (const shaped of perKind(template, kinds)) {
    if (!branchTemplatePrefix(shaped).endsWith("/")) {
      return "a fixed prefix ending in / must precede the first placeholder";
    }
    const samples = [
      applyBranchTemplate(shaped, "acme-fix", null, NO_KINDS),
      applyBranchTemplate(shaped, "acme-fix", "ABC-123", NO_KINDS),
    ];
    if (!samples.every(isBranchName)) return "it does not yield a valid Git branch name";
  }
  return null;
}

export interface BranchSettingProblem {
  key: "template" | "kinds";
  rule: string;
}

/**
 * Why a template with its `kinds` is unusable, or null for a valid pair. `{kind}` needs a valid
 * `kinds` list, and `kinds` needs `{kind}`. Fixed text that reads as a Jira key is refused.
 */
export function branchSettingProblem(
  value: unknown,
  kindsValue: unknown,
): BranchSettingProblem | null {
  return shapeProblem(value, kindsValue) ?? fixedKeyProblem(value as string, kindsValue);
}

function fixedKeyProblem(template: string, kindsValue: unknown): BranchSettingProblem | null {
  for (const shaped of perKind(template, (kindsValue as string[] | undefined) ?? [])) {
    const [key] = keysInBranch(applyBranchTemplate(shaped, "acme-fix", null, NO_KINDS));
    if (key !== undefined) {
      return {
        key: "template",
        rule: `its fixed text puts ${JSON.stringify(key)}, which reads as a Jira key, into every branch name`,
      };
    }
  }
  return null;
}

function shapeProblem(value: unknown, kindsValue: unknown): BranchSettingProblem | null {
  if (typeof value !== "string") return { key: "template", rule: "it is not a string" };
  if (!hasKind(value)) {
    if (kindsValue !== undefined)
      return { key: "kinds", rule: "kinds needs {kind} in the template" };
    const rule = brokenRule(value, []);
    return rule ? { key: "template", rule } : null;
  }
  const kindsRule = brokenKinds(kindsValue);
  if (kindsRule) return { key: "kinds", rule: kindsRule };
  const rule = brokenRule(value, kindsValue as string[]);
  return rule ? { key: "template", rule } : null;
}

/**
 * The openspec capability's legacy `branchTemplate`, which has no `kinds`: absent means the
 * default, invalid (`{kind}` included) the default with a diagnostic. Fixed text that reads as a
 * Jira key stays accepted, so a companion that already uses it keeps its branches.
 */
export function parseBranchTemplate(value: unknown): BranchTemplateSetting {
  if (value === undefined)
    return { template: DEFAULT_BRANCH_TEMPLATE, kinds: [], diagnostic: null };
  const problem = shapeProblem(value, undefined);
  if (problem === null) return { template: value as string, kinds: [], diagnostic: null };
  return {
    template: DEFAULT_BRANCH_TEMPLATE,
    kinds: [],
    diagnostic: `Invalid branchTemplate ${JSON.stringify(value)} on the openspec capability: ${problem.rule}; ${DEFAULT_BRANCH_TEMPLATE} applies.`,
  };
}

/** Which kind names a branch: the given one, else the default (first) of `kinds`. */
export interface KindChoice {
  kind?: string | null;
  kinds: readonly string[];
}

export const NO_KINDS: KindChoice = { kinds: [] };

/**
 * The branch a template names for a Workset. Without a ticket, `{ticket}` and one adjacent
 * separator go, the following one first: `workset/{ticket}-{workset}` → `workset/<id>`.
 * `{kind}` is never dropped: it takes the given kind, else the default kind.
 */
export function applyBranchTemplate(
  template: BranchTemplate,
  worksetId: string,
  ticket: string | null | undefined,
  { kind, kinds }: KindChoice,
): string {
  let kinded = template;
  if (hasKind(template)) {
    const chosen = kind ?? kinds[0];
    if (!chosen) throw new Error(`the branch template ${template} needs a kind`);
    kinded = withKind(template, chosen);
  }
  const shaped = ticket ? kinded.replace("{ticket}", ticket) : withoutTicket(kinded);
  return shaped.replace("{workset}", worksetId);
}

function withoutTicket(template: BranchTemplate): string {
  const at = template.indexOf("{ticket}");
  if (at < 0) return template;
  const end = at + "{ticket}".length;
  if (SEPARATORS.has(template[end] ?? "")) return template.slice(0, at) + template.slice(end + 1);
  const separatorBefore =
    at > branchTemplatePrefix(template).length && SEPARATORS.has(template[at - 1]!);
  return template.slice(0, separatorBefore ? at - 1 : at) + template.slice(end);
}

function branchTemplatePrefix(template: BranchTemplate): string {
  const at = template.indexOf("{");
  return at < 0 ? template : template.slice(0, at);
}

/**
 * The fixed text before the first placeholder other than `{kind}`, once per kind, e.g.
 * `feature/` and `bugfix/` for `{kind}/{workset}`; scopes ref listing.
 */
export function branchTemplatePrefixes(
  template: BranchTemplate,
  kinds: readonly string[],
): string[] {
  return [...new Set(perKind(template, kinds).map(branchTemplatePrefix))];
}

/** `branch` without the template's fixed text around its placeholders, `{kind}` included. */
export function withoutFixedText(
  template: BranchTemplate,
  branch: string,
  kinds: readonly string[],
): string {
  for (const shaped of perKind(template, kinds)) {
    const prefix = branchTemplatePrefix(shaped);
    const suffix = shaped.slice(shaped.lastIndexOf("}") + 1);
    if (branch.length > prefix.length + suffix.length && branch.startsWith(prefix)) {
      if (branch.endsWith(suffix))
        return branch.slice(prefix.length, branch.length - suffix.length);
    }
  }
  return branch;
}

function escape(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchKinded(
  template: BranchTemplate,
  branch: string,
  worksetId: string,
): { ticket: string | null } | null {
  if (branch === applyBranchTemplate(template, worksetId, null, NO_KINDS)) return { ticket: null };
  if (!template.includes("{ticket}")) return null;
  const source = template
    .split(/(\{ticket\}|\{workset\})/)
    .map((part) => {
      if (part === "{ticket}") return `(${TICKET_KEY})`;
      return escape(part === "{workset}" ? worksetId : part);
    })
    .join("");
  const ticket = new RegExp(`^${source}$`).exec(branch)?.[1];
  if (!ticket) return null;
  const trailing = template.indexOf("{ticket}") > template.indexOf("{workset}");
  return trailing && ticket === ticket.toLowerCase() ? null : { ticket };
}

const WORKSET_NAME = "([a-z0-9]+(?:-[a-z0-9]+)*)";

/**
 * Regular expression sources for the Workset branches the template names under any of `kinds`;
 * the first group holds the Workset id.
 */
export function worksetBranchPatterns(
  template: BranchTemplate,
  kinds: readonly string[],
): string[] {
  return perKind(template, kinds).flatMap((shaped) =>
    [...new Set([shaped, withoutTicket(shaped)])].map((form) => {
      const source = form
        .split(/(\{ticket\}|\{workset\})/)
        .map((part) => {
          if (part === "{ticket}") return `${JIRA_PROJECT_UPPER}-\\d+`;
          return part === "{workset}" ? WORKSET_NAME : escape(part);
        })
        .join("");
      return `^${source}$`;
    }),
  );
}

/**
 * The id of the Workset whose branch the template names `branch`, under any of `kinds`; null for
 * another branch. Only an upper-case key counts as a ticket, since a lower-case one may be words
 * of the id.
 */
export function worksetIdInBranch(
  template: BranchTemplate,
  branch: string,
  kinds: readonly string[],
): string | null {
  for (const pattern of worksetBranchPatterns(template, kinds)) {
    const id = new RegExp(pattern).exec(branch)?.[1];
    if (id) return id;
  }
  return null;
}

/**
 * Whether `branch` is the template's branch for the Workset under one of `kinds` (pass the
 * given kind alone, else every kind; a `{kind}` template matches nothing with none), and with which ticket and kind: ticket null for the name
 * without one, else the key as written; kind null for a template without `{kind}`.
 */
export function matchBranchTemplate(
  template: BranchTemplate,
  branch: string,
  worksetId: string,
  kinds: readonly string[],
): { ticket: string | null; kind: string | null } | null {
  const candidates = hasKind(template) ? kinds : [null];
  for (const kind of candidates) {
    const match = matchKinded(withKind(template, kind), branch, worksetId);
    if (match) return { ...match, kind };
  }
  return null;
}
