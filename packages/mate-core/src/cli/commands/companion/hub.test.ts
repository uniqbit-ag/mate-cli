import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as companionHub from "../../../lib/orchestrator/companion-hub";
import { runHubCommand } from "./hub";
import { channels } from "../../print";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function capture(): { out: string; err: string } {
  const captured = { out: "", err: "" };
  spies.push(
    spyOn(console, "log").mockImplementation((line) => void (captured.out += `${line}\n`)),
    spyOn(channels, "err").mockImplementation((line) => void (captured.err += `${line}\n`)),
    spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      captured.out += String(chunk);
      const written = rest.at(-1);
      if (typeof written === "function") written(null);
      return true;
    }) as typeof process.stdout.write),
    spyOn(process.stderr, "write").mockImplementation((chunk) => {
      captured.err += String(chunk);
      return true;
    }),
  );
  return captured;
}

describe("mate hub init", () => {
  function initialized(hubPath: string): void {
    spies.push(
      spyOn(companionHub, "initializeCompanionHub").mockResolvedValue(hubPath),
      spyOn(companionHub, "updateHubPlugins").mockResolvedValue([]),
    );
  }

  test("suggests adding a companion when it runs in the new hub", async () => {
    initialized(process.cwd());
    const captured = capture();
    await runHubCommand(["init"]);
    expect(captured.out).toBe(
      `✓ Initialized companion hub: ${process.cwd()}\n\n  → mate hub add   add a companion to the hub\n`,
    );
  });

  test("suggests nothing for a hub in another folder, where `mate hub add` would fail", async () => {
    initialized("/work/acme-hub");
    const captured = capture();
    await runHubCommand(["init", "/work/acme-hub"]);
    expect(captured.out).toBe("✓ Initialized companion hub: /work/acme-hub\n");
  });
});

describe("mate hub sync", () => {
  function synced(): void {
    spies.push(
      spyOn(companionHub, "syncHub").mockResolvedValue([
        { id: "acme", status: "updated", message: "fast-forwarded" },
        { id: "acme-docs", status: "failed", message: "local changes" },
      ] as never),
      spyOn(companionHub, "updateHubPlugins").mockResolvedValue([
        { package: "@acme/tools", status: "installed" },
      ] as never),
    );
  }

  test("warns about a member it skipped and exits with code 0", async () => {
    const skipped = [
      { id: "acme", status: "dirty", message: "local changes must be resolved first" },
      { id: "acme-docs", status: "divergent", message: "history diverged" },
    ];
    spies.push(
      spyOn(companionHub, "syncHub").mockResolvedValue(skipped as never),
      spyOn(companionHub, "updateHubPlugins").mockResolvedValue([]),
    );
    const captured = capture();
    await runHubCommand(["sync"]);
    expect(captured).toEqual({
      out: "",
      err: "mate: warning: acme: dirty (local changes must be resolved first)\nmate: warning: acme-docs: divergent (history diverged)\n",
    });

    captured.err = "";
    await runHubCommand(["sync", "--json"]);
    expect(JSON.parse(captured.out)).toEqual({ companions: skipped, plugins: [] });
    expect(captured.err).toBe("");
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("marks what worked on stdout and names what failed on stderr", async () => {
    synced();
    const captured = capture();
    await runHubCommand(["sync"]);
    expect(captured.out).toBe(
      "✓ acme: updated (fast-forwarded)\n✓ hub plugin @acme/tools: installed\n",
    );
    expect(captured.err).toBe("mate: acme-docs: failed (local changes)\n");
    expect(process.exitCode).toBe(1);
  });

  test("--json prints the document without summary lines", async () => {
    synced();
    const captured = capture();
    await runHubCommand(["sync", "--json"]);
    expect(captured.out).not.toContain("✓");
    expect(JSON.parse(captured.out).companions).toHaveLength(2);
  });
});

test("an unknown hub command is named and lists the hub commands", async () => {
  const captured = capture();
  await runHubCommand(["frobnicate"]);
  expect(captured.err).toStartWith("mate: Unknown hub command: frobnicate\n");
  expect(captured.err).toContain("mate hub init ");
  expect(captured.err).not.toContain("mate install");
  expect(process.exitCode).toBe(1);
});
