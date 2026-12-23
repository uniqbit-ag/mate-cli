import { type Dirent, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { errnoCode } from "../../runtime/errno";
import { errorMessage } from "../../runtime/error-message";
import { companionHasOpenSpec } from "../../runtime/policy";
import {
  BUILTIN_ARTIFACT_TYPE,
  checkNamedPath,
  declaredMode,
  DEFAULT_PATH,
  DELIVERY_MODE,
  inspectWorkflows,
  NAME,
  namedPathFile,
  parseDeclaration,
  pathEntries,
  Problems,
  unparsable,
  WORKFLOW_FILE,
  WORKFLOWS_DIR,
  withWarnings,
  type InvalidWorkflowFile,
  type Workflow,
  type WorkflowProblem,
} from "../workflow/declaration";
import { parseWorkspaceWorkflow, WORKSPACE_MODE } from "./declaration";
import { entryOf, type WorkflowEntry } from "./entry";

/** What a companion offers: every usable workflow, and every unusable workflow file once. */
export interface WorkflowCatalog {
  /** The Delivery Paths, the default one first, then the workspace workflows by id. */
  workflows: WorkflowEntry[];
  /** Sorted by file. */
  invalid: InvalidWorkflowFile[];
}

export type WorkflowTextVerdict =
  | { ok: true; workflow: WorkflowEntry }
  | { ok: false; problems: WorkflowProblem[] };

const LINKED = "is a symbolic link; no workflow is read through one";
const UNKNOWN_MODE: WorkflowProblem = {
  path: "mode",
  message: "`mode` is `workspace` or `delivery`",
};

const wholeFile = (message: string): WorkflowProblem[] => [{ path: "", message }];

const inCompanion = (companionPath: string, relative: string): string =>
  path.join(companionPath, ...relative.split("/"));

/**
 * `problem` without text of the file: a YAML error quotes the line it is about, and a problem with a
 * built-in hook quotes the hook.
 */
function withoutFileText({ path: at, message }: WorkflowProblem): WorkflowProblem {
  if (/\.(?:check|apply|validate)\.builtin$/.test(at)) {
    return { path: at, message: "names no built-in hook of mate" };
  }
  const position = / at line \d+, column \d+/.exec(message);
  if (at !== "" || !position) return { path: at, message };
  const reason = message.slice(0, position.index).replace(/: ".*$/s, "");
  return { path: at, message: `${reason}${position[0]}` };
}

/** `workspace` files to parse, files with a problem of their own, and the rest, which mate reads. */
type FolderFile = { file: string; id: string } & (
  | { kind: "workspace"; bytes: Buffer }
  | { kind: "path" }
  | { kind: "invalid"; problems: WorkflowProblem[] }
);

/** Why a `.yml` file whose `mode` is not `workspace` is no workflow. */
function unreadByMate(text: string): WorkflowProblem[] {
  const problems = new Problems();
  try {
    if (declaredMode(text) === null && parseDeclaration(text, problems) === null) {
      return problems.list;
    }
  } catch (error) {
    return wholeFile(unparsable(error));
  }
  return wholeFile("mate reads a Delivery Path only from a file that ends in `.yaml`");
}

function classify(absolute: string, file: string, linked: boolean): FolderFile {
  const extension = path.posix.extname(file);
  const id = path.posix.basename(file, extension);
  const invalid = (problems: WorkflowProblem[]): FolderFile => ({
    file,
    id,
    kind: "invalid",
    problems,
  });
  if (linked) return invalid(wholeFile(LINKED));
  const byMate = extension === ".yaml";
  let bytes: Buffer;
  try {
    bytes = readFileSync(absolute);
  } catch (error) {
    return byMate ? { file, id, kind: "path" } : invalid(wholeFile(errorMessage(error)));
  }
  const text = bytes.toString("utf8");
  const mode = declaredMode(text)?.mode;
  if (mode === undefined || mode === DELIVERY_MODE) {
    return byMate ? { file, id, kind: "path" } : invalid(unreadByMate(text));
  }
  return mode === WORKSPACE_MODE ? { file, id, kind: "workspace", bytes } : invalid([UNKNOWN_MODE]);
}

function parseBytes(bytes: Buffer, file: string, openspec: boolean) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { problems: wholeFile("is not UTF-8 text") };
  }
  return parseWorkspaceWorkflow(text, file, openspec);
}

/** The workflow files of the companion's folder, `.yaml` before `.yml`. */
function readFolder(companionPath: string): {
  files: FolderFile[];
  problems: WorkflowProblem[];
} {
  const folder = inCompanion(companionPath, WORKFLOWS_DIR);
  let entries: Dirent[];
  try {
    if (lstatSync(folder).isSymbolicLink()) return { files: [], problems: wholeFile(LINKED) };
    entries = readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { files: [], problems: [] };
    return { files: [], problems: wholeFile(errorMessage(error)) };
  }
  const files = entries
    .filter((entry) => /\.ya?ml$/.test(entry.name) && (entry.isFile() || entry.isSymbolicLink()))
    .map((entry) =>
      classify(
        path.join(folder, entry.name),
        `${WORKFLOWS_DIR}/${entry.name}`,
        entry.isSymbolicLink(),
      ),
    )
    .toSorted((a, b) => (a.file < b.file ? -1 : 1));
  return { files, problems: [] };
}

function declaresDefaultPath(companionPath: string): boolean {
  try {
    statSync(inCompanion(companionPath, WORKFLOW_FILE));
    return true;
  } catch (error) {
    return errnoCode(error) !== "ENOENT";
  }
}

/** The default path's id beside the named paths `named`; undefined without a default path. */
function defaultPathId(
  companionPath: string,
  openspec: boolean,
  named: ReadonlySet<string>,
): string | undefined {
  if (declaresDefaultPath(companionPath)) return DEFAULT_PATH;
  if (!openspec) return undefined;
  return named.has(BUILTIN_ARTIFACT_TYPE) ? DEFAULT_PATH : BUILTIN_ARTIFACT_TYPE;
}

const takenId = (id: string): WorkflowProblem => ({
  path: "id",
  message: `the id \`${id}\` belongs to a Delivery Path of this companion; give the file another name`,
});

const problemsOf = (parsed: ReturnType<typeof parseWorkspaceWorkflow>): WorkflowProblem[] =>
  "problems" in parsed ? parsed.problems : [];

/**
 * Reads every workflow of the companion. A file that cannot be used never hides another one, except
 * that one unusable file of mate's own takes all Delivery Paths with it, as in mate's commands.
 */
export async function loadWorkflowCatalog(companionPath: string): Promise<WorkflowCatalog> {
  const openspec = companionHasOpenSpec(companionPath);
  const { files, problems: folderProblems } = readFolder(companionPath);
  const { verdict, invalid: unusablePaths } = await inspectWorkflows(companionPath);

  const invalid = new Map(unusablePaths.map(({ file, problems }) => [file, problems]));
  if (folderProblems.length > 0) invalid.set(WORKFLOWS_DIR, folderProblems);

  const named = new Set(files.filter((file) => file.kind === "path").map((file) => file.id));
  if (verdict.ok) for (const name of verdict.paths?.named.keys() ?? []) named.add(name);
  const defaultId = defaultPathId(companionPath, openspec, named);
  const taken = new Set(defaultId === undefined ? named : [...named, defaultId]);

  const workspace: Workflow[] = [];
  const claimed = new Set<string>();
  for (const file of files) {
    if (file.kind === "path") continue;
    if (file.kind === "invalid") {
      invalid.set(file.file, file.problems);
      continue;
    }
    const parsed = parseBytes(file.bytes, file.file, openspec);
    const problems = [...problemsOf(parsed)];
    if (taken.has(file.id)) {
      problems.unshift(takenId(file.id));
    } else if (claimed.has(file.id)) {
      problems.unshift({ path: "id", message: `\`${file.id}.yaml\` already has this id` });
    }
    claimed.add(file.id);
    if ("workflow" in parsed && problems.length === 0) workspace.push(parsed.workflow);
    else invalid.set(file.file, problems);
  }

  const paths = verdict.ok && verdict.paths ? pathEntries(verdict.paths) : [];
  const warned = await Promise.all(
    workspace.map((workflow) => withWarnings(companionPath, workflow)),
  );
  return {
    workflows: [
      ...paths.map(({ name, workflow }) =>
        entryOf(workflow, name === DEFAULT_PATH ? (defaultId ?? name) : name, DELIVERY_MODE),
      ),
      ...warned.map((workflow) =>
        entryOf(
          workflow,
          path.posix.basename(workflow.file!, path.posix.extname(workflow.file!)),
          WORKSPACE_MODE,
        ),
      ),
    ],
    invalid: [...invalid]
      .map(([file, problems]) => ({ file, problems: problems.map(withoutFileText) }))
      .toSorted((a, b) => (a.file < b.file ? -1 : 1)),
  };
}

const refused = (problems: WorkflowProblem[]): WorkflowTextVerdict => ({
  ok: false,
  problems: problems.map(withoutFileText),
});

/**
 * Checks `text` as if it stood in the companion as the `.yaml` file `id`, in place of such a file
 * that is there now; writes nothing. Without `companionPath` the workflow counts as one of a
 * companion with no openspec capability, artifact type or other workflow.
 */
export async function checkWorkflowText(
  id: string,
  text: string,
  options: { companionPath?: string } = {},
): Promise<WorkflowTextVerdict> {
  const { companionPath } = options;
  if (!NAME.test(id)) {
    return refused([
      { path: "id", message: "a workflow id uses lower-case letters, digits and hyphens" },
    ]);
  }
  const mode = declaredMode(text)?.mode;
  if (mode === undefined || mode === DELIVERY_MODE) {
    const judged = await checkNamedPath(id, text, companionPath);
    return "workflow" in judged
      ? { ok: true, workflow: entryOf(judged.workflow, id, DELIVERY_MODE) }
      : refused(judged.problems);
  }
  if (mode !== WORKSPACE_MODE) return refused([UNKNOWN_MODE]);

  const openspec = companionPath !== undefined && companionHasOpenSpec(companionPath);
  const parsed = parseWorkspaceWorkflow(text, namedPathFile(id), openspec);
  const problems = [...problemsOf(parsed)];
  if (companionPath !== undefined) {
    const folder = readFolder(companionPath);
    if (folder.problems.length > 0) return refused(folder.problems);
    const others = folder.files.filter((file) => file.id !== id);
    const named = new Set(others.filter((file) => file.kind === "path").map((file) => file.id));
    if (defaultPathId(companionPath, openspec, named) === id) problems.unshift(takenId(id));
  }
  if (!("workflow" in parsed) || problems.length > 0) return refused(problems);
  const workflow =
    companionPath === undefined
      ? parsed.workflow
      : await withWarnings(companionPath, parsed.workflow);
  return { ok: true, workflow: entryOf(workflow, id, WORKSPACE_MODE) };
}
