import { describe, expect, test } from "bun:test";

import { gitProgram } from "./git-program";

describe("gitProgram", () => {
  test("is plain git outside Windows", () => {
    expect(gitProgram({}, "linux")).toBe("git");
  });

  test("is the first git on an absolute PATH entry on Windows", () => {
    const env = { Path: '.;acme;"C:\\Acme Tools";C:\\Git\\cmd' };
    const git = "C:\\Git\\cmd\\git.exe";
    expect(gitProgram(env, "win32", (file) => file === git || !/^C:/.test(file))).toBe(git);
  });

  test("throws when Git is not installed", () => {
    expect(() => gitProgram({ Path: "." }, "win32", () => true)).toThrow("git is not on PATH");
  });
});
