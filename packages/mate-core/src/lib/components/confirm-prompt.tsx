/** @jsxRuntime automatic */
/** @jsxImportSource react */
import readline from "node:readline";
import { Box, render as inkRender } from "ink";
import { useEffect } from "react";

import { BRAND_ACCENT } from "../../brand/palette";
import { Text } from "./text";
import { WizardFooter } from "./wizard-footer";

function Choice({ label, selected }: { label: string; selected: boolean }) {
  return (
    <Text>
      <Text color={BRAND_ACCENT}>{selected ? "▸" : " "}</Text>{" "}
      <Text bold={selected} dimColor={!selected}>
        {label}
      </Text>
    </Text>
  );
}

interface ConfirmPromptAppProps {
  question: string;
  yesSelected: boolean;
  onMounted?: () => void;
}

export function ConfirmPromptApp({ question, yesSelected, onMounted }: ConfirmPromptAppProps) {
  useEffect(() => {
    onMounted?.();
  }, [onMounted]);

  return (
    <Box flexDirection="column" width="100%">
      <Text>
        <Text color={BRAND_ACCENT}>?</Text> <Text bold>{question}</Text>
        {"  "}
        <Choice label="Yes" selected={yesSelected} />
        {"  "}
        <Choice label="No" selected={!yesSelected} />
      </Text>
      <WizardFooter hint="y yes · n no · ← → navigate · enter confirm · q cancel" />
    </Box>
  );
}

export interface ConfirmPromptDeps {
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
  render?: typeof inkRender;
  /** Preselect Yes; Enter (interactive) or an empty line (piped) then confirms. */
  defaultYes?: boolean;
  /** Keys arriving this soon after mount are dropped, so input typed before the prompt cannot answer it. */
  inputGuardMs?: number;
}

const DEFAULT_INPUT_GUARD_MS = 150;

export function confirmPrompt(question: string, deps: ConfirmPromptDeps = {}): Promise<boolean> {
  const stdin = deps.stdin ?? (process.stdin as NodeJS.ReadStream);
  const stdout = deps.stdout ?? (process.stdout as NodeJS.WriteStream);
  const stderr = deps.stderr ?? (process.stderr as NodeJS.WriteStream);
  const renderFn = deps.render ?? inkRender;
  const defaultYes = deps.defaultYes ?? false;
  const inputGuardMs = deps.inputGuardMs ?? DEFAULT_INPUT_GUARD_MS;

  if (!stdin.isTTY) {
    // CI should never try to prompt on the ambient process stdin.
    if (process.env.CI && deps.stdin === undefined) {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      stderr.write(`${question} ${defaultYes ? "[Y/n]" : "[y/N]"} `);

      if (!stdin.readable) {
        resolve(false);
        return;
      }

      stdin.resume();
      (stdin as NodeJS.ReadStream & { ref?: () => void }).ref?.();

      const rl = readline.createInterface({
        input: stdin,
        terminal: false,
      });

      let settled = false;

      const cleanup = () => {
        stdin.off("end", onEnd);
        stdin.off("error", onError);
        rl.off("close", onClose);
        rl.close();
      };

      const settle = (result: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const onEnd = () => settle(false);
      const onError = () => settle(false);
      const onClose = () => settle(false);

      rl.once("line", (line) => {
        const answer = line.trim().toLowerCase();
        settle(answer === "" ? defaultYes : answer === "y" || answer === "yes");
      });
      rl.once("close", onClose);
      stdin.once("end", onEnd);
      stdin.once("error", onError);
    });
  }

  return new Promise((resolve) => {
    let yesSelected = defaultYes;
    let settled = false;
    let acceptInputAt = Number.POSITIVE_INFINITY;
    let rendered!: ReturnType<typeof renderFn>;

    const cleanup = () => {
      rendered.unmount();
      stdin.off("data", onData);
      stdin.pause();
      stdin.setRawMode?.(false);
      (stdin as NodeJS.ReadStream & { unref?: () => void }).unref?.();
      clearInterval(keepAlive);
    };

    const doResolve = (result: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const rerender = (nextYesSelected: boolean) => {
      yesSelected = nextYesSelected;
      rendered.rerender(
        <ConfirmPromptApp question={question} yesSelected={yesSelected} onMounted={onMounted} />,
      );
    };

    const answer = (result: boolean) => {
      if (settled) return;
      rerender(result);
      doResolve(result);
    };

    const onData = (chunk: string) => {
      // Raw mode turns Ctrl+C into "\x03" instead of SIGINT.
      if (chunk === "\x03") {
        answer(false);
        return;
      }
      if (Date.now() < acceptInputAt) return;

      if (chunk === "y" || chunk === "Y") {
        answer(true);
      } else if (chunk === "n" || chunk === "N" || chunk === "q" || chunk === "Q") {
        answer(false);
      } else if (chunk === "\r" || chunk === "\n") {
        answer(yesSelected);
      } else if (
        chunk === "\x1b[C" ||
        chunk === "\x1b[D" ||
        chunk === "\x1b[A" ||
        chunk === "\x1b[B" ||
        chunk === "[C" ||
        chunk === "[D" ||
        chunk === "[A" ||
        chunk === "[B"
      ) {
        rerender(!yesSelected);
      } else if (chunk === "\x1b") {
        answer(false);
      }
    };

    stdin.setEncoding("utf8");
    stdin.resume();
    (stdin as NodeJS.ReadStream & { ref?: () => void }).ref?.();
    stdin.setRawMode?.(true);

    const keepAlive = setInterval(() => {}, 1 << 30);

    const onMounted = () => {
      acceptInputAt = Date.now() + inputGuardMs;
      stdin.read();
      stdin.on("data", onData);
    };

    rendered = renderFn(
      <ConfirmPromptApp question={question} yesSelected={yesSelected} onMounted={onMounted} />,
      { stdin, stdout, stderr },
    );

    rendered.waitUntilExit().then(() => {
      if (!settled) {
        doResolve(false);
      }
    });
  });
}
