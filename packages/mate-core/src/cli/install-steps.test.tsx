/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { render } from "ink";

import { StepView, createPlainReporter, type StepReport } from "./install-steps";

/** Renders into a fake 80-column stream and returns every frame Ink wrote, ANSI stripped. */
function captureStep<T>(run: () => Promise<T>, describe: (value: T) => StepReport) {
  const stdout = Object.assign(new EventEmitter(), {
    columns: 80,
    rows: 24,
    frames: [] as string[],
    write(chunk: string) {
      stdout.frames.push(Bun.stripANSI(chunk));
      return true;
    },
  });
  const done = new Promise<boolean>((resolve) => {
    const app = render(
      <StepView
        label="plugins"
        run={run}
        describe={describe}
        onDone={(result) => {
          app.unmount();
          resolve(result.ok);
        }}
      />,
      { stdout: stdout as unknown as NodeJS.WriteStream, debug: true, patchConsole: false },
    );
  });
  return { done, output: () => stdout.frames.join("") };
}

describe("StepView", () => {
  test("a running step shows a spinner, then a ✓ row with its result", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const view = captureStep(
      () => gate,
      () => ({ status: "ok", result: "2 unchanged, 1 installed" }),
    );

    await Bun.sleep(50);
    expect(view.output()).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] plugins/);

    release();
    expect(await view.done).toBe(true);
    expect(view.output()).toMatch(/✓ plugins\s+2 unchanged, 1 installed/);
  });

  test("a throwing step shows ✗ with the first error line", async () => {
    const view = captureStep(
      () => Promise.reject(new Error("npm exploded\nstack")),
      () => ({ status: "ok" }),
    );
    expect(await view.done).toBe(false);
    expect(view.output()).toMatch(/✗ plugins\s+npm exploded/);
    expect(view.output()).not.toContain("stack");
  });

  test("a warning step shows ! and its details", async () => {
    const view = captureStep(
      async () => 1,
      () => ({ status: "warn", result: "4 checked", details: ["Acme: check failed: denied"] }),
    );
    await view.done;
    expect(view.output()).toMatch(/! plugins\s+4 checked/);
    expect(view.output()).toContain("Acme: check failed: denied");
  });
});

describe("createPlainReporter", () => {
  test("writes one line per finished step, details indented", async () => {
    const lines: string[] = [];
    const reporter = createPlainReporter((line) => lines.push(line));
    await reporter.step(
      "checking requirements",
      async () => 3,
      (n) => ({ status: "warn", result: `${n} checked`, details: ["Acme: check failed"] }),
    );
    expect(lines).toEqual(["checking requirements: warning: 3 checked", "  Acme: check failed"]);
  });

  test("a throwing step writes its failure and rethrows", async () => {
    const lines: string[] = [];
    const reporter = createPlainReporter((line) => lines.push(line));
    await expect(
      reporter.step(
        "plugins",
        () => Promise.reject(new Error("offline\nmore")),
        () => ({ status: "ok" }),
      ),
    ).rejects.toThrow("offline");
    expect(lines).toEqual(["plugins: failed: offline"]);
  });
});
