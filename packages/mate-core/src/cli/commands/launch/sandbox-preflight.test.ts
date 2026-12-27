import { describe, expect, test } from "bun:test";
import { constants } from "node:fs";
import path from "node:path";

import { sandboxAccessWarning } from "./sandbox-preflight";

const HOME = path.normalize("/home/ada");

function denying(...blocked: string[]) {
  const calls: [string, number][] = [];
  const access = async (target: string, mode: number) => {
    calls.push([target, mode]);
    if (blocked.includes(target)) throw Object.assign(new Error("no"), { code: "EPERM" });
  };
  return { access, calls };
}

// nono, the sandbox this is about, runs on macOS and Linux only.
describe.skipIf(process.platform === "win32")("sandboxAccessWarning", () => {
  test("is silent when every path is reachable", async () => {
    const { access, calls } = denying();

    expect(await sandboxAccessWarning({ home: HOME, access })).toBeUndefined();
    expect(calls).toEqual([
      [path.normalize("/home/ada/.mate/runtime/bin/mate"), constants.X_OK],
      [path.normalize("/home/ada/.mate"), constants.W_OK],
      [path.normalize("/home/ada/.local/share/openspec"), constants.R_OK],

      [path.normalize("/home/ada/.config/openspec"), constants.R_OK],
    ]);
  });

  test("names the blocked paths and the nono profile entries on EPERM", async () => {
    const { access } = denying(path.normalize("/home/ada/.mate/runtime/bin/mate"));

    const warning = await sandboxAccessWarning({ home: HOME, access });

    expect(warning).toContain(path.normalize("/home/ada/.mate/runtime/bin/mate"));
    expect(warning).toContain(
      '"read": ["$HOME/.mate", "$HOME/.local/share/openspec", "$HOME/.config/openspec"]',
    );
    expect(warning).toContain('"allow": ["$HOME/.mate"]');
    expect(warning).toContain("restart pi");
  });

  test("treats EACCES as blocked too", async () => {
    const access = async () => {
      throw Object.assign(new Error("no"), { code: "EACCES" });
    };

    expect(await sandboxAccessWarning({ home: HOME, access })).toContain(
      path.normalize("/home/ada/.mate"),
    );
  });

  test("skips a path that does not exist", async () => {
    const access = async (target: string) => {
      if (target.endsWith("openspec")) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    };

    expect(await sandboxAccessWarning({ home: HOME, access })).toBeUndefined();
  });

  test("checks the openspec config dir XDG_CONFIG_HOME points at", async () => {
    const { access, calls } = denying();

    await sandboxAccessWarning({ home: HOME, access, env: { XDG_CONFIG_HOME: "/c" } });

    expect(calls).toContainEqual([path.normalize("/c/openspec"), constants.R_OK]);
  });

  test("names the XDG dirs in the profile advice, not the hardcoded defaults", async () => {
    const { access } = denying(path.normalize("/c/openspec"), path.normalize("/x/openspec"));

    const warning = await sandboxAccessWarning({
      home: HOME,
      access,
      env: { XDG_CONFIG_HOME: "/c", XDG_DATA_HOME: "/x" },
    });

    expect(warning).toContain(JSON.stringify(path.normalize("/c/openspec")));
    expect(warning).toContain(JSON.stringify(path.normalize("/x/openspec")));
    expect(warning).not.toContain("$HOME/.config/openspec");
    expect(warning).not.toContain("$HOME/.local/share/openspec");
  });

  test("names a blocked openspec config dir", async () => {
    const { access } = denying(path.normalize("/home/ada/.config/openspec"));

    expect(await sandboxAccessWarning({ home: HOME, access, env: {} })).toContain(
      `blocks ${path.normalize("/home/ada/.config/openspec")}`,
    );
  });

  test("checks the openspec data dir XDG_DATA_HOME points at", async () => {
    const { access, calls } = denying();

    await sandboxAccessWarning({ home: HOME, access, env: { XDG_DATA_HOME: "/x" } });

    expect(calls.map(([target]) => target)).toContain(path.normalize("/x/openspec"));
  });

  test("never builds a relative openspec path when HOME is unset", async () => {
    const saved = process.env.HOME;
    delete process.env.HOME;
    const { access, calls } = denying();
    try {
      await sandboxAccessWarning({ access });
    } finally {
      if (saved !== undefined) process.env.HOME = saved;
    }

    expect(calls.every(([target]) => path.isAbsolute(target))).toBe(true);
  });
});
