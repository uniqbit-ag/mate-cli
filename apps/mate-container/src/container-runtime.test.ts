import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeExecutable } from "../../../test/executable";
import {
  CONTAINER_RUNTIME_ENV,
  containerTestRuntime,
  findContainerRuntime,
} from "./container-runtime";

describe("which container runtime is used", () => {
  test("a named runtime wins over the one found first", () => {
    expect(findContainerRuntime({ [CONTAINER_RUNTIME_ENV]: "docker" })).toBe("docker");
  });

  test("an empty name falls back to discovery", () => {
    const discovered = findContainerRuntime({});
    expect(findContainerRuntime({ [CONTAINER_RUNTIME_ENV]: " " })).toBe(discovered);
  });
});

describe("which runtime the container test cases run in", () => {
  const PATH = process.env.PATH;
  let bin: string | undefined;

  afterEach(() => {
    process.env.PATH = PATH;
    if (bin) fs.rmSync(bin, { recursive: true, force: true });
  });

  function runtimeAnswering(info: number, options: { name?: string; stdout?: string } = {}): void {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), "mate-runtime-"));
    writeExecutable(
      bin,
      options.name ?? "podman",
      `if (process.argv[2] !== "info") process.exit(0);
console.log(${JSON.stringify(options.stdout ?? "")});
console.error("acme: cannot connect");
process.exit(${info});
`,
    );
    process.env.PATH = bin;
  }

  test("a found runtime whose daemon does not answer is skipped, with the reason", () => {
    runtimeAnswering(125);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(containerTestRuntime({})).toBeNull();
      expect(warn.mock.calls[0]?.[0]).toContain("podman does not answer");
      expect(warn.mock.calls[0]?.[0]).toContain("acme: cannot connect");
    } finally {
      warn.mockRestore();
    }
  });

  test("a found runtime whose daemon answers is used", () => {
    runtimeAnswering(0);
    expect(containerTestRuntime({})).toBe("podman");
  });

  test("a found runtime that runs only Windows containers is skipped", () => {
    runtimeAnswering(0, { name: "docker", stdout: " Server Version: 29.1.0\n OSType: windows" });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(containerTestRuntime({})).toBeNull();
      expect(warn.mock.calls[0]?.[0]).toContain("docker runs Windows containers");
    } finally {
      warn.mockRestore();
    }
  });

  test("a named runtime is used without asking its daemon", () => {
    runtimeAnswering(125);
    expect(containerTestRuntime({ [CONTAINER_RUNTIME_ENV]: "podman" })).toBe("podman");
  });
});
