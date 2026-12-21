/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { useEffect, useState } from "react";
import { Box, Static, render } from "ink";

import { BRAND_ACCENT } from "../brand/palette";
import { useSpinnerFrame } from "../lib/components/spinner";
import type {
  InstallExecution,
  InstallPlan,
  InstallPlanItem,
  InstallRequirementResult,
  InstallUpdateWarning,
} from "../lib/install";
import { runInstallPlan } from "../lib/install";
import { holdWarnings } from "../lib/live-progress";
import { firstLine, formatDuration } from "./install-output";
import { RunningStepRow, StepRow } from "./install-steps";
import { Text } from "../lib/components/text";
import { errorMessage } from "../runtime/error-message";

type Execution = InstallExecution;

interface FinishedRow {
  item: InstallPlanItem;
  result: InstallRequirementResult;
  durationMs: number;
}

interface UpdatesSummary {
  count: number;
  warnings: InstallUpdateWarning[];
  durationMs: number;
}

type LogEntry = { key: string; updates: UpdatesSummary } | (FinishedRow & { key: string });

const STATUS_WORD: Record<InstallRequirementResult["status"], string> = {
  skipped: "present",
  installed: "installed",
  failed: "failed",
};

function ResultRow({ row, labelWidth }: { row: FinishedRow; labelWidth: number }) {
  const failed = row.result.status === "failed";
  const duration = formatDuration(row.durationMs);
  return (
    <Text wrap="truncate-end">
      {"  "}
      {failed ? <Text color="red">✗</Text> : <Text color={BRAND_ACCENT}>✓</Text>}{" "}
      {row.item.label.padEnd(labelWidth)}
      {"  "}
      {failed ? <Text color="red">failed</Text> : STATUS_WORD[row.result.status]}
      {duration ? <Text dimColor>{`  ${duration}`}</Text> : null}
      {failed ? <Text dimColor>{`  ${firstLine(row.result.error)}`}</Text> : null}
    </Text>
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

function LiveRow({
  item,
  startedAt,
  labelWidth,
  done,
  total,
}: {
  item: InstallPlanItem;
  startedAt: number;
  labelWidth: number;
  done: number;
  total: number;
}) {
  const spinner = useSpinnerFrame(true);
  const duration = formatDuration(useElapsedMs(startedAt));
  return (
    <Box justifyContent="space-between">
      <Text wrap="truncate-end">
        {"  "}
        <Text color={BRAND_ACCENT}>{spinner}</Text> {item.label.padEnd(labelWidth)}
        {"  "}
        <Text dimColor>
          {item.command}
          {duration ? `  ${duration}` : ""}
        </Text>
      </Text>
      <Box flexShrink={0} marginLeft={2}>
        <Text dimColor>
          {done} / {total}
        </Text>
      </Box>
    </Box>
  );
}

function UpdatesRows({ updates }: { updates: UpdatesSummary }) {
  return (
    <Box flexDirection="column">
      <StepRow
        step={{
          label: "updating present tools",
          report: {
            status: updates.warnings.length > 0 ? "warn" : "ok",
            result: `${updates.count} checked`,
          },
          durationMs: updates.durationMs,
        }}
      />
      {updates.warnings.map((warning) => (
        <StepRow
          key={warning.id}
          step={{
            label: warning.label,
            report: { status: "warn", result: `update failed: ${firstLine(warning.error)}` },
            durationMs: 0,
          }}
        />
      ))}
    </Box>
  );
}

type ViewOutcome = { ok: true; execution: Execution } | { ok: false; error: unknown };

export function InstallExecutionView({
  plan,
  onDone,
  onError,
}: {
  plan: InstallPlan;
  onDone: (execution: Execution) => void;
  /** The run itself rejected; without it the error is reported as a failed execution. */
  onError?: (error: unknown) => void;
}) {
  const [log, setLog] = useState<LogEntry[]>([]);
  const [running, setRunning] = useState<
    | { kind: "item"; item: InstallPlanItem; startedAt: number }
    | { kind: "updates"; startedAt: number }
  >();
  const [outcome, setOutcome] = useState<ViewOutcome>();
  const labelWidth = Math.max(0, ...plan.requirements.map((item) => item.label.length));

  useEffect(() => {
    let active = true;
    const startedAt = new Map<string, number>();
    let updatesStartedAt = 0;
    let updatesCount = 0;
    runInstallPlan(plan, {
      onUpdatesStart: (count) => {
        updatesStartedAt = Date.now();
        updatesCount = count;
        if (active) setRunning({ kind: "updates", startedAt: updatesStartedAt });
      },
      onUpdatesEnd: (warnings) => {
        if (!active) return;
        setRunning(undefined);
        const updates = {
          count: updatesCount,
          warnings,
          durationMs: Date.now() - updatesStartedAt,
        };
        setLog((current) => [...current, { key: "updates", updates }]);
      },
      onStart: (item) => {
        const now = Date.now();
        startedAt.set(item.id, now);
        if (active && !item.satisfied) setRunning({ kind: "item", item, startedAt: now });
      },
      onProgress: (item, result) => {
        const durationMs = Date.now() - (startedAt.get(item.id) ?? Date.now());
        if (!active) return;
        setRunning(undefined);
        setLog((current) => [...current, { key: item.id, item, result, durationMs }]);
      },
    }).then(
      (execution) => {
        if (active) setOutcome({ ok: true, execution });
      },
      (error: unknown) => {
        if (active) setOutcome({ ok: false, error });
      },
    );
    return () => {
      active = false;
    };
  }, [plan]);

  // Report only after the last row is committed, so unmounting cannot drop it.
  useEffect(() => {
    if (!outcome) return;
    if (outcome.ok) onDone(outcome.execution);
    else if (onError) onError(outcome.error);
    else {
      const error = errorMessage(outcome.error);
      onDone({ ok: false, results: [{ id: "install", status: "failed", verified: false, error }] });
    }
  }, [outcome, onDone, onError]);

  const done = log.filter((entry) => "item" in entry).length;
  const renderEntry = (entry: LogEntry) =>
    "updates" in entry ? (
      <UpdatesRows key={entry.key} updates={entry.updates} />
    ) : (
      <ResultRow key={entry.key} row={entry} labelWidth={labelWidth} />
    );
  const latest = log.at(-1);
  // The latest row stays dynamic: an empty final frame makes Ink print a blank line on unmount.
  return (
    <Box flexDirection="column">
      <Static items={log.slice(0, -1)}>{renderEntry}</Static>
      {latest ? renderEntry(latest) : null}
      {running?.kind === "item" ? (
        <LiveRow
          key={running.item.id}
          item={running.item}
          startedAt={running.startedAt}
          labelWidth={labelWidth}
          done={done}
          total={plan.requirements.length}
        />
      ) : running?.kind === "updates" ? (
        <RunningStepRow label="updating present tools" startedAt={running.startedAt} />
      ) : null}
    </Box>
  );
}

/** Renders the requirement rows; rejects when the run itself throws, after unmounting. */
export async function renderInstallExecution(plan: InstallPlan): Promise<Execution> {
  return new Promise((resolve, reject) => {
    let app: ReturnType<typeof render> | undefined;
    const releaseNotices = holdWarnings();
    const finish = (execution: Execution) => {
      app?.unmount();
      releaseNotices();
      resolve(execution);
    };
    const fail = (error: unknown) => {
      app?.unmount();
      releaseNotices();
      reject(error);
    };
    try {
      app = render(<InstallExecutionView plan={plan} onDone={finish} onError={fail} />);
    } catch (error) {
      fail(error);
    }
  });
}
