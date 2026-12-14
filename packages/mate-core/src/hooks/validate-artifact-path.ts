// Block artifact writes outside the companion framework path.
//
// Artifact-like files may be written in the working repository only when the
// target path is already ignored by git. That keeps local-only scratch files
// possible without weakening the default repo split.
//
// Editing a file that already exists is always allowed: the guard exists to
// stop new agent artifacts from landing in the working repo, not to freeze
// files that are already part of it.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  artifactRefusal,
  isRepositoryArtifact,
  resolveArtifactTarget,
  spellingsBelowRoot,
} from "../runtime/artifact-refusal";
import { checkCommitAttribution } from "../runtime/commit-attribution-guard";
import { gitEnvironment } from "../runtime/companion-git";
import { companionForkRefusal } from "../runtime/companion-sync";
import { readCompanionRuntimeContext } from "../runtime/env";
import { recordRefusal } from "../runtime/friction-recorder";
import type { FrictionCheck } from "../runtime/friction-fingerprint";
import type { FrictionRuntime } from "../runtime/friction-log";
import { guardLaunchEnvironment } from "../runtime/launch-env-guard";
import { foldCase, isWithin, physicalPath } from "../runtime/physical-path";
import { secretRefusal, type SecretToolCall } from "../runtime/secret-guard";
import type { SecretRefusalCause } from "../runtime/secret-refusal-cause";
import { commandTextMask, heredocBodies, stripHeredocBodies } from "../runtime/shell-heredoc";
import { wordExpander } from "../runtime/shell-variables";
import { hookFolder, type HookEnv } from "./hook-io";

export interface HookOutcome {
  exitCode: number;
  stderr: string;
  /** The check that refused; set only on a refusal. */
  check?: FrictionCheck;
  secretCause?: SecretRefusalCause;
}

const KNOWN_ARTIFACT_BASENAMES = new Set([
  "CLAUDE.md",
  "CONTEXT.md",
  "design.md",
  "explore-brief.md",
  "proposal.md",
  "spec.md",
  "tasks.md",
]);

const ARTIFACT_PATH_MARKERS = [
  "/changes/",
  "/openspec/",
  "/specs/",
  "/docs/adr/",
  "/docs/adrs/",
  "/docs/decisions/",
  "/docs/prd/",
];

/** Folded once: a case-insensitive filesystem may spell a basename differently on disk, so basenames compare case-blind. Markers do not: `Changes/` is ordinary product code. */
const FOLDED_KNOWN_BASENAMES = new Set([...KNOWN_ARTIFACT_BASENAMES].map(foldCase));
const FOLDED_README = foldCase("README.md");

/** `[ \t]`, not `\s`: a redirect or `tee` names its target on its own line. */
const MD_REDIRECT_PATTERN = new RegExp(
  String.raw`>{1,2}\|?[ \t]*("[^"\n]*\.md"|'[^'\n]*\.md'|[^\s;|&<>]+\.md)(?=[\s;|&<>'"\`)\\]|$)`,
  "g",
);
const TEE_PATTERN = /\btee[ \t]+([^|;&)\n]*)/g;
const TEE_WORD = String.raw`"[^"\n]*"|'[^'\n]*'|[^\s<>"']+`;
const TEE_INPUT_REDIRECT = String.raw`<+[ \t]*(?:${TEE_WORD})`;
const TEE_WORD_PATTERN = new RegExp(`${TEE_INPUT_REDIRECT}|${TEE_WORD}`, "g");
const SHELL_WORD = String.raw`(?:[^\s;&|()\`'"]*\/)?(?:sh|bash|dash|ksh|zsh|ash|mksh|yash|posh|csh|tcsh|fish)`;
const SHELL_C_OPTION = String.raw`(?:${SHELL_WORD}|su)(?:[ \t]+[^\s;&|()\`'"]+)*?[ \t]+-[A-Za-z]*c(?:[ \t]+--)?`;
const NESTED_SHELL_PATTERN = new RegExp(
  String.raw`(?<![^\s;&|(\`])(?:${SHELL_C_OPTION}|eval)[ \t]+\$?(['"])`,
  "g",
);
const COMMAND_PREFIX = String.raw`(?:[A-Za-z_]\w*=[^\s;&|]*|env|sudo|exec|command|xargs)[ \t]+`;
const RUNS_SHELL_PATTERN = new RegExp(
  String.raw`(?:^|[|;&(\`\n])[ \t]*(?:${COMMAND_PREFIX})*(${SHELL_WORD}|eval)(?=[\s;&|)\`<>]|$)`,
  "gd",
);

export function artifactLikePath(filePath: string): boolean {
  if (!filePath) return false;

  const basename = foldCase(path.basename(filePath));
  const normalized = "/" + filePath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (FOLDED_KNOWN_BASENAMES.has(basename)) return true;

  if (ARTIFACT_PATH_MARKERS.some((marker) => normalized.includes(marker))) return true;

  if (basename.endsWith(".md") && basename !== FOLDED_README) return true;

  return false;
}

/**
 * Resolved once per evaluation: the companion may come from the launch
 * environment or from the Working Repository's Projection Root, and every
 * path check below is relative to whichever resolved.
 */
interface GuardContext {
  env: HookEnv;
  /** As resolved, for the operator: the message names the path they configured. */
  companion: string;
  /**
   * Followed through every link and spelled as on disk — the same resolver the
   * judged target goes through, so filesystem identity decides the verdict. A
   * root kept in its configured case would compare unequal to the target on a
   * case-insensitive filesystem.
   */
  companionReal: string;
  /** What relative targets resolve against: the configured root, else `cwd` (never a `cd`). */
  baseDir: string;
  /** Where the repository starts: classification and Git checks. `baseDir`, or the git toplevel of `cwd`. */
  repoRoot: string;
  /** Another runtime's state folders, resolved through links; see {@link EvaluateOptions}. */
  stateRoots?: string[];
}

/**
 * The repository root when none is configured: the git toplevel of `cwd`, so a
 * session started in a subfolder (`cd specs`) still classifies from the repository
 * top. `cwd` itself when it is not inside a git repository.
 */
function gitToplevel(cwd: string): string {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    env: gitEnvironment(),
  });
  const toplevel = result.status === 0 ? result.stdout.trim() : "";
  return toplevel || cwd;
}

function guardContext(env: HookEnv, cwd: string): GuardContext | null {
  const resolved = readCompanionRuntimeContext(env, cwd);
  if (!resolved.companionPath) return null;
  /**
   * Followed through links: the judged target is resolved through links too, and
   * a repository reached through a link (macOS `/var` → `/private/var`) would
   * otherwise compare unequal to it.
   */
  const baseDir = physicalPath(resolved.repositoryPath || cwd);
  const repoRoot = resolved.repositoryPath ? baseDir : physicalPath(gitToplevel(cwd));
  return {
    env,
    companion: path.normalize(resolved.companionPath),
    companionReal: physicalPath(resolved.companionPath),
    baseDir,
    repoRoot,
  };
}

// Claude Code's own config/state directory (plan files, settings, todos).
// Writes there are agent-runtime state, never Mate artifacts.
function claudeConfigRoot(env: HookEnv): string {
  const configured = env.CLAUDE_CONFIG_DIR;
  const root = configured
    ? path.normalize(configured)
    : path.normalize(path.join(env.HOME || os.homedir(), ".claude"));
  return physicalPath(root);
}

/**
 * Inside the Companion Repository, by resolved real paths: a target reached
 * through the Projection Root's companion link or a link the operator made
 * resolves into the companion, while a real directory or a dangling link
 * named "companion" stays a Working Repository path and is judged as one.
 * The target arrives already resolved the same way as `companionReal`, so
 * both sides compare as the paths the kernel would open.
 */
function isCompanionPath(target: string, ctx: GuardContext): boolean {
  return isWithin(target, ctx.companionReal);
}

function isGitignored(target: string, ctx: GuardContext): boolean {
  const root = ctx.repoRoot;
  if (!isWithin(target, root)) return false;

  const relPath = path.relative(root, target);
  const result = spawnSync("git", ["-C", root, "check-ignore", "--no-index", "-q", "--", relPath], {
    stdio: "ignore",
    env: gitEnvironment(),
  });
  return result.status === 0;
}

// A file already tracked in the working repo is product code being edited,
// not a new agent artifact (e.g. packaged SKILL.md/spec.md template sources).
function isGitTracked(target: string, ctx: GuardContext): boolean {
  const root = ctx.repoRoot;
  if (!isWithin(target, root)) return false;

  const relPath = path.relative(root, target);
  const result = spawnSync("git", ["-C", root, "ls-files", "--error-unmatch", "--", relPath], {
    stdio: "ignore",
    env: gitEnvironment(),
  });
  return result.status === 0;
}

const SKILL_CONTAINERS = new Set(["skills", "templates"]);

/**
 * A skill a package ships: `packages/<package>/…/{skills,templates}/…/<skill>/SKILL.md` in the
 * Working Repository, outside dot-folders and artifact markers.
 */
function isPackagedSkill(target: string, ctx: GuardContext): boolean {
  if (path.basename(target) !== "SKILL.md" || !isWithin(target, ctx.repoRoot)) return false;
  const relative = path.relative(ctx.repoRoot, target).split(path.sep).join("/");
  if (ARTIFACT_PATH_MARKERS.some((marker) => `/${relative}`.includes(marker))) return false;
  const segments = relative.split("/");
  if (segments[0] !== "packages" || segments.some((segment) => segment.startsWith("."))) {
    return false;
  }
  return segments.slice(2, -2).some((segment) => SKILL_CONTAINERS.has(segment));
}

interface CommandTarget {
  path: string;
  unresolved?: string;
}

function blockWrite(
  { path: target, unresolved }: CommandTarget,
  resolved: string,
  ctx: GuardContext,
): HookOutcome {
  const refusal = artifactRefusal({
    target,
    resolved,
    companion: ctx.companion,
    repoRoot: ctx.repoRoot,
    unresolved,
  });
  return { exitCode: 2, stderr: `${refusal}\n`, check: "artifact" };
}

function checkFilePath(
  target: CommandTarget,
  ctx: GuardContext,
  allowExisting = false,
): HookOutcome | null {
  const filePath = target.path;
  if (!filePath) return null;

  const normalized = resolveArtifactTarget(filePath, ctx.baseDir);
  if (isCompanionPath(normalized, ctx)) return null;

  if (isWithin(normalized, claudeConfigRoot(ctx.env))) return null;
  if (ctx.stateRoots?.some((root) => isWithin(normalized, root))) return null;

  if (allowExisting && fs.existsSync(normalized) && fs.statSync(normalized).isFile()) return null;

  /**
   * Judged by the resolved target, so a link out of the companion into the repository
   * counts as a repository write. Markers match only below the repository root (a
   * repository that itself sits under a marker-named folder is not a marker path), and
   * case-sensitively, against the typed and the resolved spelling alike, each exempted as
   * product documentation only by itself.
   */
  if (!isRepositoryArtifact(filePath, ctx.baseDir, ctx.repoRoot, artifactLikePath)) return null;

  if (
    isWithin(normalized, ctx.repoRoot) &&
    (isGitignored(normalized, ctx) || isGitTracked(normalized, ctx))
  ) {
    return null;
  }

  if (isPackagedSkill(normalized, ctx)) return null;

  return blockWrite(target, normalized, ctx);
}

/**
 * The fork refusal, unlike the path refusal, is not a function of the tool
 * input alone: it depends on companion Git state, which a Managed Launch may
 * have settled on purpose (`--no-git`, a non-automatic Git policy). So it is
 * gated on the absence of a launch environment, and the path refusal keeps its
 * input-only verdict and its double-load tolerance untouched.
 */
async function checkForkedCompanion(
  filePath: string,
  ctx: GuardContext,
): Promise<HookOutcome | null> {
  if (!filePath) return null;
  const target = resolveArtifactTarget(filePath, ctx.baseDir);
  if (!isCompanionPath(target, ctx)) return null;
  // A case-insensitive filesystem may spell the folder otherwise on disk than as typed.
  if (!spellingsBelowRoot(filePath, ctx.baseDir, ctx.companionReal).some(artifactLikePath)) {
    return null;
  }

  const refusal = await companionForkRefusal(ctx.env, ctx.companion, { target });
  return refusal ? { exitCode: 2, stderr: `${refusal}\n`, check: "fork" } : null;
}

type Expand = ReturnType<typeof wordExpander>;

function nestedScript(text: string, start: number): { script: string; doubleQuoted: boolean } {
  const quote = text[start];
  if (quote === "'" && text[start - 1] === "$") {
    let end = start + 1;
    while (end < text.length && text[end] !== "'") end += text[end] === "\\" ? 2 : 1;
    return { script: text.slice(start + 1, end).replace(/\\(.)/g, "$1"), doubleQuoted: false };
  }
  if (quote === "'") {
    const end = text.indexOf("'", start + 1);
    return { script: text.slice(start + 1, end === -1 ? undefined : end), doubleQuoted: false };
  }
  let end = start + 1;
  while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
  const script = text.slice(start + 1, end).replace(/\\([$`"\\\n])/g, "$1");
  return { script, doubleQuoted: true };
}

function shellWordOffsets(commandText: string, isCommand: boolean[]): number[] {
  const offsets: number[] = [];
  for (const match of commandText.matchAll(RUNS_SHELL_PATTERN)) {
    const at = match.indices![1]![0];
    if (isCommand[at]) offsets.push(at);
  }
  return offsets;
}

function scanTargets(
  commandText: string,
  isScanned: (offset: number) => boolean,
): { raw: string; at: number }[] {
  const found: { raw: string; at: number }[] = [];
  for (const match of commandText.matchAll(MD_REDIRECT_PATTERN)) {
    if (isScanned(match.index)) found.push({ raw: match[1]!, at: match.index });
  }
  for (const match of commandText.matchAll(TEE_PATTERN)) {
    if (!isScanned(match.index)) continue;
    const argsAt = match.index + match[0].length - match[1]!.length;
    for (const word of match[1]!.matchAll(TEE_WORD_PATTERN)) {
      if (/^[-<]/.test(word[0]) || !/\.md["']?$/.test(word[0])) continue;
      found.push({ raw: word[0], at: argsAt + word.index });
    }
  }
  return found;
}

function commandTargets(
  command: string,
  expandInCallingShell?: (raw: string) => ReturnType<Expand>,
): CommandTarget[] {
  if (!command.includes(".md")) return [];
  const targets: CommandTarget[] = [];
  const commandText = stripHeredocBodies(command);
  const isCommand = commandTextMask(commandText);
  let own: Expand | undefined;
  const expand = (raw: string, offset: number) =>
    expandInCallingShell
      ? expandInCallingShell(raw)
      : (own ??= wordExpander(commandText))(raw, offset);
  const shellWords = shellWordOffsets(commandText, isCommand);
  const scanQuotedText = shellWords.length > 0;
  const found = scanTargets(commandText, (offset) => scanQuotedText || isCommand[offset]!);
  for (const { raw, at } of found) {
    const expanded = expand(raw, at);
    const target =
      expanded.unresolved === undefined
        ? { path: expanded.text }
        : { path: raw.replace(/^["']+|["']+$/g, ""), unresolved: expanded.unresolved };
    if (target.path) targets.push(target);
  }
  for (const match of commandText.matchAll(new RegExp(NESTED_SHELL_PATTERN))) {
    if (!isCommand[match.index]) continue;
    const quoteAt = match.index + match[0].length - 1;
    const { script, doubleQuoted } = nestedScript(commandText, quoteAt);
    targets.push(
      ...commandTargets(script, doubleQuoted ? (raw) => expand(raw, quoteAt) : undefined),
    );
  }
  const shellLines = new Set(
    shellWords.map((at) => commandText.slice(0, at).split("\n").length - 1),
  );
  for (const heredoc of heredocBodies(command).filter((body) => shellLines.has(body.line))) {
    targets.push(...commandTargets(heredoc.text));
  }
  return uniqueTargets(targets);
}

function uniqueTargets(targets: CommandTarget[]): CommandTarget[] {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = `${target.path}\0${target.unresolved ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const stringOrEmpty = (value: unknown) => (typeof value === "string" ? value : "");

function replacement(edit: Record<string, unknown>) {
  return {
    oldText: stringOrEmpty(edit.old_string),
    newText: stringOrEmpty(edit.new_string),
    all: edit.replace_all === true,
  };
}

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

/** Claude tool payloads in the shape the shared secret guard reads. */
function secretToolCall(
  toolName: string,
  toolInput: Record<string, unknown>,
  ctx: GuardContext,
): SecretToolCall | null {
  const target = (value: unknown) =>
    textOf(value) ? resolveArtifactTarget(textOf(value), ctx.baseDir) : "";
  switch (toolName) {
    case "Read":
      return { kind: "read", paths: [target(toolInput.file_path)] };
    case "Write":
      return {
        kind: "write",
        writes: [{ path: target(toolInput.file_path), content: textOf(toolInput.content) }],
      };
    case "Edit":
      return {
        kind: "write",
        writes: [
          {
            path: target(toolInput.file_path),
            content: textOf(toolInput.new_string),
            result: { kind: "replace", edits: [replacement(toolInput)] },
          },
        ],
      };
    case "MultiEdit": {
      const edits = (Array.isArray(toolInput.edits) ? toolInput.edits : []).map((edit) =>
        edit && typeof edit === "object" ? (edit as Record<string, unknown>) : {},
      );
      const content = edits.map((edit) => textOf(edit.new_string)).join("\n");
      return {
        kind: "write",
        writes: [
          {
            path: target(toolInput.file_path),
            content,
            result: { kind: "replace", edits: edits.map(replacement) },
          },
        ],
      };
    }
    case "NotebookEdit":
      return {
        kind: "write",
        writes: [
          {
            path: target(toolInput.notebook_path),
            content: textOf(toolInput.new_source),
            result: { kind: "unknown" },
          },
        ],
      };
    case "Bash":
      return { kind: "shell", command: textOf(toolInput.command) };
    case "Grep":
      return {
        kind: "search",
        paths: [target(toolInput.path)],
        globs: [textOf(toolInput.glob)],
      };
    default:
      return null;
  }
}

interface ToolCall {
  sessionId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
}

function toolCall(payload: unknown): ToolCall {
  const input = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  return {
    sessionId: typeof input.session_id === "string" ? input.session_id : "",
    toolName: typeof input.tool_name === "string" ? input.tool_name : "",
    toolInput:
      input.tool_input && typeof input.tool_input === "object"
        ? (input.tool_input as Record<string, unknown>)
        : {},
  };
}

function recordHookRefusal(
  check: FrictionCheck,
  { stderr, secretCause }: HookOutcome,
  call: ToolCall,
  ctx: GuardContext,
  runtime: FrictionRuntime,
): string | null {
  const { toolName, toolInput } = call;
  const command = toolName === "Bash" ? stringOrEmpty(toolInput.command) : "";
  const paths = command
    ? commandTargets(command).map((target) => target.path)
    : [toolInput.file_path, toolInput.notebook_path, toolInput.path].map(stringOrEmpty);
  return recordRefusal({
    check,
    toolKind: secretToolCall(toolName, toolInput, ctx)?.kind ?? "other",
    message: stderr,
    paths,
    secretCause,
    companionPath: ctx.companion,
    repositoryPath: ctx.repoRoot,
    runtime,
    sessionId: call.sessionId,
    env: ctx.env,
  });
}

/** How another runtime's hook reuses this evaluation. */
export interface EvaluateOptions {
  /** The runtime a refusal is recorded for. */
  runtime?: FrictionRuntime;
  /** The runtime's own state folders: writes there are agent state, never Mate artifacts. */
  stateRoots?: readonly string[];
}

/**
 * Fails open only when no Mate context resolves from either source; in a
 * wrapped Working Repository the guard runs without a launch. A refusal is
 * recorded as friction after the verdict; an allowed call records nothing.
 * A session's first refusal of a kind ends with the nudge line.
 */
export async function evaluate(
  payload: unknown,
  env: HookEnv,
  cwd: string = process.cwd(),
  options: EvaluateOptions = {},
): Promise<HookOutcome> {
  const runtime = options.runtime ?? "claude";
  const found = guardContext(env, cwd);
  if (!found) return { exitCode: 0, stderr: "" };
  const ctx: GuardContext = {
    ...found,
    stateRoots: (options.stateRoots ?? [])
      .map((root) => physicalPath(path.normalize(root)))
      // A state folder that overlaps the repository or the companion would exempt their artifacts.
      .filter(
        (root) =>
          !isWithin(root, found.repoRoot) &&
          !isWithin(found.repoRoot, root) &&
          !isWithin(root, found.companionReal) &&
          !isWithin(found.companionReal, root),
      ),
  };
  const call = toolCall(payload);
  const outcome = await decide(call, ctx);
  if (!outcome.check) return outcome;
  const nudge = recordHookRefusal(outcome.check, outcome, call, ctx, runtime);
  return nudge
    ? { ...outcome, stderr: `${outcome.stderr.replace(/\n?$/, "\n")}${nudge}\n` }
    : outcome;
}

async function decide({ toolName, toolInput }: ToolCall, ctx: GuardContext): Promise<HookOutcome> {
  const allow: HookOutcome = { exitCode: 0, stderr: "" };

  /** Secrets first: a secret refusal wins over every artifact-placement verdict. */
  const secretCall = secretToolCall(toolName, toolInput, ctx);
  if (secretCall) {
    const refusal = await secretRefusal(secretCall, {
      companionPath: ctx.companion,
      isCompanionPath: (target) => isCompanionPath(target, ctx),
    });
    if (refusal) {
      return {
        exitCode: 2,
        stderr: `${refusal.message}\n`,
        check: "secret",
        secretCause: refusal.cause,
      };
    }
  }

  if (toolName === "Write" || toolName === "Edit" || toolName === "MultiEdit") {
    const filePath = String(toolInput.file_path ?? "");
    /** The path refusal wins when both apply: its message is not replaced. */
    const outcome = checkFilePath(
      { path: filePath },
      ctx,
      toolName === "Edit" || toolName === "MultiEdit",
    );
    return outcome ?? (await checkForkedCompanion(filePath, ctx)) ?? allow;
  }

  if (toolName === "Bash") {
    const command = String(toolInput.command ?? "");
    const attribution = checkCommitAttribution(command);
    if (attribution) return { exitCode: 2, stderr: `${attribution}\n`, check: "attribution" };

    const targets = commandTargets(command);
    for (const target of targets) {
      const outcome = checkFilePath(target, ctx);
      if (outcome) return outcome;
    }
    for (const { path: target } of targets) {
      const outcome = await checkForkedCompanion(target, ctx);
      if (outcome) return outcome;
    }
    return allow;
  }

  return allow;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Plugin-shim entry: read the hook payload from stdin, evaluate, report.
export async function run(): Promise<number> {
  let payload: unknown = {};
  try {
    payload = JSON.parse(await readStdin());
  } catch {
    payload = {};
  }
  // A background session can inherit another launch's environment from Claude's daemon.
  guardLaunchEnvironment(process.env, process.cwd());
  const outcome = await evaluate(
    payload,
    process.env,
    hookFolder(payload, process.env, process.cwd()),
  );
  if (outcome.stderr) process.stderr.write(outcome.stderr);
  return outcome.exitCode;
}
