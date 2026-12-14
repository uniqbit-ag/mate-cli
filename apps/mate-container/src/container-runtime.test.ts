import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

  function podmanAnswering(info: number): void {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), "mate-runtime-"));
    const script = `#!/bin/sh\n[ "$1" = info ] || exit 0\necho "acme: cannot connect" >&2\nexit ${info}\n`;
    fs.writeFileSync(path.join(bin, "podman"), script, { mode: 0o755 });
    process.env.PATH = bin;
  }

  test("a found runtime whose daemon does not answer is skipped, with the reason", () => {
    podmanAnswering(125);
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
    podmanAnswering(0);
    expect(containerTestRuntime({})).toBe("podman");
  });

  test("a named runtime is used without asking its daemon", () => {
    podmanAnswering(125);
    expect(containerTestRuntime({ [CONTAINER_RUNTIME_ENV]: "podman" })).toBe("podman");
  });
});
