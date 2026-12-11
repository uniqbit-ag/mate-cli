import { isBranchName } from "../../runtime/pending-records";

export { isBranchName };

/**
 * A Delivery Branch template: a fixed prefix ending in `/`, `{workset}`, an optional `{ticket}`,
 * and an optional `{kind}` the prefix may start with.
 */
export type BranchTemplate = string;

export const DEFAULT_BRANCH_TEMPLATE: BranchTemplate = "workset/{ticket}-{workset}";

const PLACEHOLDER = /\{([^{}]*)\}/g;
const SEPARATORS = new Set(["-", "_", "/"]);
// Any case, as `isJiraKey` accepts it; see `matchBranchTemplate` for an all-lowercase one.
const TICKET_KEY = "[A-Za-z][A-Za-z0-9]+-\\d+";
const KIND_NAME = /^[a-z0-9][a-z0-9_-]*$/;

export interface BranchTemplateSetting {
  template: BranchTemplate;
  /** Configured kinds, default first, when `template` has `{kind}`; else empty. */
  kinds: string[];
  /** Set for an invalid value, which counts as the default, or for ignored `kinds`. */
  diagnostic: string | null;
}

/** Whether the template has a `{kind}` placeholder. */
export function hasKind(template: BranchTemplate): boolean {
  return template.includes("{kind}");
}

/** The template with `kind` in place of `{kind}`; unchanged without the placeholder. */
function withKind(template: BranchTemplate, kind: string | null): string {
  return kind === null ? template : template.replace("{kind}", kind);
}

/** The template once per kind; once without `{kind}`. */
function perKind(template: BranchTemplate, kinds: readonly string[]): string[] {
  return hasKind(template) ? kinds.map((kind) => withKind(template, kind)) : [template];
}

/** Why a `kinds` value is unusable, or null for a valid list. */
function brokenKinds(value: unknown): string | null {
  if (value === undefined) return "{kind} needs a kinds list on the openspec capability";
  if (!Array.isArray(value) || value.length === 0) {
    return `kinds ${JSON.stringify(value)} is not a non-empty list`;
  }
  const bad = value.find((kind) => typeof kind !== "string" || !KIND_NAME.test(kind));
  if (bad !== undefined) {
    return `kind ${JSON.stringify(bad)} is not a lower-case name of letters, digits, - or _`;
  }
  if (new Set(value).size !== value.length) return "kinds repeats a name";
  return null;
}

/** The rule a template breaks with the given kinds, or null when it is valid. */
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
    // The fixed text after `{kind}`; `{workset}` always follows, so a next placeholder exists.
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

/**
 * A configured template with its `kinds`; an absent template means the default, an invalid
 * one the default with a diagnostic. `{kind}` needs a valid `kinds` list; `kinds` without
 * `{kind}` is ignored with a diagnostic.
 */
export function parseBranchTemplate(value: unknown, kindsValue?: unknown): BranchTemplateSetting {
  const ignoredKinds = (template: BranchTemplate): BranchTemplateSetting => ({
    template,
    kinds: [],
    diagnostic:
      kindsValue === undefined
        ? null
        : `kinds ${JSON.stringify(kindsValue)} on the openspec capability is ignored: branchTemplate ${template} has no {kind}.`,
  });
  const invalid = (rule: string): BranchTemplateSetting => ({
    template: DEFAULT_BRANCH_TEMPLATE,
    kinds: [],
    diagnostic: `Invalid branchTemplate ${JSON.stringify(value)} on the openspec capability: ${rule}; ${DEFAULT_BRANCH_TEMPLATE} applies.`,
  });
  if (value === undefined) return ignoredKinds(DEFAULT_BRANCH_TEMPLATE);
  if (typeof value !== "string") return invalid("it is not a string");
  if (!hasKind(value)) {
    const rule = brokenRule(value, []);
    return rule ? invalid(rule) : ignoredKinds(value);
  }
  const kindsRule = brokenKinds(kindsValue);
  if (kindsRule) return invalid(kindsRule);
  const kinds = [...(kindsValue as string[])];
  const rule = brokenRule(value, kinds);
  return rule ? invalid(rule) : { template: value, kinds, diagnostic: null };
}

/**
 * Which kind names a branch: the given one, else the default (first) of `kinds`. Required, so a
 * caller holding a `{kind}` template cannot drop the companion's kinds; pass the setting's.
 */
export interface KindChoice {
  kind?: string | null;
  kinds: readonly string[];
}

/** The choice for a template without `{kind}`. */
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
    if (!chosen) throw new Error(`branchTemplate ${template} needs a kind`);
    kinded = withKind(template, chosen);
  }
  const shaped = ticket ? kinded.replace("{ticket}", ticket) : withoutTicket(kinded);
  return shaped.replace("{workset}", worksetId);
}

/** The template without `{ticket}` and one adjacent separator; the prefix's own `/` stays. */
function withoutTicket(template: BranchTemplate): string {
  const at = template.indexOf("{ticket}");
  if (at < 0) return template;
  const end = at + "{ticket}".length;
  if (SEPARATORS.has(template[end] ?? "")) return template.slice(0, at) + template.slice(end + 1);
  const separatorBefore =
    at > branchTemplatePrefix(template).length && SEPARATORS.has(template[at - 1]!);
  return template.slice(0, separatorBefore ? at - 1 : at) + template.slice(end);
}

/** The fixed text before the first placeholder, e.g. `feature/`. */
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

function escape(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** {@link matchBranchTemplate} for a template whose `{kind}` is already filled. */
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
  // After {workset}, an all-lowercase key reads as the tail of a longer Workset id: `fix-login-2`.
  const trailing = template.indexOf("{ticket}") > template.indexOf("{workset}");
  return trailing && ticket === ticket.toLowerCase() ? null : { ticket };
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
