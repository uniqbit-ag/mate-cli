/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { useEffect, useState } from "react";
import { Box, render } from "ink";

import { print } from "./print";
import { BRAND_ACCENT } from "../brand/palette";
import { useSpinnerFrame } from "../lib/components/spinner";
import { firstLine, formatDuration, type StepOutcome, type StepStatus } from "./install-output";
import { Text } from "../lib/components/text";
import { errorMessage } from "../runtime/error-message";

export interface StepReport extends StepOutcome {
  /** Lines shown under the row, e.g. a requirement whose check threw. */
  details?: string[];
}

/** Reports the install steps that are not requirement rows: plugins, check, sync. */
export interface InstallReporter {
  /** A plain line above the steps: the header, the plan before the prompt. */
  line(text: string): void;
  /**
   * Shows `label` as running while `run` runs, then its outcome. A throw shows the row
   * as failed and is rethrown for the command's failure block.
   */
  step<T>(label: string, run: () => Promise<T>, describe: (value: T) => StepReport): Promise<T>;
}

const PLAIN_PREFIX: Record<StepStatus, string> = { ok: "", warn: "warning: ", fail: "failed: " };

/** Without a TTY: one plain line per finished step, no colour and no spinner. */
export function createPlainReporter(write: (line: string) => void = print.info): InstallReporter {
  return {
    line: write,
    async step(label, run, describe) {
      const startedAt = Date.now();
      let report: StepReport;
      let value;
      try {
        value = await run();
        report = describe(value);
      } catch (error) {
        write(`${label}: failed: ${firstLine(errorMessage(error))}`);
        throw error;
      }
      const duration = formatDuration(Date.now() - startedAt);
      const prefix = PLAIN_PREFIX[report.status];
      write(`${label}: ${prefix}${report.result ?? "done"}${duration ? ` (${duration})` : ""}`);
      for (const detail of report.details ?? []) write(`  ${detail}`);
      return value;
    },
  };
}

interface FinishedStep {
  label: string;
  report: StepReport;
  durationMs: number;
}

const MARK: Record<StepStatus, { symbol: string; color: string }> = {
  ok: { symbol: "✓", color: BRAND_ACCENT },
  warn: { symbol: "!", color: "yellow" },
  fail: { symbol: "✗", color: "red" },
};

export function StepRow({ step }: { step: FinishedStep }) {
  const { status, result, details } = step.report;
  const duration = formatDuration(step.durationMs);
  const mark = <Text color={MARK[status].color}>{MARK[status].symbol}</Text>;
  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        {"  "}
        {mark} {step.label}
        {result ? (
          <Text>
            {"  "}
            {status === "fail" ? <Text color="red">{result}</Text> : result}
          </Text>
        ) : null}
        {duration ? <Text dimColor>{`  ${duration}`}</Text> : null}
      </Text>
      {(details ?? []).map((detail) => (
        <Text key={detail} dimColor wrap="truncate-end">
          {`      ${detail}`}
        </Text>
      ))}
    </Box>
  );
}

function useElapsedMs(startedAt: number): number {
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now - startedAt;
}

export function RunningStepRow({ label, startedAt }: { label: string; startedAt: number }) {
  const spinner = useSpinnerFrame(true);
  const duration = formatDuration(useElapsedMs(startedAt));
  return (
    <Text wrap="truncate-end">
      {"  "}
      <Text color={BRAND_ACCENT}>{spinner}</Text> {label}
      {duration ? <Text dimColor>{`  ${duration}`}</Text> : null}
    </Text>
  );
}

type StepResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

export function StepView<T>({
  label,
  run,
  describe,
  onDone,
}: {
  label: string;
  run: () => Promise<T>;
  describe: (value: T) => StepReport;
  onDone: (result: StepResult<T>) => void;
}) {
  const [startedAt] = useState(() => Date.now());
  const [finished, setFinished] = useState<{ step: FinishedStep; result: StepResult<T> }>();

  useEffect(() => {
    let active = true;
    const settle = (report: StepReport, result: StepResult<T>) => {
      if (!active) return;
      setFinished({
        step: { label, report, durationMs: Date.now() - startedAt },
        result,
      });
    };
    run().then(
      (value) => {
        let report: StepReport;
        try {
          report = describe(value);
        } catch (error) {
          settle({ status: "fail", result: firstLine(errorMessage(error)) }, { ok: false, error });
          return;
        }
        settle(report, { ok: true, value });
      },
      (error: unknown) =>
        settle({ status: "fail", result: firstLine(errorMessage(error)) }, { ok: false, error }),
    );
    return () => {
      active = false;
    };
  }, [run, describe, label, startedAt]);

  // Report only after the finished row is committed, so unmounting cannot drop it.
  useEffect(() => {
    if (finished) onDone(finished.result);
  }, [finished, onDone]);

  return (
    <Box flexDirection="column">
      {finished ? (
        <StepRow step={finished.step} />
      ) : (
        <RunningStepRow label={label} startedAt={startedAt} />
      )}
    </Box>
  );
}

/** In a TTY: a spinner row with elapsed time per step, then a ✓, ! or ✗ row. */
export function createTtyReporter(): InstallReporter {
  return {
    line: (text) => print.info(text),
    step<T>(label: string, run: () => Promise<T>, describe: (value: T) => StepReport) {
      return new Promise<T>((resolve, reject) => {
        let app: ReturnType<typeof render> | undefined;
        const onDone = (result: StepResult<T>) => {
          app?.unmount();
          if (result.ok) resolve(result.value);
          else reject(result.error);
        };
        app = render(<StepView label={label} run={run} describe={describe} onDone={onDone} />);
      });
    },
  };
}
