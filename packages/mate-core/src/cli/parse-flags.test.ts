import { describe, expect, test } from "bun:test";

import {
  parseAllowedAgents,
  parseCapabilities,
  parseFlags,
  parseGitMode,
  parsePackageManagers,
  positionalArgs,
  splitInlineValue,
} from "./parse-flags";

test("splitInlineValue splits a flag at its first equals sign only", () => {
  expect(splitInlineValue("--repo=/work/a=b")).toEqual(["--repo", "/work/a=b"]);
  expect(splitInlineValue("--repo=")).toEqual(["--repo", ""]);
  expect(splitInlineValue("--repo")).toEqual(["--repo"]);
  expect(splitInlineValue("acme=1")).toEqual(["acme=1"]);
});

describe("parseFlags", () => {
  test("boolean flag with no following value", () => {
    expect(parseFlags(["--verbose"])).toEqual({ verbose: true });
  });

  test("flag followed by another flag is boolean", () => {
    expect(parseFlags(["--foo", "--bar"])).toEqual({ foo: true, bar: true });
  });

  test("flag at end of argv is boolean", () => {
    expect(parseFlags(["--dry-run"])).toEqual({ "dry-run": true });
  });

  test("string flag with a value", () => {
    expect(parseFlags(["--name", "alice"])).toEqual({ name: "alice" });
  });

  test("repeated flag becomes an array", () => {
    expect(parseFlags(["--tag", "a", "--tag", "b"])).toEqual({ tag: ["a", "b"] });
  });

  test("triple repetition appends to array", () => {
    expect(parseFlags(["--tag", "a", "--tag", "b", "--tag", "c"])).toEqual({
      tag: ["a", "b", "c"],
    });
  });

  test("ignores non-flag tokens", () => {
    expect(parseFlags(["cmd", "--foo", "bar"])).toEqual({ foo: "bar" });
  });

  test("empty argv returns empty object", () => {
    expect(parseFlags([])).toEqual({});
  });
});

describe("parseAllowedAgents", () => {
  test("returns undefined when flag is absent", () => {
    expect(parseAllowedAgents({})).toBeUndefined();
  });

  test("wraps single string in an array", () => {
    expect(parseAllowedAgents({ "allowed-agent": "claude" })).toEqual(["claude"]);
  });

  test("passes array through unchanged", () => {
    expect(parseAllowedAgents({ "allowed-agent": ["claude", "opencode"] })).toEqual([
      "claude",
      "opencode",
    ]);
  });
});

describe("parseCapabilities", () => {
  test("returns undefined when flag is absent", () => {
    expect(parseCapabilities({})).toBeUndefined();
  });

  test("maps a single capability name using the full capability config", () => {
    expect(parseCapabilities({ capability: "react-doctor" })).toEqual([{ name: "react-doctor" }]);
    expect(parseCapabilities({ capability: "tokensave" })).toEqual([{ name: "tokensave" }]);
    expect(parseCapabilities({ capability: "rtk" })).toEqual([{ name: "rtk" }]);
  });

  test("maps multiple capability names using the full capability config from setup compatibilities", () => {
    expect(parseCapabilities({ capability: ["react-doctor", "openspec"] })).toEqual([
      { name: "react-doctor" },
      { name: "openspec" },
    ]);
  });

  test("falls back to bare name for unknown capabilities", () => {
    expect(parseCapabilities({ capability: "custom-tool" })).toEqual([{ name: "custom-tool" }]);
  });
});

describe("parsePackageManagers", () => {
  test("returns undefined when flag is absent", () => {
    expect(parsePackageManagers({})).toBeUndefined();
  });

  test("wraps a single package manager in an array", () => {
    expect(parsePackageManagers({ "package-manager": "bun" })).toEqual(["bun"]);
  });

  test("passes repeated package managers through unchanged", () => {
    expect(parsePackageManagers({ "package-manager": ["bun", "uv"] })).toEqual(["bun", "uv"]);
  });
});

describe("parseGitMode", () => {
  test("returns undefined when flag is absent", () => {
    expect(parseGitMode({})).toBeUndefined();
  });

  test("accepts supported values", () => {
    expect(parseGitMode({ "git-mode": "auto" })).toBe("auto");
    expect(parseGitMode({ "git-mode": "default" })).toBe("default");
  });

  test("ignores unsupported values", () => {
    expect(parseGitMode({ "git-mode": "manual" })).toBeUndefined();
  });
});

describe("parseFlags boolean flags", () => {
  const booleans = new Set(["json", "force", "no-push"]);

  test("a listed boolean does not swallow the following positional", () => {
    expect(parseFlags(["--no-push", "my-change"], booleans)).toEqual({ "no-push": true });
    expect(parseFlags(["--force", "my-change", "--json"], booleans)).toEqual({
      force: true,
      json: true,
    });
    expect(parseFlags(["--json", "my-change"], booleans)).toEqual({ json: true });
  });

  test("an unlisted flag still takes the next token as its value", () => {
    expect(parseFlags(["--type", "openspec", "my-change", "--json"], booleans)).toEqual({
      type: "openspec",
      json: true,
    });
  });

  test("supports --key=value for both value and boolean flags", () => {
    expect(parseFlags(["--type=openspec"], booleans)).toEqual({ type: "openspec" });
    expect(parseFlags(["--json=false"], booleans)).toEqual({ json: false });
    expect(parseFlags(["--json=true"], booleans)).toEqual({ json: true });
  });

  test("without a boolean set the legacy behaviour is unchanged", () => {
    expect(parseFlags(["--no-push", "my-change"])).toEqual({ "no-push": "my-change" });
  });
});

describe("positionalArgs", () => {
  test("skips flag values with the rules of parseFlags", () => {
    const booleans = new Set(["json"]);
    expect(
      positionalArgs(
        ["a", "--branch", "b", "--json", "c", "--x=1", "d", "--bare", "--json"],
        booleans,
      ),
    ).toEqual(["a", "c", "d"]);
    expect(positionalArgs(["--branch"], booleans)).toEqual([]);
  });
});
