import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { OptionError, type Options, readOptions } from "../../options";
import { print } from "../../print";
import { errorMessage } from "../../../runtime/error-message";
import { inboxText } from "../../../runtime/pending-records";
import { parseReportDocument, ReportValidationError } from "./contract";
import { publishReportToStudio, writeTemporaryReport } from "./delivery";
import { renderHTML, renderJSON } from "./renderer";
import type { ReportDocument } from "./types";

type ReportErrorCode = "INVALID_OPTIONS" | "INVALID_REPORT_INPUT" | "REPORT_DELIVERY_FAILED";

class ReportError extends Error {
  constructor(
    readonly code: ReportErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ReportError";
  }
}

interface ReportOptions {
  input: string;
  json: boolean;
}

interface ReportCommandDeps {
  writeTemporaryReport?: typeof writeTemporaryReport;
  publishReportToStudio?: typeof publishReportToStudio;
  readInput?: (input: string) => Promise<string>;
  writeOutput?: (output: string, html: string) => Promise<void>;
  env?: NodeJS.ProcessEnv;
}

interface ReportDeliveryReceipt {
  kind: "report-delivery";
  version: 1;
  title: string;
  delivery:
    | { kind: "studio"; id: string; url?: string; surface?: "reports" }
    | { kind: "runner-output" }
    | { kind: "temporary-file"; path: string };
  warnings: string[];
}

function parseOptions(argv: string[]): ReportOptions {
  const options = readReportOptions(argv);
  const [input, ...repeated] = options.values("--input");
  if (input === undefined)
    throw new ReportError("INVALID_OPTIONS", "report needs --input <file|->");
  if (repeated.length > 0)
    throw new ReportError("INVALID_OPTIONS", "--input may only be supplied once");
  return { input, json: options.has("--json") };
}

function readReportOptions(argv: string[]): Options {
  try {
    return readOptions("report", argv);
  } catch (error) {
    if (!(error instanceof OptionError)) throw error;
    throw new ReportError("INVALID_OPTIONS", error.message);
  }
}

async function readStructuredInput(input: string): Promise<string> {
  if (input !== "-") return readFile(input, "utf8");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 16 * 1024 * 1024) throw new Error("stdin exceeds the 16 MiB limit");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function fail(
  error: ReportError,
  {
    fallback,
    issues,
    detail,
  }: { fallback?: ReportDocument; issues?: unknown; detail?: string } = {},
): void {
  const envelope = {
    kind: "error",
    version: 1,
    error: { code: error.code, message: error.message, ...(issues ? { issues } : {}) },
    ...(fallback ? { fallback } : {}),
  };
  print.error(error.message, detail);
  process.exitCode = 1;
  print.info(JSON.stringify(envelope));
}

const isLocalHost = (host: string) =>
  ["localhost", "0.0.0.0", "[::]", "[::1]"].includes(host) ||
  host.endsWith(".localhost") ||
  /^127\.\d+\.\d+\.\d+$/.test(host);

function publicStudioUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !isLocalHost(url.hostname)
    )
      return url.href;
  } catch {}
  return undefined;
}

function receipt(
  title: string,
  delivery: ReportDeliveryReceipt["delivery"],
  warnings: string[],
): ReportDeliveryReceipt {
  return { kind: "report-delivery", version: 1, title, delivery, warnings };
}

async function deliverReport(
  document: ReportDocument,
  deps: ReportCommandDeps,
): Promise<ReportDeliveryReceipt> {
  const html = renderHTML(document);
  const warnings: string[] = [];
  try {
    const hosted = await (deps.publishReportToStudio ?? publishReportToStudio)(
      document.title,
      html,
    );
    if (hosted) {
      const publicUrl = hosted.url ? publicStudioUrl(hosted.url) : undefined;
      return receipt(
        document.title,
        {
          kind: "studio",
          id: hosted.id,
          ...(publicUrl ? { url: publicUrl } : { surface: "reports" }),
        },
        warnings,
      );
    }
  } catch {
    warnings.push("Studio hosting was unavailable; report delivered locally");
  }
  const output = (deps.env ?? process.env).MATE_REPORT_OUTPUT;
  if (output) {
    const write =
      deps.writeOutput ??
      (async (file: string, content: string) => {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content, "utf8");
      });
    await write(output, html);
    return receipt(document.title, { kind: "runner-output" }, warnings);
  }
  const file = await (deps.writeTemporaryReport ?? writeTemporaryReport)(html);
  return receipt(document.title, { kind: "temporary-file", path: file }, warnings);
}

/**
 * @command mate report --input FILE|- [--json]
 * @description Prints a supplied report's delivery receipt. Never opens a browser.
 */
export async function runReportCommand(
  argv: string[] = [],
  deps: ReportCommandDeps = {},
): Promise<void> {
  let options: ReportOptions;
  try {
    options = parseOptions(argv);
  } catch (error) {
    fail(error as ReportError);
    return;
  }

  let raw: string;
  try {
    raw = await (deps.readInput ?? readStructuredInput)(options.input);
  } catch (error) {
    const source = options.input === "-" ? "stdin" : options.input;
    fail(new ReportError("INVALID_REPORT_INPUT", `Unable to read report input from ${source}`), {
      detail: errorMessage(error),
    });
    return;
  }
  let document: ReportDocument;
  try {
    document = parseReportDocument(raw);
  } catch (error) {
    const issues = error instanceof ReportValidationError ? error.issues : undefined;
    fail(new ReportError("INVALID_REPORT_INPUT", "Invalid report input"), {
      issues,
      detail: issues?.map((issue) => inboxText(`${issue.path}: ${issue.message}`)).join("\n"),
    });
    return;
  }
  if (options.json) {
    print.info(renderJSON(document));
    return;
  }
  try {
    print.info(JSON.stringify(await deliverReport(document, deps)));
  } catch {
    fail(new ReportError("REPORT_DELIVERY_FAILED", "Unable to deliver the report"), {
      fallback: document,
    });
  }
}
