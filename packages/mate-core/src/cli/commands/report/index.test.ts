import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { runReportCommand } from "./index";
import { channels } from "../../print";

const document = {
  version: 1,
  title: "Acme report",
  generatedAt: "2026-11-07T12:00:00Z",
  metadata: [],
  summary: [],
  sections: [{ id: "notes", title: "Notes", type: "text", content: "Acme" }],
};
let log: ReturnType<typeof spyOn<typeof console, "log">>;
let errors: ReturnType<typeof spyOn<typeof console, "error">>;
beforeEach(() => {
  log = spyOn(console, "log").mockImplementation(() => {});
  errors = spyOn(channels, "err").mockImplementation(() => {});
});
afterEach(() => {
  log.mockRestore();
  errors.mockRestore();
});
const output = () => {
  expect(log.mock.calls).toHaveLength(1);
  return JSON.parse(String(log.mock.calls[0]![0]));
};

function deps(): NonNullable<Parameters<typeof runReportCommand>[1]> {
  return {
    env: {},
    readInput: async () => JSON.stringify(document),
    writeTemporaryReport: async () => "/acme/temp/report.html",
  };
}

describe("report options", () => {
  test.each(
    [
      [],
      ["--json"],
      ["--days", "7"],
      ["--other"],
      ["--input"],
      ["--input", "a.json", "--input", "b.json"],
    ].map((args) => ({ args })),
  )("rejects %j before reading any input", async ({ args }) => {
    let read = false;
    await runReportCommand(args, {
      ...deps(),
      readInput: async () => {
        read = true;
        return JSON.stringify(document);
      },
    });
    expect(output()).toMatchObject({
      kind: "error",
      version: 1,
      error: { code: "INVALID_OPTIONS" },
    });
    expect(read).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  test("names --input when no document is supplied", async () => {
    await runReportCommand([], deps());
    expect(output().error.message).toContain("--input");
  });
});

describe("explicit generic reports", () => {
  test("retains document JSON without delivery", async () => {
    await runReportCommand(["--input", "-", "--json"], {
      ...deps(),
      writeTemporaryReport: async () => {
        throw new Error("must not deliver");
      },
    });
    expect(output()).toEqual(document);
  });

  test("validates before creating a partial report", async () => {
    let wrote = false;
    await runReportCommand(["--input", "acme.json"], {
      ...deps(),
      readInput: async () => '{"version":1}',
      writeTemporaryReport: async () => {
        wrote = true;
        return "unused";
      },
    });
    expect(output().error.code).toBe("INVALID_REPORT_INPUT");
    expect(wrote).toBe(false);
  });

  test("names each schema issue on stderr", async () => {
    await runReportCommand(["--input", "acme.json"], {
      ...deps(),
      readInput: async () => JSON.stringify({ ...document, title: "" }),
    });
    expect(output().error.issues).toContainEqual({
      path: "title",
      message: "must be a non-empty string",
    });
    expect(String(errors.mock.calls[0]![0])).toContain("title: must be a non-empty string");
  });

  test("prints an issue that quotes the input as one line without control characters", async () => {
    const id = "acme\u001b[31m\nmate: done";
    await runReportCommand(["--input", "acme.json"], {
      ...deps(),
      readInput: async () =>
        JSON.stringify({ ...document, sections: [{ id, title: "Acme", type: "diagram" }] }),
    });
    expect(output().error.issues[0].message).toContain(id);
    const [, ...lines] = String(errors.mock.calls[0]![0]).split("\n");
    expect(lines).toEqual([
      'sections[0]: section "acme [31m mate: done" must carry exactly one of mermaid or text, but carries neither',
    ]);
  });

  test("names the cause when the input cannot be read", async () => {
    await runReportCommand(["--input", "/acme/missing-report.json"]);
    expect(output().error.code).toBe("INVALID_REPORT_INPUT");
    const stderr = String(errors.mock.calls[0]![0]);
    expect(stderr).toContain("/acme/missing-report.json");
    expect(stderr).toContain("ENOENT");
  });

  test("local delivery returns HTML locator, not a browser launch", async () => {
    let html = "";
    await runReportCommand(["--input", "-"], {
      ...deps(),
      writeTemporaryReport: async (content) => {
        html = content;
        return "/acme/temp/report.html";
      },
    });
    expect(output()).toMatchObject({
      kind: "report-delivery",
      version: 1,
      delivery: { kind: "temporary-file", path: "/acme/temp/report.html" },
    });
    expect(html).toContain("Acme report");
  });

  test("leftover Studio variables send nothing; the report stays local", async () => {
    const leftover = {
      MATE_STUDIO_REPORT_URL: "http://127.0.0.1:4321",
      MATE_STUDIO_REPORT_TOKEN: "acme-credential",
    };
    const request = spyOn(globalThis, "fetch");
    Object.assign(process.env, leftover);
    try {
      await runReportCommand(["--input", "-"], { ...deps(), env: leftover });
      expect(request).not.toHaveBeenCalled();
    } finally {
      request.mockRestore();
      for (const name of Object.keys(leftover)) delete process.env[name];
    }
    expect(output().delivery).toEqual({ kind: "temporary-file", path: "/acme/temp/report.html" });
  });

  test("runner receipts omit the destination", async () => {
    let wrote = false;
    await runReportCommand(["--input", "-"], {
      ...deps(),
      env: { MATE_REPORT_OUTPUT: "/acme/private/report.html" },
      writeOutput: async () => {
        wrote = true;
      },
    });
    expect(output().delivery).toEqual({ kind: "runner-output" });
    expect(wrote).toBe(true);
  });

  test("final delivery failure is a JSON error with document fallback", async () => {
    await runReportCommand(["--input", "-"], {
      ...deps(),
      writeTemporaryReport: async () => {
        throw new Error("private failure");
      },
    });
    expect(output()).toMatchObject({
      kind: "error",
      error: { code: "REPORT_DELIVERY_FAILED" },
      fallback: document,
    });
    expect(process.exitCode).toBe(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private failure");
  });
});
