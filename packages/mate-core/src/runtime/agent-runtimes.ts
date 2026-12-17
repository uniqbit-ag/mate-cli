/**
 * The Agent Runtime Registry: every Agent Runtime Mate knows, declared once, in detection order.
 * Lists, unions and feature sets elsewhere derive from it. Imports nothing, so the docs check can
 * read it without Mate setup.
 *
 * - `detected`: Mate recognizes its shells and skill syntax but does not launch it.
 * - `managed`: Mate also launches, wraps and configures it; its modules are bound in
 *   `lib/orchestrator/agent-runtime-bindings.ts`.
 */

/** Features only some managed runtimes support; the docs matrix states each. */
export const RUNTIME_FEATURES = ["studioTerminal", "triage", "sessionList", "usage"] as const;
export type RuntimeFeature = (typeof RUNTIME_FEATURES)[number];

/** Families of managed runtimes that share a module. */
export type RuntimeTrait =
  /** Reads the vendor-neutral `.agents/skills` root and the shared companion `AGENTS.md`. */
  | "sharedSkillRoot"
  /** A wrap places owned file copies that share the per-file exclude block. */
  | "projectionCopies"
  /** Its launch writes `~/.mate/runtime` paths, so it cannot run without that directory. */
  | "runtimeDirectory";

export type RuntimeTier = "detected" | "managed";

/** An environment variable the runtime sets in its shells; with `value`, only that value counts. */
export interface RuntimeMarker {
  readonly variable: string;
  readonly value?: string;
}

export interface AgentRuntimeDefinition {
  readonly id: string;
  /** Product name, as setup, notices and the docs matrix show it. */
  readonly label: string;
  readonly tier: RuntimeTier;
  /** Any one set marks a shell of this runtime. */
  readonly markers: readonly RuntimeMarker[];
  /** Skill invocation prefix, e.g. `/` in `/mate-apply-change`. */
  readonly prefix: string;
  /** Holds the current session's id in the processes its sessions start. */
  readonly sessionIdVariable?: string;
  readonly features?: { readonly [F in RuntimeFeature]?: true };
  readonly traits?: { readonly [T in RuntimeTrait]?: true };
  /** How setup offers a managed runtime. */
  readonly setup?: {
    readonly description: string;
    readonly defaultSelected: boolean;
    readonly templateRoot?: string;
  };
}

const ALL_FEATURES = {
  studioTerminal: true,
  triage: true,
  sessionList: true,
  usage: true,
} as const;

export const AGENT_RUNTIMES = [
  {
    id: "claude",
    label: "Claude",
    tier: "managed",
    markers: [{ variable: "CLAUDECODE", value: "1" }],
    prefix: "/",
    sessionIdVariable: "CLAUDE_CODE_SESSION_ID",
    features: ALL_FEATURES,
    setup: {
      description: "Install Claude companion files, hooks, and guidance.",
      defaultSelected: true,
      templateRoot: "setup-providers/claude",
    },
  },
  {
    id: "opencode",
    label: "OpenCode",
    tier: "managed",
    markers: [{ variable: "OPENCODE_SESSION_ID" }, { variable: "OPENCODE", value: "1" }],
    prefix: "@",
    sessionIdVariable: "OPENCODE_SESSION_ID",
    features: ALL_FEATURES,
    traits: { sharedSkillRoot: true, projectionCopies: true, runtimeDirectory: true },
    setup: {
      description: "Install the OpenCode plugin workspace and wrappers.",
      defaultSelected: false,
      templateRoot: "setup-providers/opencode",
    },
  },
  {
    id: "codex",
    label: "Codex",
    tier: "detected",
    markers: [{ variable: "CODEX_THREAD_ID" }, { variable: "CODEX_SESSION_ID" }],
    prefix: "$",
  },
  {
    id: "pi",
    label: "pi",
    tier: "managed",
    markers: [{ variable: "PI_CODING_AGENT" }, { variable: "PI_SESSION_ID" }],
    prefix: "/skill:",
    sessionIdVariable: "PI_SESSION_ID",
    traits: { sharedSkillRoot: true, runtimeDirectory: true },
    setup: {
      description: "Load the mate pi extension in pi sessions.",
      defaultSelected: false,
    },
  },
  {
    id: "agy",
    label: "Antigravity CLI",
    tier: "managed",
    markers: [{ variable: "ANTIGRAVITY_AGENT" }, { variable: "ANTIGRAVITY_TRAJECTORY_ID" }],
    prefix: "/",
    sessionIdVariable: "ANTIGRAVITY_TRAJECTORY_ID",
    traits: { sharedSkillRoot: true, projectionCopies: true, runtimeDirectory: true },
    setup: {
      description:
        "Wire Antigravity CLI (agy) sessions to the companion's rules, skills and guards.",
      defaultSelected: false,
    },
  },
] as const satisfies readonly AgentRuntimeDefinition[];

type Entry = (typeof AGENT_RUNTIMES)[number];

export type AgentRuntimeId = Entry["id"];
export type ManagedRuntimeId = Extract<Entry, { tier: "managed" }>["id"];
/** Managed runtimes that declare feature `F`. */
export type RuntimeWith<F extends RuntimeFeature> = Extract<
  Entry,
  { features: { readonly [K in F]: true } }
>["id"];
/** Managed runtimes that carry trait `T`. */
export type RuntimeOfTrait<T extends RuntimeTrait> = Extract<
  Entry,
  { traits: { readonly [K in T]: true } }
>["id"];

/** Runtimes whose sessions carry a session-id variable. */
export type SessionIdRuntime = Extract<Entry, { sessionIdVariable: string }>["id"];

/** Session-id variables and their runtimes, in registry order. */
export function sessionIdVariables(): readonly (readonly [string, SessionIdRuntime])[] {
  return AGENT_RUNTIMES.flatMap((entry) =>
    "sessionIdVariable" in entry
      ? [[entry.sessionIdVariable, entry.id as SessionIdRuntime] as const]
      : [],
  );
}

/**
 * Every runtime whose marker `env` sets, in registry order. More than one means nested shells:
 * a runtime started from another's shell inherits its markers.
 */
export function markedRuntimes(env: Record<string, string | undefined>): AgentRuntimeId[] {
  return AGENT_RUNTIMES.filter((entry) =>
    entry.markers.some((marker: RuntimeMarker) =>
      marker.value === undefined ? !!env[marker.variable] : env[marker.variable] === marker.value,
    ),
  ).map((entry) => entry.id);
}

/**
 * Set in Claude Code and OpenCode shells, any non-empty value; every other Agent Runtime counts by
 * its registry marker. Best effort: an agent that fakes a terminal and unsets them still gets through.
 */
const AGENT_SHELL_ENV = ["CLAUDECODE", "OPENCODE"] as const;

/** Every variable `isAgentShell` reads. */
export function agentShellVariables(): string[] {
  return [
    ...AGENT_SHELL_ENV,
    ...AGENT_RUNTIMES.flatMap((entry) => entry.markers.map((marker) => marker.variable)),
  ];
}

/** Whether `env` belongs to an agent's shell rather than a person's terminal. */
export function isAgentShell(env: Record<string, string | undefined>): boolean {
  return AGENT_SHELL_ENV.some((name) => env[name]) || markedRuntimes(env).length > 0;
}

/** The first runtime, in registry order, whose marker `env` sets; `undefined` when none is. */
export function markedRuntime(env: Record<string, string | undefined>): AgentRuntimeId | undefined {
  return markedRuntimes(env)[0];
}

/** Ids the registry reserves: `all` keys runtime-neutral Capability contributions. */
const RESERVED_RUNTIME_IDS: ReadonlySet<string> = new Set(["all"]);

/** Throws on a duplicate or reserved id, or a managed entry without setup metadata. */
export function assertValidRegistry(entries: readonly AgentRuntimeDefinition[]): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (RESERVED_RUNTIME_IDS.has(entry.id)) {
      throw new Error(`Agent Runtime id "${entry.id}" is reserved`);
    }
    if (seen.has(entry.id)) throw new Error(`Agent Runtime "${entry.id}" is declared twice`);
    seen.add(entry.id);
    if (entry.tier === "managed" && !entry.setup) {
      throw new Error(`managed Agent Runtime "${entry.id}" declares no setup`);
    }
  }
}

assertValidRegistry(AGENT_RUNTIMES);

export function isAgentRuntime(value: string | undefined): value is AgentRuntimeId {
  return AGENT_RUNTIMES.some((entry) => entry.id === value);
}

export function runtimeDefinition(id: AgentRuntimeId): Entry {
  return AGENT_RUNTIMES.find((entry) => entry.id === id)!;
}

/** Managed runtime ids, in registry order. */
export function managedRuntimes(): readonly ManagedRuntimeId[] {
  return AGENT_RUNTIMES.flatMap((entry) =>
    entry.tier === "managed" ? [entry.id as ManagedRuntimeId] : [],
  );
}

export function isManagedRuntime(value: string | undefined): value is ManagedRuntimeId {
  return AGENT_RUNTIMES.some((entry) => entry.id === value && entry.tier === "managed");
}

function declares(
  entry: AgentRuntimeDefinition,
  key: "features" | "traits",
  name: string,
): boolean {
  const flags = entry[key] as Readonly<Record<string, true | undefined>> | undefined;
  return flags?.[name] === true;
}

/** Runtimes that declare `feature`, in registry order. */
export function runtimesWith<F extends RuntimeFeature>(feature: F): readonly RuntimeWith<F>[] {
  return AGENT_RUNTIMES.flatMap((entry) =>
    declares(entry, "features", feature) ? [entry.id as RuntimeWith<F>] : [],
  );
}

/** Runtimes that carry `trait`, in registry order. */
export function runtimesOfTrait<T extends RuntimeTrait>(trait: T): readonly RuntimeOfTrait<T>[] {
  return AGENT_RUNTIMES.flatMap((entry) =>
    declares(entry, "traits", trait) ? [entry.id as RuntimeOfTrait<T>] : [],
  );
}

/** `a`, `a or b`, `a, b or c`. */
export function joinOr(ids: readonly string[]): string {
  return ids.length <= 1 ? (ids[0] ?? "") : `${ids.slice(0, -1).join(", ")} or ${ids.at(-1)}`;
}
