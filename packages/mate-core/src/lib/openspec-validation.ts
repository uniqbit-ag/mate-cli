/** Severity of one `openspec validate` issue. */
export type IssueLevel = "ERROR" | "WARNING" | "INFO";

/** `strict` fails on ERROR and WARNING, `lenient` on ERROR only; INFO fails neither. */
export type ValidationMode = "strict" | "lenient";

export interface OpenSpecValidationIssue {
  level?: IssueLevel;
  path?: string;
  message?: string;
}

export interface OpenSpecValidationItem {
  id?: string;
  type?: string;
  valid?: boolean;
  issues?: OpenSpecValidationIssue[];
}

/** `openspec validate --json` output. */
export interface OpenSpecValidationReport {
  items?: OpenSpecValidationItem[];
  status?: Array<{ severity?: string; message?: string }>;
}

/** `openspec validate --json` output, or null when it is not that JSON. */
export function parseValidationReport(stdout: string): OpenSpecValidationReport | null {
  try {
    return JSON.parse(stdout) as OpenSpecValidationReport;
  } catch {
    return null;
  }
}

/** The issues of `item` that fail it in `mode`. */
export function failingIssues(
  item: OpenSpecValidationItem,
  mode: ValidationMode,
): OpenSpecValidationIssue[] {
  return (item.issues ?? []).filter(
    (issue) => issue.level === "ERROR" || (mode === "strict" && issue.level === "WARNING"),
  );
}
