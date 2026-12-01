/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { Box, render as inkRender } from "ink";
import React, { useEffect } from "react";
import { SelectMenu, type SelectMenuItem } from "./select-menu";
import { WizardFooter } from "./wizard-footer";
import { WizardHeader } from "./wizard-header";

export interface SelectOneOptions {
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
}

interface SelectOneConfig<T> {
  title: string;
  toItem: (value: T) => SelectMenuItem;
}

/** Raw mode turns Ctrl+C into "\x03" instead of SIGINT, so it cancels like q and escape. */
function parseSelectOneInput(input: string): "submit" | "cancel" | "up" | "down" | null {
  if (input === "\r" || input === "\n") return "submit";
  if (input === "\x1b[A" || input === "[A") return "up";
  if (input === "\x1b[B" || input === "[B") return "down";
  if (input === "\x1b" || input === "\x03" || input.toLowerCase() === "q") return "cancel";
  return null;
}

interface SelectOneAppProps {
  title: string;
  items: SelectMenuItem[];
  activeIndex: number;
  onMounted?: () => void;
}

function SelectOneApp({
  title,
  items,
  activeIndex,
  onMounted,
}: SelectOneAppProps): React.JSX.Element {
  useEffect(() => {
    onMounted?.();
  }, [onMounted]);

  return (
    <Box flexDirection="column" width="100%">
      <WizardHeader title={title} step={0} totalSteps={1} />
      <Box marginTop={1} flexDirection="column">
        <SelectMenu items={items} activeIndex={activeIndex} />
      </Box>
      <WizardFooter hint="↑↓ navigate · enter select · q cancel" />
    </Box>
  );
}

/** Terminal menu that picks one of `values`; null when cancelled. */
export async function selectOne<T>(
  values: T[],
  config: SelectOneConfig<T>,
  options: SelectOneOptions = {},
): Promise<T | null> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error("Select menu requires a TTY.");
  }

  const items = values.map(config.toItem);
  let activeIndex = 0;
  let finalResult: T | null = null;
  let rendered: ReturnType<typeof inkRender> | undefined;

  stdin.resume();
  (stdin as NodeJS.ReadStream & { ref?: () => void }).ref?.();
  const keepAlive = setInterval(() => {}, 1 << 30);

  const cleanup = () => {
    clearInterval(keepAlive);
    stdin.off("data", onData);
    stdin.pause();
    stdin.setRawMode?.(false);
    (stdin as NodeJS.ReadStream & { unref?: () => void }).unref?.();
  };

  const app = () => (
    <SelectOneApp
      title={config.title}
      items={items}
      activeIndex={activeIndex}
      onMounted={onMounted}
    />
  );

  const onMounted = () => {
    stdin.on("data", onData);
  };

  const onData = (chunk: string) => {
    const action = parseSelectOneInput(chunk);
    if (!action) return;
    if (action === "up" || action === "down") {
      activeIndex = (activeIndex + (action === "up" ? -1 : 1) + items.length) % items.length;
      rendered?.rerender(app());
      return;
    }
    // Ink resolves exit only after a stdout flush; later keys must not overwrite the choice.
    stdin.off("data", onData);
    finalResult = action === "submit" ? (values[activeIndex] ?? null) : null;
    rendered?.unmount();
  };

  stdin.setEncoding("utf8");
  stdin.setRawMode?.(true);

  rendered = inkRender(app(), { stdin, stdout, stderr });
  return rendered
    .waitUntilExit()
    .then(() => finalResult)
    .finally(cleanup);
}
