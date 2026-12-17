import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { beforeEach, describe, expect, test } from "bun:test";

import type { ProjectDeps, ProjectionResult } from "../../../../lib/delivery/staging/project";
import type { LaunchContext } from "../../../../lib/orchestrator/framework-context";
import { runArtifactProjectCommand, type ProjectCommandDeps } from "./command";

let out: string[];
let err: string[];

beforeEach(() => {
  out = [];
  err = [];
});

function deps(
  result: ProjectionResult,
  calls: ProjectDeps[] = [],
  auto = false,
): ProjectCommandDeps {
  return {
    ensureUnambiguousCompanion: async () => undefined,
    resolveContext: async () =>
      ({
        companionPath: "/acme-companion",
        repositoryId: "acme",
        configStore: { load: async () => ({}) },
        workingRepoStore: {},
      }) as unknown as LaunchContext,
    loadCapabilities: async () => [{ name: "openspec" }],
    loadGitAutoMode: async () => auto,
    project: async (_companion, _change, projectDeps) => {
      calls.push(projectDeps);
      return result;
    },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  };
}

const projected: ProjectionResult = {
  status: "ok",
  change: "acme-login-ui",
  chain: [{ name: "acme-login-api", source: "submitted" }],
  dir: "/tmp/mate-projection-acme",
  files: [
    {
      path: "openspec/specs/widget/spec.md",
      file: "/tmp/mate-projection-acme/openspec/specs/widget/spec.md",
      content: "### Requirement: Login\n",
    },
  ],
  message: "Projected 1 file once acme-login-api is published, in /tmp/mate-projection-acme.",
};

describe("mate artifact project", () => {
  test("reports the projected specs, fetching first in Git mode auto", async () => {
    const calls: ProjectDeps[] = [];

    await runArtifactProjectCommand(["acme-login-ui"], deps(projected, calls, true));

    expect(calls).toEqual([{ fetch: true }]);
    expect(out).toEqual([
      projected.message,
      "  applied: acme-login-api (submitted)",
      "  openspec/specs/widget/spec.md  /tmp/mate-projection-acme/openspec/specs/widget/spec.md",
    ]);
  });

  test("emits JSON and exits non-zero when the chain would not publish", async () => {
    const conflict: ProjectionResult = {
      ...projected,
      status: "conflict",
      dir: null,
      files: [],
      message: "mate: refused.",
    };

    await runArtifactProjectCommand(["acme-login-ui", "--json"], deps(conflict));

    expect(JSON.parse(out[0]!)).toEqual(conflict);
    expect(err).toEqual(["mate: refused."]);
    expect(process.exitCode).toBe(1);
  });

  test("without the openspec capability projects nothing and says so with --json", async () => {
    const companion = await fs.mkdtemp(path.join(os.tmpdir(), "acme-project-"));
    try {
      const config = path.join(companion, ".mate", "config");
      await fs.mkdir(config, { recursive: true });
      await fs.writeFile(path.join(config, "framework.yaml"), "capabilities:\n  - name: rtk\n");
      await fs.writeFile(
        path.join(config, "workflow.yaml"),
        `version: 1
artifacts:
  acme-notes:
    change: notes/{name}/
    published: [notes/index.md]
    publish:
      apply: { run: "acme-notes merge {change}" }
stages:
  - id: submit
    artifact: acme-notes
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`,
      );
      const calls: ProjectDeps[] = [];
      const base = deps(projected, calls);
      const resolveContext = base.resolveContext!;
      await runArtifactProjectCommand(["acme-login-ui", "--json"], {
        ...base,
        loadCapabilities: async () => [{ name: "rtk" }],
        resolveContext: async (cwd) => ({
          ...(await resolveContext(cwd)),
          companionPath: companion,
        }),
      });

      expect(calls).toEqual([]);
      expect(out.map((line) => JSON.parse(line) as unknown)).toEqual([
        { ok: true, capability: "openspec", enabled: false },
      ]);
    } finally {
      await fs.rm(companion, { recursive: true, force: true });
    }
  });

  test("requires one change name", async () => {
    await runArtifactProjectCommand([], deps(projected));

    expect(err).toEqual(["mate: artifact project requires one change name."]);
    expect(process.exitCode).toBe(1);
  });
});
