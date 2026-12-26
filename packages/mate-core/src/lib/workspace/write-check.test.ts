import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { companionFrameworkConfigPath } from "../../runtime/policy";
import { evaluateCompanionWrite, resolveWritePolicy } from "./write-check";

const DEFAULTS = {
  textExtensions: [".md", ".yaml", ".yml", ".json", ".csv", ".txt"],
  binaryExportsDir: "exports",
  binaryExtensions: [".docx", ".xlsx", ".pdf", ".pptx"],
};

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mate-write-check-")));
  tempDirs.push(dir);
  return dir;
}

function companionWith(config?: string): string {
  const companion = makeTempDir();
  if (config !== undefined) {
    const file = companionFrameworkConfigPath(companion);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, config, "utf8");
  }
  return companion;
}

const declaring = (companionPolicy: Record<string, unknown>) =>
  companionWith(JSON.stringify({ writePolicy: { companion: companionPolicy } }));

const check = (companion: string, relativePath: string) =>
  evaluateCompanionWrite({
    companionRoot: companion,
    relativePath,
    policy: resolveWritePolicy(companion),
  });

function refusal(companion: string, relativePath: string): string {
  const verdict = check(companion, relativePath);
  return verdict.ok ? `allowed: ${verdict.targetPath}` : verdict.reason;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("evaluateCompanionWrite", () => {
  test.each([
    ["notes/acme.md", "text", "notes/acme.md"],
    ["notes\\acme.MD", "text", "notes/acme.MD"],
    ["notes/acme.ts", "other", "notes/acme.ts"],
    ["exports/acme.docx", "binary-export", "exports/acme.docx"],
    ["cases/.gitignore", "other", "cases/.gitignore"],
    ["cases/.mate/acme.md", "text", "cases/.mate/acme.md"],
    ["..notes/acme.md", "text", "..notes/acme.md"],
  ] as const)("allows %j and returns its target", (relativePath, kind, expected) => {
    const companion = companionWith();
    expect(check(companion, relativePath)).toEqual({
      ok: true,
      kind,
      targetPath: path.join(companion, ...expected.split("/")),
      relativePath: expected,
    });
  });

  test.each([
    ["", "empty"],
    ["notes/a\0.md", "NUL"],
    ["/notes/acme.md", "absolute"],
    ["\\\\acme\\share\\a.md", "absolute"],
    ["C:\\acme\\a.md", "absolute"],
    ["C:acme.md", "absolute"],
    ["../acme.md", "`..`"],
    ["notes/../../acme.md", "`..`"],
    ["notes\\..\\..\\acme.md", "`..`"],
    ["./acme.md", "`.`"],
    ["notes//acme.md", "empty"],
    ["notes/", "empty"],
    ["notes /acme.md", "dot or a space"],
    ["notes/acme.md.", "dot or a space"],
  ])("refuses the malformed path %j", (relativePath, reason) => {
    expect(refusal(companionWith(), relativePath)).toContain(reason);
  });

  test.each([
    ".git",
    ".git/config",
    ".GIT/config",
    "cases/.git/config",
    "cases\\.Git\\config",
    "GIT~1/config",
    "cases/git~2/config",
    ".git::$INDEX_ALLOCATION/config",
    ".git .:stream/config",
    ".g\u200cit/config",
  ])("refuses %j as inside .git", (relativePath) => {
    expect(refusal(companionWith(), relativePath)).toContain("`.git/`");
  });

  test.each([".git./config", ".git /config", ".mate./config/framework.yaml", ".mate /a.md"])(
    "refuses %j, which Windows reads as a reserved folder",
    (relativePath) => {
      expect(refusal(companionWith(), relativePath)).toContain("dot or a space");
    },
  );

  test.each([
    ".mate",
    ".mate/config/framework.yaml",
    ".Mate/config/framework.yaml",
    "MATE~1/config/framework.yaml",
    ".mate::$INDEX_ALLOCATION/a.md",
  ])("refuses %j as inside .mate", (relativePath) => {
    expect(refusal(companionWith(), relativePath)).toContain("`.mate/`");
  });
});

describe("links inside the companion", () => {
  test("refuses a path through a linked folder that leads outside", () => {
    const companion = companionWith();
    fs.symlinkSync(makeTempDir(), path.join(companion, "notes"));
    expect(refusal(companion, "notes/acme.md")).toContain("outside the companion");
    expect(refusal(companion, "notes/new/deep/acme.md")).toContain("outside the companion");
  });

  test("refuses a link deeper in the path, as the file itself, and one whose target is missing", () => {
    const companion = companionWith();
    const outside = makeTempDir();
    fs.mkdirSync(path.join(companion, "cases"));
    fs.symlinkSync(outside, path.join(companion, "cases", "linked"));
    fs.symlinkSync(path.join(outside, "acme.md"), path.join(companion, "acme.md"));
    fs.symlinkSync(path.join(outside, "missing"), path.join(companion, "dangling"));
    fs.symlinkSync(path.join("..", "..", "missing"), path.join(companion, "cases", "relative"));
    for (const target of [
      "cases/linked/acme.md",
      "acme.md",
      "dangling/acme.md",
      "cases/relative/acme.md",
    ]) {
      expect(refusal(companion, target)).toContain("outside the companion");
    }
  });

  test("refuses a sibling folder whose name extends the companion's", () => {
    const parent = makeTempDir();
    const companion = path.join(parent, "acme");
    fs.mkdirSync(companion);
    fs.mkdirSync(path.join(parent, "acme-app"));
    fs.symlinkSync("../acme-app", path.join(companion, "notes"));
    expect(refusal(companion, "notes/acme.md")).toContain("outside the companion");
  });

  test("refuses a link to the companion itself or into .git or .mate", () => {
    const companion = companionWith();
    fs.mkdirSync(path.join(companion, "cases", ".git"), { recursive: true });
    fs.symlinkSync(".", path.join(companion, "self"));
    fs.symlinkSync(".mate", path.join(companion, "settings"));
    fs.symlinkSync("cases/.git", path.join(companion, "history"));
    expect(refusal(companion, "self")).toContain("outside the companion");
    expect(refusal(companion, "self/.mate/a.md")).toContain("`.mate/`");
    expect(refusal(companion, "settings/a.md")).toContain("`.mate/`");
    expect(refusal(companion, "history/config")).toContain("`.git/`");
  });

  test("refuses a path with more links than are followed", () => {
    const parent = makeTempDir();
    const companion = path.join(parent, "companion");
    fs.mkdirSync(companion);
    fs.mkdirSync(path.join(parent, "outside"));
    fs.symlinkSync(".", path.join(companion, "self"));
    fs.symlinkSync("../outside", path.join(companion, "door"));
    const reason = process.platform === "win32" ? "outside the companion" : "too many links";
    expect(refusal(companion, `${"self/".repeat(40)}door/acme.md`)).toContain(reason);
    expect(check(companion, `${"self/".repeat(39)}acme.md`)).toMatchObject({ ok: true });
  });

  test("returns the resolved target of a link that stays inside", () => {
    const companion = companionWith();
    fs.mkdirSync(path.join(companion, "cases"));
    fs.symlinkSync("cases", path.join(companion, "notes"));
    expect(check(companion, "notes/acme.md")).toEqual({
      ok: true,
      kind: "text",
      targetPath: path.join(companion, "cases", "acme.md"),
      relativePath: "cases/acme.md",
    });
  });

  test("judges a companion that is itself reached through a link", () => {
    const companion = companionWith();
    const link = path.join(makeTempDir(), "companion");
    fs.symlinkSync(companion, link);
    expect(check(link, "notes/acme.md")).toMatchObject({
      ok: true,
      targetPath: path.join(companion, "notes", "acme.md"),
    });
  });
});

describe("binary files", () => {
  test("go below exports/ when the companion declares no writePolicy", () => {
    const companion = companionWith("allowedAgents: [claude]\n");
    for (const target of [
      "reports/acme.docx",
      "acme.PDF",
      "exports.docx",
      "exports-old/acme.docx",
      "reports/exports/acme.docx",
      "reports/acme.docx::$DATA",
    ]) {
      expect(refusal(companion, target)).toContain("`exports/`");
    }
    expect(check(companion, "exports/2026/acme.docx")).toMatchObject({ kind: "binary-export" });
  });

  test("are judged where a link leads", () => {
    const companion = companionWith();
    fs.mkdirSync(path.join(companion, "exports"));
    fs.mkdirSync(path.join(companion, "cases"));
    fs.symlinkSync("../cases", path.join(companion, "exports", "cases"));
    fs.symlinkSync("cases/acme.docx", path.join(companion, "acme.md"));
    expect(refusal(companion, "exports/cases/acme.docx")).toContain("`exports/`");
    expect(refusal(companion, "acme.md")).toContain("`exports/`");
  });

  test("go below an export folder that is a link to another folder of the companion", () => {
    const companion = companionWith();
    fs.mkdirSync(path.join(companion, "deliverables"));
    fs.symlinkSync("deliverables", path.join(companion, "exports"));
    expect(check(companion, "exports/acme.docx")).toMatchObject({
      kind: "binary-export",
      relativePath: "deliverables/acme.docx",
    });
    expect(refusal(companion, "reports/acme.docx")).toContain("`exports/`");
  });

  test.each([".", ".git"])("go nowhere when the export folder is a link to %s", (target) => {
    const companion = companionWith();
    fs.mkdirSync(path.join(companion, ".git"));
    fs.symlinkSync(target, path.join(companion, "exports"));
    expect(check(companion, "exports/acme.docx").ok).toBe(false);
    expect(check(companion, "acme.docx").ok).toBe(false);
  });

  test("follow the folder and the extensions the companion declares", () => {
    const companion = companionWith(
      [
        "writePolicy:",
        "  companion:",
        "    binaryExportsDir: deliverables/out/",
        "    binaryExtensions: [ZIP, .docx]",
        "    textExtensions: [.md, adoc]",
        "",
      ].join("\n"),
    );
    expect(refusal(companion, "exports/acme.docx")).toContain("`deliverables/out/`");
    expect(refusal(companion, "deliverables/acme.zip")).toContain("`deliverables/out/`");
    expect(check(companion, "deliverables/out/acme.zip")).toMatchObject({ kind: "binary-export" });
    expect(check(companion, "notes/acme.adoc")).toMatchObject({ kind: "text" });
    expect(check(companion, "notes/acme.txt")).toMatchObject({ kind: "other" });
  });
});

describe("resolveWritePolicy", () => {
  test.each([
    ["no file", undefined],
    ["invalid YAML", "writePolicy: [\n"],
    ["a list as the document", "- writePolicy\n"],
    ["a string as writePolicy", "writePolicy: open\n"],
    ["a list as companion", "writePolicy:\n  companion: [.md]\n"],
  ])("takes the defaults for %s", (_name, config) => {
    expect(resolveWritePolicy(companionWith(config))).toEqual({ companion: DEFAULTS });
  });

  test("a malformed key takes its default and leaves the others", () => {
    const companion = declaring({ binaryExtensions: "none", binaryExportsDir: "out" });
    expect(resolveWritePolicy(companion).companion).toEqual({
      ...DEFAULTS,
      binaryExportsDir: "out",
    });
  });

  test.each([[[]], [[".docx", 5]], [[".docx", ""]], [[".docx", "../x"]], [{ docx: true }]])(
    "binaryExtensions %j frees no default extension",
    (binaryExtensions) => {
      const companion = declaring({ binaryExtensions });
      expect(refusal(companion, "reports/acme.pdf")).toContain("`exports/`");
    },
  );

  test.each([
    7,
    "",
    ".",
    "/",
    "..",
    "../out",
    "out/../..",
    "..\\out",
    "/tmp/out",
    "C:\\out",
    ".git/out",
    "cases/.GIT",
    ".mate",
    ".Mate/out",
    "MATE~1/out",
    ".git./out",
  ])("ignores %j as the export folder", (binaryExportsDir) => {
    const companion = declaring({ binaryExportsDir });
    expect(resolveWritePolicy(companion).companion.binaryExportsDir).toBe("exports");
  });

  test("ignores an export folder that is a link to the outside or into .mate", () => {
    for (const target of [makeTempDir(), ".mate"]) {
      const companion = declaring({ binaryExportsDir: "out" });
      fs.symlinkSync(target, path.join(companion, "out"));
      expect(resolveWritePolicy(companion).companion.binaryExportsDir).toBe("exports");
    }
  });

  test("no setting opens a reserved folder or a path outside the companion", () => {
    const companion = companionWith(
      JSON.stringify({
        writePolicy: {
          allowWorkingRepoPaths: ["**"],
          allowSystemTemp: true,
          companion: { textExtensions: [".md", ".yaml", ".git", ".mate"] },
        },
      }),
    );
    const outside = makeTempDir();
    fs.symlinkSync(outside, path.join(companion, "notes"));
    expect(refusal(companion, ".mate/config/framework.yaml")).toContain("`.mate/`");
    expect(refusal(companion, "cases/.git/acme.md")).toContain("`.git/`");
    expect(refusal(companion, "notes/acme.md")).toContain("outside the companion");
    expect(refusal(companion, path.join(outside, "acme.md"))).toContain("absolute");
  });
});
