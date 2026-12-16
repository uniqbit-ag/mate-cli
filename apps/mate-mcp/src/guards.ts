import { constants as fsConstants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import {
  describeSecretFindings,
  isSecretFile,
  resolveSecretPolicy,
  scanContent,
  type SecretPolicy,
} from "@uniqbit/mate-core/mcp-host";

/**
 * Guarded file access for `mate-mcp serve`: every path is confined to its
 * root, secret files are refused whatever the companion's opt-out says, and
 * content is scanned before it leaves. Nothing here writes.
 */

export const MAX_FILE_BYTES = 1024 * 1024;
/** Largest answer a tool that joins several files returns; files past it are named, not read out. */
export const MAX_ANSWER_BYTES = 2 * MAX_FILE_BYTES;

/** A refusal the client sees as a tool error; its message names the path at fault. */
export class ToolRefusal extends Error {}

/**
 * The companion's secret policy with its `guardrails` flag ignored: a server
 * hands files to other clients, so the opt-out for one's own sessions does not
 * apply. The deny list stays the defaults plus the companion's patterns.
 */
export function secretPolicyOf(companionRoot: string): SecretPolicy {
  return resolveSecretPolicy(companionRoot);
}

/** A repository-relative `/`-separated path; refuses an absolute path, `..` and empty input. */
export function normalizeRelative(relPath: string): string {
  const raw = relPath.trim().replaceAll("\\", "/");
  if (raw === "" || raw.startsWith("/") || /^[a-z]:/i.test(raw)) {
    throw new ToolRefusal(`${relPath}: refused, the path must be relative to the root`);
  }
  const segments = raw.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) {
    throw new ToolRefusal(`${relPath}: refused, the path must not contain ..`);
  }
  if (segments.length === 0) {
    throw new ToolRefusal(`${relPath}: refused, the path names the root itself`);
  }
  return segments.join("/");
}

export interface Confined {
  /** The normalized path as asked. */
  relative: string;
  /** Where it really is, symlinks resolved. */
  real: string;
  /** `real`, relative to the root. */
  realRelative: string;
}

/** Resolves `relPath` inside `root` (a real path); refuses a path that leaves it, also through a symlink. */
export async function confine(root: string, relPath: string): Promise<Confined> {
  const relative = normalizeRelative(relPath);
  const joined = path.join(root, relative);
  let real: string;
  try {
    real = await fs.realpath(joined);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ToolRefusal(`${relative}: not found`);
    }
    throw new ToolRefusal(`${relative}: cannot be read`);
  }
  const realRelative = path.relative(root, real);
  if (realRelative === "" || leavesRoot(realRelative)) {
    throw new ToolRefusal(`${relative}: refused, the path resolves outside the root`);
  }
  return { relative, real, realRelative: realRelative.split(path.sep).join("/") };
}

/** True when a `path.relative` result climbs out of its base. */
export function leavesRoot(relative: string): boolean {
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

/** True when `relative` lies under one of `areas`, or there are none. */
export function withinAreas(relative: string, areas: readonly string[] | undefined): boolean {
  if (!areas) return true;
  return areas.some((area) => relative === area || relative.startsWith(`${area}/`));
}

export function refuseSecretPath(relative: string, policy: SecretPolicy): void {
  if (isSecretFile(relative, policy, { windows: false })) {
    throw new ToolRefusal(`${relative}: refused, a secret file`);
  }
}

/** The scan's findings in `content`. A scan engine failure refuses: the check fails closed. */
export async function findSecrets(relative: string, content: string) {
  try {
    return await scanContent(relative, content);
  } catch {
    throw new ToolRefusal(`${relative}: refused, the secret scan could not run`);
  }
}

/** Scans `content` and refuses it on a finding, naming the file, line and rule, never the value. */
export async function refuseSecretContent(relative: string, content: string): Promise<void> {
  const findings = await findSecrets(relative, content);
  if (findings.length > 0) {
    throw new ToolRefusal(
      `refused, the secret scan found a secret: ${describeSecretFindings(findings).join(", ")}`,
    );
  }
}

/** Reads a confined text file: secret paths, files over 1 MiB and binary files are refused. */
export async function readConfinedText(
  root: string,
  relPath: string,
  policy: SecretPolicy,
): Promise<{ relative: string; content: string }> {
  const confined = await confine(root, relPath);
  refuseSecretPath(confined.relative, policy);
  refuseSecretPath(confined.realRelative, policy);
  return { relative: confined.relative, content: await readConfined(root, confined) };
}

export async function readConfined(root: string, confined: Confined): Promise<string> {
  const { relative } = confined;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(confined.real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    throw new ToolRefusal(`${relative}: cannot be read`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new ToolRefusal(`${relative}: not a file`);
    await refuseSwappedPath(root, confined, stat);
    if (stat.size > MAX_FILE_BYTES) {
      throw new ToolRefusal(`${relative}: refused, larger than the 1 MiB read limit`);
    }
    const buffer = await handle.readFile().catch(() => {
      throw new ToolRefusal(`${relative}: cannot be read`);
    });
    if (buffer.length > MAX_FILE_BYTES) {
      throw new ToolRefusal(`${relative}: refused, larger than the 1 MiB read limit`);
    }
    if (buffer.includes(0)) throw new ToolRefusal(`${relative}: refused, a binary file`);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

async function refuseSwappedPath(root: string, opened: Confined, stat: Stats): Promise<void> {
  const again = await confine(root, opened.relative);
  const current = await fs.stat(again.real).catch(() => null);
  if (again.real !== opened.real || current?.dev !== stat.dev || current?.ino !== stat.ino) {
    throw new ToolRefusal(`${opened.relative}: refused, the file changed while it was read`);
  }
}
/** Splits text into lines; a final newline ends the last line instead of starting another. */
export function linesOf(content: string): string[] {
  if (content === "") return [];
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}
