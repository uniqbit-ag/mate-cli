import { describe, expect, test } from "bun:test";

import {
  commandTree,
  isCommand,
  topLevelCommandNames,
  type CommandNode,
  type TreeEntry,
} from "./command-tree";

interface Visited {
  path: string[];
  node: CommandNode;
}

function visit(entries: readonly TreeEntry[] = [], parent: string[] = []): Visited[] {
  return entries.filter(isCommand).flatMap((node) => {
    const path = [...parent, node.name];
    return [{ path, node }, ...visit(node.subcommands, path)];
  });
}

const nodes = visit(commandTree("mate").commands);
const label = ({ path }: Visited) => path.join(" ");

describe("command tree", () => {
  test.each(nodes.map((entry) => [label(entry), entry] as const))(
    "%s declares every flag its help lines name",
    (_, { node }) => {
      const declared = new Set((node.flags ?? []).map((flag) => flag.name));
      const named = [...node.usage, ...(node.trailer ?? [])].flatMap(
        (line) => line.match(/--[a-z][a-z0-9-]*/g) ?? [],
      );
      expect(named.filter((name) => !declared.has(name))).toEqual([]);
    },
  );

  test.each(nodes.map((entry) => [label(entry), entry] as const))(
    "%s help lines name only its own command path",
    (_, { path, node }) => {
      const words = (line: string) => line.trim().split(/\s+/).slice(1);
      for (const line of node.usage.filter((text) => text.startsWith(" mate "))) {
        expect(words(line).slice(0, path.length)).toEqual(path);
      }
      for (const line of node.trailer ?? []) {
        expect(words(line).slice(0, path.length + 1)).toEqual([...path, "<subcommand>"]);
      }
    },
  );

  test("subcommand words in help lines exist as child nodes", () => {
    for (const { path, node } of nodes) {
      for (const line of node.usage.filter((text) => text.startsWith(" mate "))) {
        const next = line.trim().split(/\s+/)[path.length + 1];
        if (next === undefined || !/^[a-z][a-z-]*$/.test(next)) continue;
        if (node.subcommands === undefined) continue;
        expect(node.subcommands.filter(isCommand).map((child) => child.name)).toContain(next);
      }
    }
  });

  test("lists the top-level command names", () => {
    expect(topLevelCommandNames(commandTree("mate"))).toEqual(
      expect.arrayContaining(["install", "artifact", "workflow", "update", "claude"]),
    );
  });
});
