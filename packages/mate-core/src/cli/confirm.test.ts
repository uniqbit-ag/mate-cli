import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, test } from "bun:test";

import { confirmPrompt } from "../lib/components/confirm-prompt";

function createTtyInput(): NodeJS.ReadStream & PassThrough {
  const stdin = new PassThrough() as NodeJS.ReadStream & PassThrough;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  (stdin as NodeJS.ReadStream & { ref: () => typeof stdin }).ref = () => stdin;
  (stdin as NodeJS.ReadStream & { unref: () => typeof stdin }).unref = () => stdin;
  return stdin;
}

function createPipeInput(): NodeJS.ReadStream & PassThrough {
  const stdin = new PassThrough() as NodeJS.ReadStream & PassThrough;
  stdin.isTTY = false;
  (stdin as NodeJS.ReadStream & { ref: () => typeof stdin }).ref = () => stdin;
  (stdin as NodeJS.ReadStream & { unref: () => typeof stdin }).unref = () => stdin;
  return stdin;
}

function createTtyOutput(): NodeJS.WriteStream & PassThrough {
  const stream = new PassThrough() as NodeJS.WriteStream & PassThrough;
  stream.isTTY = true;
  stream.columns = 80;
  stream.rows = 24;
  return stream;
}

async function runConfirmShowing(
  keys: readonly string[],
  defaultYes?: boolean,
): Promise<{ result: boolean; shown: string | undefined }> {
  const stdin = createTtyInput();
  const stdout = createTtyOutput();
  const stderr = createTtyOutput();
  let written = "";
  stdout.on("data", (chunk) => (written += String(chunk)));
  const promise = confirmPrompt("Continue?", {
    stdin,
    stdout,
    stderr,
    defaultYes,
    inputGuardMs: 0,
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const key of keys) stdin.write(key);

  const result = await promise;
  const shown = stripVTControlCharacters(written)
    .split("▸")
    .at(-1)
    ?.match(/^\s*(\w+)/)?.[1];
  return { result, shown };
}

async function runConfirm(keys: readonly string[], defaultYes?: boolean): Promise<boolean> {
  return (await runConfirmShowing(keys, defaultYes)).result;
}

describe("confirmPrompt", () => {
  test("returns true when Y is pressed", async () => {
    await expect(runConfirm(["Y"])).resolves.toBe(true);
  });

  test("returns true after navigating to Yes and pressing enter", async () => {
    await expect(runConfirm(["\x1b[C", "\r"])).resolves.toBe(true);
  });

  test("returns false after navigating back to No and pressing enter", async () => {
    await expect(runConfirm(["\x1b[C", "\x1b[D", "\r"])).resolves.toBe(false);
  });

  test("returns false after navigating from default Yes to No", async () => {
    await expect(runConfirm(["\x1b[C", "\r"], true)).resolves.toBe(false);
  });

  test.each([
    { keys: ["y"], defaultYes: false, label: "Yes" },
    { keys: ["n"], defaultYes: true, label: "No" },
    { keys: ["q"], defaultYes: true, label: "No" },
    { keys: ["\x1b"], defaultYes: true, label: "No" },
    { keys: ["\x03", "\r"], defaultYes: true, label: "No" },
    { keys: ["\r"], defaultYes: false, label: "No" },
    { keys: ["\r"], defaultYes: true, label: "Yes" },
  ])("$keys from defaultYes=$defaultYes ends on ▸ $label", async ({ keys, defaultYes, label }) => {
    await expect(runConfirmShowing(keys, defaultYes)).resolves.toEqual({
      result: label === "Yes",
      shown: label,
    });
  });

  test("discards Enter typed before the input guard elapses", async () => {
    const stdin = createTtyInput();
    const stdout = createTtyOutput();
    const stderr = createTtyOutput();
    const promise = confirmPrompt("Continue?", {
      stdin,
      stdout,
      stderr,
      defaultYes: true,
      inputGuardMs: 300,
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 350));
    stdin.write("n");

    await expect(promise).resolves.toBe(false);
  });

  async function runPiped(input: string, defaultYes?: boolean) {
    const stdin = createPipeInput();
    const stdout = createTtyOutput();
    const stderr = createTtyOutput();
    let written = "";
    stderr.on("data", (chunk) => (written += String(chunk)));
    const promise = confirmPrompt("Continue?", { stdin, stdout, stderr, defaultYes });

    stdin.end(input);

    const result = await promise;
    return { result, written };
  }

  test("returns true for piped non-TTY stdin", async () => {
    expect((await runPiped("y\n")).result).toBe(true);
  });

  test("accepts yes for piped non-TTY stdin", async () => {
    expect((await runPiped("yes\n")).result).toBe(true);
  });

  test("empty piped line follows the default", async () => {
    await expect(runPiped("\n")).resolves.toEqual({ result: false, written: "Continue? [y/N] " });
    await expect(runPiped("\n", true)).resolves.toEqual({
      result: true,
      written: "Continue? [Y/n] ",
    });
  });

  test("returns false immediately in CI for ambient non-TTY stdin", async () => {
    const stdout = createTtyOutput();
    const stderr = createTtyOutput();
    const previousCi = process.env.CI;
    process.env.CI = "true";

    try {
      await expect(confirmPrompt("Continue?", { stdout, stderr })).resolves.toBe(false);
    } finally {
      if (previousCi === undefined) {
        delete process.env.CI;
      } else {
        process.env.CI = previousCi;
      }
    }
  });
});
