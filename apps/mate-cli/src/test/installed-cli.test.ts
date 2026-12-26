/** @test-requires an installed CLI, network */

import fs from "node:fs/promises";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";

import { COMMAND_CATALOG } from "../../../../packages/mate-core/src/cli/command-catalog";
import {
  createSampleProject,
  freePort,
  type MateResult,
  REQUIREMENT,
  requiredShells,
  requirementBody,
  type SampleProject,
  SHELLS,
  shellsToTest,
  starts,
  writeChange,
  writePlugin,
} from "./installed-cli-support";

/** The `node_modules/.bin` folder of a project that has the packed CLI installed. */
const installedBin =
  process.env.MATE_TEST_INSTALLED_BIN && path.resolve(process.env.MATE_TEST_INSTALLED_BIN);

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const CONTEXT_MAP =
  "# Context map\n\nRead `repos/<org_repository>/CONTEXT-MAP.md` for a repository.\n";

const CRASH = /^\s+at .+:\d+:\d+\)?$|\b(?:Type|Reference|Syntax|Range)Error\b|\bUnhandled\b/m;

setDefaultTimeout(300_000);

test.skipIf(!installedBin)("every required shell is one this suite knows", () => {
  expect(requiredShells.filter((id) => !SHELLS.some((shell) => shell.id === id))).toEqual([]);
});

describe.skipIf(!installedBin)("installed CLI", () => {
  for (const shell of installedBin ? shellsToTest() : []) {
    describe(`from ${shell.id}`, () => {
      const covered = new Set<string>();
      let project: SampleProject;
      let version: string;

      beforeAll(async () => {
        if (!starts(shell)) throw new Error(`The required shell ${shell.id} does not start.`);
        const manifest = path.join(installedBin!, "..", "@uniqbit", "mate", "package.json");
        version = JSON.parse(await fs.readFile(manifest, "utf8")).version;
        project = await createSampleProject(shell, installedBin!);
      });

      afterAll(() => project?.remove());

      /** Runs `mate <command> <args>`; anything but the expected exit code or a crash fails. */
      async function run(
        cwd: string,
        command: string,
        args: readonly string[] = [],
        { exitCodes = [0], input }: { exitCodes?: readonly number[]; input?: string } = {},
      ): Promise<MateResult> {
        covered.add(command);
        const result = await project.mate(cwd, [...command.split(" "), ...args], input);
        const output = `${result.stdout}\n${result.stderr}`;
        if (!exitCodes.includes(result.status ?? -1) || CRASH.test(output)) {
          throw new Error(
            `mate ${command} ${args.join(" ")} exited with ${result.status} in ${shell.id}:\n${output}`,
          );
        }
        return result;
      }

      async function runJson(cwd: string, command: string, args: readonly string[] = []) {
        return JSON.parse((await run(cwd, command, [...args, "--json"])).stdout);
      }

      const exists = (...parts: string[]) =>
        fs.access(path.join(...parts)).then(
          () => true,
          () => false,
        );
      const readText = (...parts: string[]) => fs.readFile(path.join(...parts), "utf8");

      /** One stdio session of `mate-mcp serve`: answers in the order of `requests`. */
      async function mcpSession(
        cwd: string,
        config: string,
        requests: readonly (readonly [string, object])[],
      ): Promise<{ result?: any; error?: unknown }[]> {
        const message = (id: number | undefined, method: string, params: object) =>
          JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params });
        const input = [
          message(0, "initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "acme-client", version: "1.0.0" },
          }),
          message(undefined, "notifications/initialized", {}),
          ...requests.map(([method, params], index) => message(index + 1, method, params)),
          "",
        ].join("\n");
        const result = await project.program("mate-mcp", cwd, ["serve", "--config", config], input);
        if (result.status !== 0 || CRASH.test(result.stderr)) {
          throw new Error(`mate-mcp serve exited with ${result.status}:\n${result.stderr}`);
        }
        const answers = new Map<number, { result?: any; error?: unknown }>();
        for (const line of result.stdout.split("\n").filter(Boolean)) {
          const answer = JSON.parse(line);
          if (typeof answer.id === "number") answers.set(answer.id, answer);
        }
        expect(answers.get(0)?.result?.serverInfo?.name).toBe("mate-mcp");
        return requests.map((_, index) => answers.get(index + 1) ?? { error: "no answer" });
      }

      async function expectRefusal(
        cwd: string,
        command: string,
        args: readonly string[],
        reason: string,
      ): Promise<void> {
        const { stderr } = await run(cwd, command, args, { exitCodes: [1] });
        expect(stderr).toContain(reason);
      }

      test("prints its version and the help of every command", async () => {
        expect((await run(project.root, "--version")).stdout.trim()).toBe(version);

        const help = (await run(project.root, "help all")).stdout;
        for (const command of COMMAND_CATALOG) expect(help).toContain(`mate ${command.path}`);
        for (const { path: group } of COMMAND_CATALOG.filter((command) => command.group)) {
          expect((await run(project.root, "help", [group])).stdout).toContain(`mate ${group}`);
          covered.add(group);
        }
      });

      test("hands the exit code of an unknown command to the shell", async () => {
        await expectRefusal(project.root, "unknown-command", [], "unknown-command");
        await expectRefusal(project.root, "mcp", ["serve"], "mate-mcp");
      });

      test("sets up a companion and links a repository", async () => {
        const { companion, working } = project;
        project.git(companion, "init", "--quiet");
        project.git(working, "init", "--quiet");
        await fs.writeFile(path.join(working, "README.md"), "acme\n");

        const agents = ["claude", "opencode", "pi", "agy"];
        await run(
          companion,
          "companion setup",
          [
            ...agents.flatMap((agent) => ["--allowed-agent", agent]),
            ...["--package-manager", "bun", "--capability", "openspec", "--git-mode", "auto"],
          ],
          { input: "y\n" },
        );
        const framework = await readText(companion, ".mate", "config", "framework.yaml");
        expect(framework).toContain("openspec");
        expect(
          await exists(companion, ".agents", "skills", "mate-propose-change", "SKILL.md"),
        ).toBe(true);
        await run(companion, "install", ["--yes"]);
        await project.publish(companion, "companion");
        await project.publish(working, "working");

        await run(companion, "companion register");
        await run(working, "companion link", ["--companion", companion, "--yes"]);
        await run(working, "working link", ["--companion", companion, "--yes"]);
        expect(await exists(working, ".mate", "companion")).toBe(true);

        const list = await runJson(working, "companion list");
        expect(list.companions).toHaveLength(1);
        expect(list.companions[0].active).toBe(true);
        const doctor = await runJson(working, "doctor");
        expect(doctor.kind).toBe("working");
        expect(doctor.resolutionFailures).toEqual([]);
        expect(await fs.realpath(doctor.companionPath)).toBe(await fs.realpath(companion));
        expect((await runJson(companion, "doctor")).kind).toBe("companion");
      });

      test("syncs and opens the companion", async () => {
        const { companion, working } = project;
        await run(companion, "companion sync");
        const { workspacePath } = await runJson(working, "companion open", ["--no-open"]);
        expect(await exists(workspacePath)).toBe(true);
        await run(working, "companion open");
        expect(await project.wasStarted("code")).toBe(true);
        await expectRefusal(companion, "companion tui", [], "interactive terminal");
        if (version.includes("-")) {
          await expectRefusal(companion, "companion update", ["--yes"], "requires a stable mate");
        } else {
          await run(companion, "companion update", ["--yes"]);
        }
      });

      test("wraps the repository, starts each agent and records sessions", async () => {
        const { working } = project;
        await run(working, "wrap");
        expect(await exists(working, ".claude", "settings.local.json")).toBe(true);
        expect(await exists(working, ".opencode", "opencode.json")).toBe(true);
        expect(await exists(working, ".mate", "projection.yaml")).toBe(true);
        expect((await runJson(working, "session prepare", ["--repo", working])).ok).toBe(true);
        const context = await runJson(working, "session context", ["--repo", working]);
        expect(context.repositoryId).toBe("working");

        for (const agent of ["claude", "opencode", "pi", "agy"]) {
          await project.forgetStart(agent);
          await run(working, agent);
          expect([agent, await project.wasStarted(agent)]).toEqual([agent, true]);
        }

        const session = ["--runtime", "opencode", "--id", "acme-session", "--cwd", working];
        await runJson(working, "session add", session);
        const { sessions } = await runJson(working, "session list");
        expect(sessions.map(({ id }: { id: string }) => id)).toContain("acme-session");
        await expectRefusal(
          working,
          "session stop",
          ["acme-session", "--json"],
          "no mate OpenCode server runs",
        );
        await runJson(working, "session remove", ["acme-session"]);
        const remaining = (await runJson(working, "session list")).sessions;
        expect(remaining.map(({ id }: { id: string }) => id)).not.toContain("acme-session");
        await run(working, "unwrap");
        expect(await exists(working, ".opencode")).toBe(false);
      });

      test("renders a report and records friction", async () => {
        const { root, working } = project;
        const document = {
          version: 1,
          title: "Acme report",
          generatedAt: "2026-11-07T12:00:00Z",
          metadata: [],
          summary: [],
          sections: [{ id: "notes", title: "Notes", type: "text", content: "Acme" }],
        };
        const input = path.join(root, "report.json");
        await fs.writeFile(input, JSON.stringify(document));
        expect(await runJson(working, "report", ["--input", input])).toEqual(document);
        await run(working, "friction on");
        expect((await runJson(working, "friction status")).recording).toBe(true);
        const { id } = await runJson(working, "friction report", [
          ...["--kind", "bug", "--subject", "command:acme"],
          ...["--expected", "acme works", "--evidence", "acme failed"],
        ]);
        const list = await runJson(working, "friction list");
        expect(list.freeReports.map((report: { id: string }) => report.id)).toContain(id);
        await run(working, "triage", [id, "--no-launch"]);
        const marked = await runJson(working, "friction mark", [id, "--state", "fixed"]);
        expect(marked.state.state).toBe("fixed");
        await run(working, "friction off");
        expect((await runJson(working, "friction status")).recording).toBe(false);
      });

      test("delivers a change from its worktree to the published spec", async () => {
        const { companion, working } = project;
        const branch = "workset/add-acme";
        await run(working, "cap openspec", ["new", "change", "add-acme"]);
        await writeChange(companion, "add-acme", "ADDED");
        await run(working, "cap openspec", ["validate", "add-acme", "--strict"]);

        const { paths } = await runJson(working, "workflow list");
        expect(paths).toHaveLength(1);
        await runJson(working, "workflow steps", ["apply"]);
        await runJson(working, "workflow trust");
        await runJson(working, "workflow done", ["mate-propose-change", "add-acme"]);
        expect((await runJson(working, "workflow next", ["add-acme"])).stage).toBe("submit");
        await runJson(working, "artifact apply-context", ["add-acme"]);
        expect((await runJson(working, "artifact project", ["add-acme"])).status).toBe("ok");

        await runJson(working, "artifact link", ["add-acme", "--branch", branch]);
        const worktree = await runJson(working, "working worktree", [
          ...["--change", "add-acme", "--no-install"],
        ]);
        const checkout = worktree.repositories[0].path;
        await fs.writeFile(path.join(checkout, "acme.txt"), "acme\n");
        project.git(checkout, "add", "acme.txt");
        project.git(checkout, "commit", "--quiet", "--message", "add acme");
        project.git(checkout, "push", "--quiet", "--set-upstream", "origin", branch);
        const { changes } = await runJson(working, "workflow branch", [branch]);
        expect(changes).toHaveLength(1);

        await runJson(working, "artifact archive", ["add-acme"]);
        const [submitted] = await runJson(working, "artifact submit", ["add-acme"]);
        expect(submitted.pushed).toBe(true);
        const pending = await runJson(working, "artifact pending");
        expect(pending.submitted.groups).toHaveLength(1);
        await fs.rm(path.join(companion, "openspec", "changes", "add-acme"), { recursive: true });
        expect((await runJson(working, "artifact take", ["add-acme"])).status).toBe("taken");

        project.git(working, "merge", "--quiet", "--no-ff", "--message", "merge acme", branch);
        project.git(working, "push", "--quiet", "origin", "main");
        await runJson(working, "artifact publish", [
          ...["add-acme", "--confirm-merged", "--repository", "acme/working"],
        ]);
        const spec = path.join(companion, "openspec", "specs", "acme", "spec.md");
        expect(await fs.readFile(spec, "utf8")).toContain("Acme SHALL answer for add-acme.");
        await runJson(working, "working worktree prune");
      });

      test("resolves a requirement of a submitted change", async () => {
        const { companion, root, working } = project;
        await run(working, "cap openspec", ["new", "change", "change-acme"]);
        await writeChange(companion, "change-acme", "MODIFIED");
        await runJson(working, "artifact submit", ["change-acme", "--skip-branch"]);
        const file = path.join(root, "requirement.md");
        await fs.writeFile(file, requirementBody("Acme SHALL answer as resolved."));

        const resolved = await runJson(working, "artifact resolve", [
          ...["change-acme", "--capability", "acme", "--requirement", REQUIREMENT],
          ...["--file", file],
        ]);

        expect(resolved.status).toBe("resolved");
      });

      test("installs a plugin and a prebuilt bundle", async () => {
        const { companion, root } = project;
        const plugin = await writePlugin(root);
        await run(companion, "plugin install", [`@acme/plugin@file:${plugin}`]);
        expect(await readText(companion, ".mate", "config", "framework.yaml")).toContain(
          "@acme/plugin",
        );
        const echo = await run(companion, "cap acme echo", ["hello acme"]);
        expect(JSON.parse(echo.stdout)).toEqual(["hello acme"]);

        const bundle = path.join(root, "bundle");
        await fs.mkdir(path.join(bundle, "node_modules"), { recursive: true });
        await fs.writeFile(path.join(bundle, "package.json"), '{ "dependencies": {} }\n');
        await run(companion, "companion prepare", ["--from", bundle]);
      });

      test("manages a hub", async () => {
        const { hub } = project;
        await run(hub, "hub init");
        expect(await exists(hub, ".mate", "config", "framework.yaml")).toBe(true);
        const source = "ssh://git@git.example.invalid/acme/companion.git";
        await run(hub, "hub add", [source, "--id", "acme"]);
        expect(await readText(hub, ".mate", "config", "framework.yaml")).toContain("acme");
        expect((await runJson(hub, "hub sync")).companions).toHaveLength(1);
      });

      test("serves Studio with the views of the sample companion", async () => {
        const { companion, working } = project;
        const port = String(await freePort());
        for (const [command, ...args] of [["studio"], ["studio serve", "--port", port]] as const) {
          covered.add(command);
          const server = await project.serve(working, [...command.split(" "), ...args]);
          try {
            const { origin } = new URL(server.url);
            if (command === "studio serve") {
              expect((await fetch(origin, { redirect: "manual" })).status).toBe(401);
            }

            const login = await fetch(server.url, { redirect: "manual" });
            expect(login.status).toBe(303);
            const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
            const page = async (route: string) => {
              const response = await fetch(`${origin}${route}`, { headers: { cookie } });
              expect([route, response.status]).toEqual([route, 200]);
              expect(response.headers.get("content-type")).toContain("text/html");
              return response.text();
            };

            const home = await page("/");
            expect(home).toContain("Mate Studio");
            const name = escapeRegex(path.basename(companion));
            const digest = home.match(new RegExp(`digest:"([0-9a-f]+)",path:"[^"]*${name}"`))?.[1];
            expect(digest).toBeDefined();
            expect(await page(`/?companion=${digest}`)).toContain(">Overview</h1>");
            expect(await page(`/specs?companion=${digest}`)).toContain('capability:"acme"');
            expect(await page(`/workflow?companion=${digest}`)).toContain(">Workflow</h1>");
            const ping = await fetch(`${origin}/api/ping`, { headers: { cookie } });
            expect(ping.status).toBe(204);
          } finally {
            await server.stop();
          }
        }
      });

      test("serves the sample companion over MCP", async () => {
        const { companion, root, working } = project;
        const config = path.join(root, "acme-mcp.yaml");
        await fs.writeFile(
          config,
          [
            "version: 1",
            "companions:",
            `  - id: acme-companion`,
            `    path: ${JSON.stringify(companion)}`,
            "working:",
            "  - repository: acme/working",
            "",
          ].join("\n"),
        );
        await fs.writeFile(path.join(companion, "CONTEXT-MAP.md"), CONTEXT_MAP);
        await fs.mkdir(path.join(companion, "repos", "acme_working"), { recursive: true });
        await fs.writeFile(
          path.join(companion, "repos", "acme_working", "CONTEXT-MAP.md"),
          "# acme/working\n\nThe sample Working Repository.\n",
        );
        project.git(companion, "add", "CONTEXT-MAP.md", "repos");
        project.git(companion, "commit", "--quiet", "--message", "add context maps");
        const help = await project.program("mate-mcp", working, ["--help"]);
        expect([help.status, help.stdout]).toEqual([0, expect.stringContaining("mate-mcp serve")]);
        const doctor = await project.program("mate-mcp", working, ["doctor", "--config", config]);
        expect([doctor.status, doctor.stderr]).toEqual([0, expect.any(String)]);

        const listed = await mcpSession(working, config, [["tools/list", {}]]);
        const tools: { name: string; inputSchema: { required?: string[] } }[] =
          listed[0].result.tools;
        const values: Record<string, string> = {
          companion: "acme-companion",
          repository: "acme/working",
          capability: "acme",
          change: "change-acme",
          query: "acme",
          path: "README.md",
          name: "acme",
          handle: "acme",
        };
        const calls = tools.map(({ name, inputSchema }) => {
          const args = Object.fromEntries(
            (inputSchema.required ?? []).map((key) => [key, values[key] ?? "acme"]),
          );
          return ["tools/call", { name, arguments: args }] as const;
        });
        const answers = await mcpSession(working, config, calls);

        expect(answers.map((answer) => answer.error ?? null)).toEqual(calls.map(() => null));
        const text = (tool: string) =>
          answers[tools.findIndex(({ name }) => name === tool)].result.content[0].text as string;
        const failed = answers.filter((answer) => answer.result?.isError);
        expect(failed.map((answer) => answer.result.content[0].text)).toEqual([]);
        const sources = JSON.parse(text("list_sources"));
        expect(sources.companions).toEqual([{ id: "acme-companion" }]);
        expect(
          sources.repositories.map(({ repository }: { repository: string }) => repository),
        ).toEqual(["acme/working"]);
        expect(text("resolve_context")).toContain("The sample Working Repository.");
        expect(JSON.parse(text("list_specs")).capabilities).toContain("acme");
        expect(text("read_spec")).toContain("Acme SHALL answer");
        expect(text("read_change")).toContain("change-acme");
        expect(JSON.parse(text("list_files")).files).toContain("README.md");
        expect(JSON.parse(text("read_file")).content).toBe("acme");
        expect(text("graph_status")).toContain("No code graph exists");
      });

      test("sets up editors and configuration, and checks for updates", async () => {
        const { working } = project;
        await run(working, "vscode setup", ["--if-installed"]);
        await project.forgetStart("code");
        await run(working, "config", ["--vscode"]);
        expect(await project.wasStarted("code")).toBe(true);
        // 1 means that npm has a newer version, which is normal for an older tag.
        const update = await run(working, "update", ["--check"], { exitCodes: [0, 1] });
        expect(update.stdout).toMatch(/up to date|available/i);
      });

      test("removes its files from the repository", async () => {
        const { working } = project;
        await run(working, "working cleanup");
        expect(await exists(working, ".mate")).toBe(false);
        expect(await exists(working, "openspec")).toBe(false);
        expect(await exists(working, "README.md")).toBe(true);
      });

      test("has run every command of the catalog", () => {
        const missing = COMMAND_CATALOG.map((command) => command.path).filter(
          (command) => !covered.has(command),
        );
        expect(missing).toEqual([]);
      });
    });
  }
});
