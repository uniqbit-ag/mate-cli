import { afterEach, beforeEach, expect, test } from "bun:test";

import { resetActiveDistribution, setActiveDistribution } from "../distribution";
import type { Plugin } from "../tools/setup/plugin";
import { PluginRegistry } from "../tools/setup/registry";
import { usage } from "./usage";

beforeEach(() => {
  setActiveDistribution({
    config: { runtime: "bun", version: "test" },
    registry: new PluginRegistry([]),
  });
});

afterEach(() => {
  resetActiveDistribution();
});

test("lists working cleanup", () => {
  expect(usage()).toContain("mate working cleanup");
});

test("does not advertise the withdrawn comment checker", () => {
  expect(usage()).not.toContain("check comments");
});

test("lists studio", () => {
  expect(usage()).toContain("mate studio");
  expect(usage()).toContain("mate studio serve --port <port> [--host <host>]");
  expect(usage()).toContain("mate studio [--writable] [--terminal] [--detach-timeout <minutes>]");
  for (const flag of [
    "--token",
    "--allowed-host",
    "--public-origin",
    "--companion <path>",
    "--profile standard|appliance",
  ]) {
    expect(usage()).toContain(flag);
  }
});
test("lists companion update", () => {
  expect(usage()).toContain("mate companion update [--yes]");
});

test("lists the friction commands", () => {
  for (const subcommand of ["on", "off", "status", "list", "report", "mark"]) {
    expect(usage()).toContain(`mate friction ${subcommand}`);
  }
});

test("lists mate pi next to the other launch commands", () => {
  expect(usage()).toContain("mate pi [args...] (after --: --no-git, --companion, --yes no-op)");
});

test("lists mate agy next to the other launch commands", () => {
  expect(usage()).toContain("mate agy [args...] (after --: --no-git, --companion, --yes no-op)");
});

test("renders the full usage unchanged", () => {
  expect(usage()).toMatchSnapshot();
});

test("lists plugin commands between plugin install and update", () => {
  const plugin: Plugin = {
    id: "acme",
    kind: "capability",
    label: "acme",
    description: "",
    defaultSelected: false,
    isEnabled: () => true,
    async apply() {},
    async teardown() {},
    cliCommands: [{ name: "run", description: "Run acme.", run: async () => {} }],
  };
  setActiveDistribution({
    config: { runtime: "bun", version: "test" },
    registry: new PluginRegistry([plugin]),
  });
  const lines = usage().split("\n");
  const acme = lines.findIndex((line) => line.includes("mate cap acme run"));
  expect(acme).toBeGreaterThan(lines.indexOf(" mate plugin install [--local] <package>[@version]"));
  expect(acme).toBeLessThan(lines.indexOf(" mate update"));
});
