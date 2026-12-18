import fs from "node:fs/promises";
import path from "node:path";

import {
  fingerprintArtifacts,
  type FingerprintOptions,
  type FingerprintResult,
} from "../../../lib/apply-context/fingerprint";
import {
  compactableTasks,
  computeDigest,
  encodeApplyContext,
  fullReason,
  isWellFormedDigest,
  type ApplyPayload,
  type DigestIdentity,
} from "../../../lib/apply-context/protocol";
import { hasOpenspecCapability } from "../../../lib/orchestrator/capabilities";
import {
  resolveForCapability,
  type LaunchContext,
} from "../../../lib/orchestrator/framework-context";
import type { CapabilityConfig } from "../../../lib/orchestrator/types";
import { WorkingRepoRequiredError } from "../../../lib/orchestrator/types";
import { locateOpenSpec, runOpenSpec, type RunOpenSpec } from "../../../lib/openspec-cli";
import { generatedHeader } from "../../../runtime/projection";
import { parseSecretsConfig, type SecretPolicy } from "../../../runtime/secret-patterns";
import { readOptions } from "../../options";
import { ensureUnambiguousCompanion } from "../shared/companion-selection";
import { reportCapabilityDisabled } from "./delivery/environment";
import { commandOutput } from "./delivery/output";

export interface ApplyContextCommandDeps {
  cwd?: () => string;
  ensureUnambiguousCompanion?: (cwd: string) => Promise<string | undefined>;
  resolveContext?: (cwd: string) => Promise<LaunchContext>;
  loadCapabilities?: (context: LaunchContext) => Promise<CapabilityConfig[]>;
  loadSecretPolicy?: (context: LaunchContext) => Promise<SecretPolicy>;
  run?: RunOpenSpec;
  producer?: () => Record<string, unknown>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

const OPENSPEC_TIMEOUT_MS = 60_000;

const COLLECTION_ATTEMPTS = 3;

async function defaultLoadCapabilities(context: LaunchContext): Promise<CapabilityConfig[]> {
  return (await context.configStore.load()).capabilities ?? [];
}

async function defaultLoadSecretPolicy(context: LaunchContext): Promise<SecretPolicy> {
  const config = (await context.configStore.load()) as { secrets?: unknown };
  return parseSecretsConfig(config.secrets);
}

function isUnder(child: string, root: string): boolean {
  const relative = path.relative(root, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function physical(dir: string): Promise<string> {
  return fs.realpath(dir).catch(() => path.resolve(dir));
}

/**
 * The directory the wrapped `openspec instructions` runs in: the Working Repository
 * root when the caller is inside it, outside the companion, and the root carries
 * Mate's store pointer; otherwise the companion.
 */
export async function wrappedOpenSpecCwd(
  companionPath: string,
  repoPath: string | undefined,
  cwd: string,
): Promise<{ cwd: string; notice?: string }> {
  if (!repoPath) return { cwd: companionPath };
  const repoRoot = await physical(repoPath);
  const here = await physical(cwd);
  const companionRoot = await physical(companionPath);
  if (!isUnder(here, repoRoot) || isUnder(here, companionRoot)) return { cwd: companionPath };
  const pointer = path.join(repoRoot, "openspec", "config.yaml");
  const first = await fs
    .readFile(pointer, "utf8")
    .then((text) => text.split("\n")[0])
    .catch(() => undefined);
  if (first !== undefined) {
    return first === generatedHeader() ? { cwd: repoRoot } : { cwd: companionPath };
  }
  const hasYml = await fs
    .access(path.join(repoRoot, "openspec", "config.yml"))
    .then(() => true)
    .catch(() => false);
  if (hasYml) return { cwd: companionPath };
  return {
    cwd: companionPath,
    notice: `openspec: no OpenSpec store pointer in ${repoRoot}, so edits are scoped to the companion — run \`mate wrap\` to enable Working Repository edit roots`,
  };
}

function failureDetail(stdout: string, stderr: string): string {
  return (stderr.trim() || stdout.trim()).split("\n").slice(-3).join("; ");
}

function jsonObjectAfterLeadingText(text: string): string {
  return text.slice(Math.max(0, text.indexOf("{")));
}

function parsePayload(stdout: string): ApplyPayload | undefined {
  const text = stdout.trim();
  const candidates = [text, jsonObjectAfterLeadingText(text)];
  for (const candidate of candidates) {
    try {
      const value: unknown = JSON.parse(candidate);
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        return value as ApplyPayload;
      }
      return undefined;
    } catch {}
  }
  return undefined;
}

function sameHashes(a: FingerprintResult, b: FingerprintResult): boolean {
  if (!a.ok || !b.ok) return false;
  return JSON.stringify(a.raw) === JSON.stringify(b.raw);
}

interface UpstreamFailure {
  ok: false;
  failure: string;
}

type Upstream = { ok: true; payload: ApplyPayload } | UpstreamFailure;

function upstreamFailure(failure: string): UpstreamFailure {
  return { ok: false, failure };
}

interface Collected {
  ok: true;
  payload: ApplyPayload;
  digest: string | null;
  limitation?: string;
}

type Collection = Collected | UpstreamFailure;

type Fingerprinting =
  | { kind: "stable"; digest: string }
  | { kind: "changing"; limitation: string }
  | { kind: "unavailable"; limitation: string };

function isTaskStateRace(reason: string): boolean {
  return reason.includes("state differs");
}

function limitationUnlessSentInFull(payload: ApplyPayload, reason: string): string | undefined {
  return fullReason(payload) === null ? reason : undefined;
}

async function fingerprintTwice(
  payload: ApplyPayload,
  identity: DigestIdentity,
  options: FingerprintOptions,
): Promise<Fingerprinting> {
  const first = await fingerprintArtifacts(payload, options);
  if (!first.ok) {
    const kind = isTaskStateRace(first.reason) ? "changing" : "unavailable";
    return { kind, limitation: first.reason };
  }
  const second = await fingerprintArtifacts(payload, options);
  if (!sameHashes(first, second)) {
    return { kind: "changing", limitation: "context changed while it was collected" };
  }
  return { kind: "stable", digest: computeDigest(identity, payload, first.fingerprints) };
}

async function collect(
  fetchPayload: () => Promise<Upstream>,
  identity: DigestIdentity,
  options: FingerprintOptions,
): Promise<Collection> {
  for (let attempt = 1; ; attempt++) {
    const upstream = await fetchPayload();
    if (!upstream.ok) return upstream;
    const { payload } = upstream;
    const shape = compactableTasks(payload);
    if (!shape.ok) {
      const limitation = limitationUnlessSentInFull(payload, shape.reason);
      return { ok: true, payload, digest: null, limitation };
    }
    const fingerprinting = await fingerprintTwice(payload, identity, options);
    if (fingerprinting.kind === "stable") {
      return { ok: true, payload, digest: fingerprinting.digest };
    }
    if (fingerprinting.kind === "unavailable" || attempt === COLLECTION_ATTEMPTS) {
      return { ok: true, payload, digest: null, limitation: fingerprinting.limitation };
    }
  }
}

/**
 * @command mate artifact apply-context <change>
 * @description Fetches fresh `openspec instructions apply --json` for a change, resolved as
 * the wrapped `openspec` resolves it, and wraps it in a versioned envelope for Mate's opt-in
 * compact apply transport. Without a matching `--since` it emits the full upstream payload
 * with a baseline `digest`; with one it emits only `state`, `progress`, and every ordered
 * task `{id, done}`. Warnings, a blocked state, missing artifacts, and any change to the
 * static payload, referenced artifacts, edit context, or OpenSpec version force a full
 * envelope. Read-only: no writes, no forge or network access, no initialization.
 * @flags
 * - `--json` — required; emit the envelope as JSON.
 * - `--since <digest>` — the digest of a full envelope still held in full by the caller.
 * @remarks Prints `{"ok":true,"capability":"openspec","enabled":false}` and exits 0 without the
 * openspec capability. Upstream failures,
 * timeouts, and malformed output exit non-zero; nothing is cached
 * or inferred. A full envelope with `digest: null` names its `limitation`, such as an
 * unreadable context file or an ambiguous task location.
 */
export async function runArtifactApplyContextCommand(
  argv: string[],
  deps: ApplyContextCommandDeps = {},
): Promise<void> {
  const { emitOut, emitErr, warn, error } = commandOutput(deps);
  const options = readOptions("artifact apply-context", argv);
  const [change] = options.args;
  if (change === undefined) {
    error("mate: artifact apply-context requires one change name.");
    process.exitCode = 1;
    return;
  }
  if (!options.has("--json")) {
    error("mate: artifact apply-context requires --json.");
    process.exitCode = 1;
    return;
  }
  const since = options.value("--since");

  const cwd = (deps.cwd ?? (() => process.cwd()))();
  const unresolved = await (deps.ensureUnambiguousCompanion ?? ensureUnambiguousCompanion)(cwd);
  if (unresolved) {
    error(unresolved);
    process.exitCode = 1;
    return;
  }
  let context: LaunchContext;
  try {
    context = await (deps.resolveContext ?? ((dir: string) => resolveForCapability(dir)))(cwd);
  } catch (err) {
    if (err instanceof WorkingRepoRequiredError) {
      error(err.message);
      process.exitCode = 1;
      return;
    }
    throw err;
  }
  const capabilities = await (deps.loadCapabilities ?? defaultLoadCapabilities)(context);
  if (!hasOpenspecCapability(capabilities))
    return reportCapabilityDisabled(true, emitOut, "openspec");

  const repoPath = context.repository?.path ?? process.env.MATE_REPO_PATH;
  const target = await wrappedOpenSpecCwd(context.companionPath, repoPath, cwd);
  if (target.notice) emitErr(target.notice);
  const run = deps.run ?? runOpenSpec;
  const args = ["instructions", "apply", "--change", change, "--json"];

  const fetchPayload = async (): Promise<Upstream> => {
    const output = await run(args, { cwd: target.cwd, timeout: OPENSPEC_TIMEOUT_MS });
    if (output.missing) return upstreamFailure(`mate: ${output.stderr}`);
    if (output.code === null)
      return upstreamFailure("mate: openspec instructions apply timed out.");
    if (output.code !== 0) {
      const detail = failureDetail(output.stdout, output.stderr);
      return upstreamFailure(
        `mate: openspec instructions apply failed (exit code ${output.code})${detail ? `: ${detail}` : ""}`,
      );
    }
    const payload = parsePayload(output.stdout);
    if (payload === undefined) {
      return upstreamFailure("mate: openspec instructions apply returned malformed JSON.");
    }
    return { ok: true, payload };
  };

  const producer = (
    deps.producer ??
    (() => {
      const location = locateOpenSpec();
      return { openspec: "missing" in location ? null : (location.version ?? null) };
    })
  )();
  const identity: DigestIdentity = {
    producer,
    editContext: {
      change,
      cwd: await physical(target.cwd),
      companion: await physical(context.companionPath),
      repository: repoPath ? await physical(repoPath) : null,
    },
  };
  const secretPolicy = await (deps.loadSecretPolicy ?? defaultLoadSecretPolicy)(context);
  const allowedRoots = [context.companionPath, ...(repoPath ? [repoPath] : [])];

  const collected = await collect(fetchPayload, identity, { allowedRoots, secretPolicy });
  if (!collected.ok) {
    error(collected.failure);
    process.exitCode = 1;
    return;
  }
  const { payload, digest, limitation } = collected;

  if (since !== undefined && !isWellFormedDigest(since)) {
    warn("--since is not a well-formed digest; sending the full context.");
  }
  const envelope = encodeApplyContext({
    payload,
    digest,
    limitation,
    ...(since !== undefined && isWellFormedDigest(since) ? { since } : {}),
  });
  if (envelope.mode === "full" && envelope.limitation) {
    warn(`compact updates are unavailable: ${envelope.limitation}`);
  }
  emitOut(JSON.stringify(envelope));
}
