import { useNavigate } from "@tanstack/react-router";
import type {
  StudioChange,
  StudioPath,
  StudioSubmittedChange,
  Workflow,
} from "@uniqbit/mate-core/studio";
import { useState } from "react";

import { PathSteps } from "../../components/path-steps";
import { Button } from "../../components/ui/button";
import {
  Age,
  CommandLine,
  Count,
  EmptyNote,
  ListCard,
  PAGE_PAD,
  Pills,
  Progress,
  ROW,
  StatusWord,
  type Marker,
} from "../../components/view-parts";
import { cn } from "../../lib/cn";
import { PanelHead, PanelSection, SidePanel } from "../../shell/panel";
import {
  ArtifactReader,
  Artifacts,
  type ReaderView,
  useChangedSinceReview,
  useFollowVaultTree,
  useReviewedMarks,
} from "./artifacts";
import { UpdateNotice } from "./update-notice";
import {
  activeChanges,
  CHANGE_GROUPS,
  changeGroup,
  changePath,
  changeProgress,
  changeStep,
  changeWorkflow,
  GROUP_TITLES,
  groupChanges,
  type ChangeGroup,
} from "./change-group";

type Filter = "all" | ChangeGroup | "submitted";

const SUBMITTED_TITLE = "Awaiting publication";

const NONE_SUBMITTED: StudioSubmittedChange[] = [];

const GROUP_HINTS: Record<ChangeGroup, string> = {
  "needs-you": "Review or fix before the build goes on",
  building: "Some tasks are done; others remain",
  ready: "Every task is done",
};

/** A change's status word and marker shape. */
function status(change: StudioChange): { marker: Marker; word: string } {
  if (change.valid === false) return { marker: "issue", word: "Invalid" };
  const group = changeGroup(change);
  // Without a plan there are no tasks to count: its stage is its status.
  if (change.planned === false) {
    const stage = change.position?.stage;
    if (!stage) return { marker: "idle", word: change.dropped ? "Dropped" : "Not placed" };
    if (group === "ready") return { marker: "done", word: stage.label };
    return { marker: stage.kind === "review" ? "review" : "build", word: stage.label };
  }
  // Lilac is the Human review stage, as on the Workflow map; a plan without tasks is unfinished.
  if (group === "needs-you") {
    return (change.totalTasks ?? 0) === 0
      ? { marker: "warn", word: "No tasks" }
      : { marker: "review", word: "Review" };
  }
  if (group === "building") return { marker: "build", word: GROUP_TITLES.building };
  return { marker: "done", word: "Ready" };
}

function ChangeDetail({
  change,
  workflow,
  companion,
  reading,
  onRead,
}: {
  change: StudioChange;
  /** The Delivery Path the server resolved; none when absent. */
  workflow?: Workflow | null;
  companion?: string;
  /** The artifact open to read and how, or `null` for the change's summary. */
  reading: { path: string; view: ReaderView } | null;
  onRead: (path: string | null, view?: ReaderView) => void;
}) {
  // The artifacts follow the companion (studio-change-review); the rest stays as collected.
  useFollowVaultTree(companion);
  const changed = useChangedSinceReview(companion, change);
  const step = changeStep(change, workflow);
  const path = changePath(workflow);
  const progress = changeProgress(change);
  const { marker, word } = status(change);
  const artifacts = (
    <PanelSection title="Artifacts" aside={change.schemaName}>
      <Artifacts change={change} companion={companion} changed={changed} onRead={onRead} />
    </PanelSection>
  );
  // Review needs the artifacts first; otherwise they follow the build's progress.
  const review = changeGroup(change) === "needs-you";
  return (
    <>
      <PanelHead
        mono
        title={change.name}
        kicker={
          <>
            <StatusWord marker={marker}>{word}</StatusWord>
            <Age at={change.lastModified} className="ml-auto" />
          </>
        }
      >
        <p className="m-0 text-sm text-muted">{step.situation}</p>
      </PanelHead>
      {reading && companion ? (
        <ArtifactReader
          key={reading.path}
          companion={companion}
          path={reading.path}
          change={change}
          view={reading.view}
          onView={(view) => onRead(reading.path, view)}
          onBack={() => onRead(null)}
        />
      ) : (
        <>
          {review ? artifacts : null}
          <PanelSection title="Delivery Path" aside={step.stage}>
            <PathSteps
              steps={path.map((stage) => stage.label)}
              current={path.findIndex((stage) => stage.id === step.stageId)}
              tone={step.review ? "why" : "accent"}
            />
          </PanelSection>
          <PanelSection title="Next step">
            <p className="m-0 text-sm">{step.next}.</p>
            <CommandLine text={step.prompt} />
          </PanelSection>
          {change.planned === false ? null : (
            <PanelSection
              title={progress.unit === "tasks" ? "Tasks" : "Plan"}
              aside={`${progress.done}/${progress.total}`}
            >
              <Progress {...progress} />
            </PanelSection>
          )}
          {review ? null : artifacts}
        </>
      )}
      <UpdateNotice
        change={change}
        changed={changed}
        reading={reading?.path ?? null}
        onRead={onRead}
      />
    </>
  );
}

function ChangeRow({
  change,
  workflow,
  current,
  onOpen,
}: {
  change: StudioChange;
  workflow?: Workflow | null;
  current: boolean;
  onOpen: () => void;
}) {
  const { marker, word } = status(change);
  const step = changeStep(change, workflow);
  return (
    <li>
      <button
        type="button"
        className={cn(
          ROW,
          "grid grid-cols-[minmax(0,1fr)_max-content_150px_72px] @max-[640px]:grid-cols-[minmax(0,1fr)_auto]",
        )}
        aria-current={current ? "true" : undefined}
        data-change={change.name}
        onClick={onOpen}
      >
        <span className="grid min-w-0 gap-0.5">
          <span className="truncate font-mono text-sm">{change.name}</span>
          <span
            className={cn("truncate text-xs", change.valid === false ? "text-bad" : "text-muted")}
          >
            {step.situation}
          </span>
        </span>
        <StatusWord marker={marker}>{word}</StatusWord>
        <span className="@max-[640px]:hidden">
          {change.planned === false ? null : <Progress {...changeProgress(change)} />}
        </span>
        <Age at={change.lastModified} className="text-right @max-[640px]:hidden" />
      </button>
    </li>
  );
}

/** A submitted change: whose it is, its delivery and whether its group is blocked. */
function SubmittedRow({ change }: { change: StudioSubmittedChange }) {
  return (
    <li
      className={cn(ROW, "grid grid-cols-[minmax(0,1fr)_max-content] hover:bg-transparent")}
      data-submitted={change.name}
    >
      <span className="grid min-w-0 gap-0.5">
        <span className="truncate font-mono text-sm">{change.name}</span>
        <span className="truncate text-xs text-muted">
          <span className={change.mine ? "font-semibold text-accent" : undefined}>
            {change.mine ? "Yours" : (change.author ?? "Someone else")}
          </span>
          {` · ${change.group || "no delivery branch"}`}
        </span>
      </span>
      {change.blocked ? (
        <StatusWord marker="issue">Blocked</StatusWord>
      ) : (
        <StatusWord marker="idle">Submitted</StatusWord>
      )}
    </li>
  );
}

/** Submitted changes awaiting publication; nothing when there are none. */
function SubmittedCard({ submitted }: { submitted: StudioSubmittedChange[] }) {
  if (submitted.length === 0) return null;
  return (
    <ListCard
      title={SUBMITTED_TITLE}
      count={submitted.length}
      hint="Publish with /mate-publish-artifact once merged"
    >
      <ul className="m-0 list-none p-0">
        {submitted.map((change) => (
          <SubmittedRow key={change.name} change={change} />
        ))}
      </ul>
    </ListCard>
  );
}

/** The filter pills: all, each active group, and the submitted card when it has any. */
function filterOptions(groups: Record<ChangeGroup, StudioChange[]>, submittedCount: number) {
  const active = CHANGE_GROUPS.reduce((sum, group) => sum + groups[group].length, 0);
  return [
    { value: "all" as Filter, label: "All", count: active + submittedCount },
    ...CHANGE_GROUPS.map((group) => ({
      value: group as Filter,
      label: GROUP_TITLES[group],
      count: groups[group].length,
      tone: group === "needs-you" ? ("warn" as const) : undefined,
    })),
    ...(submittedCount > 0
      ? [{ value: "submitted" as Filter, label: SUBMITTED_TITLE, count: submittedCount }]
      : []),
  ];
}

const NO_PATHS: StudioPath[] = [];

/**
 * Active changes in up to three groups by what they need, then submitted changes awaiting
 * publication; an active change's detail opens in the panel.
 */
export function Changes({
  changes: all,
  submitted = NONE_SUBMITTED,
  selected,
  companion,
  workflow,
  paths = NO_PATHS,
}: {
  changes: StudioChange[];
  /** The default Delivery Path the server resolved; changes are placed on it without `paths`. */
  workflow?: Workflow | null;
  paths?: StudioPath[];
  /** Submitted changes on the pending branch; a local copy is not listed as active too. */
  submitted?: StudioSubmittedChange[];
  selected?: string;
  /** The selected companion; the panel reads artifacts through the vault. */
  companion?: string;
}) {
  const navigate = useNavigate();
  useReviewedMarks(companion, all);
  const [filter, setFilter] = useState<Filter>("all");
  const [pass, setPass] = useState(false);
  // Keyed by change, so moving to another change shows its summary again.
  const [reading, setReading] = useState<{
    change: string;
    path: string;
    view: ReaderView;
  } | null>(null);
  const changes = activeChanges(all, submitted);
  const pathOf = (change: StudioChange) => changeWorkflow(change, paths, workflow ?? null);
  const groups = groupChanges(changes);
  const shown = CHANGE_GROUPS.filter((group) => filter === "all" || filter === group);
  const listed = shown.flatMap((group) => groups[group]);
  const walk = pass ? groups["needs-you"] : listed;
  const current = changes.find((change) => change.name === selected) ?? null;
  const shownReading = reading && reading.change === current?.name ? reading : null;
  const select = (name: string | null) => {
    if (name === null) setPass(false);
    void navigate({
      to: ".",
      search: (previous: Record<string, unknown>) => ({ ...previous, change: name ?? undefined }),
      replace: true,
    });
  };

  if (changes.length === 0 && submitted.length === 0) {
    return (
      <section className={cn(PAGE_PAD, "pb-10")} aria-label="Changes">
        <EmptyNote>No change is in flight in this companion.</EmptyNote>
      </section>
    );
  }
  return (
    <section
      className={cn(PAGE_PAD, "@container grid content-start gap-3 pb-10")}
      aria-label="Changes"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Pills
          label="Show changes"
          value={filter}
          onChange={setFilter}
          options={filterOptions(groups, submitted.length)}
        />
        {groups["needs-you"].length > 0 ? (
          <Button
            variant="primary"
            size="sm"
            className="ml-auto"
            onClick={() => {
              setPass(true);
              select(groups["needs-you"][0]!.name);
            }}
          >
            Start review pass
            <Count value={groups["needs-you"].length} />
          </Button>
        ) : null}
      </div>
      {shown.map((group) =>
        groups[group].length === 0 ? null : (
          <ListCard
            key={group}
            title={GROUP_TITLES[group]}
            count={groups[group].length}
            hint={GROUP_HINTS[group]}
            tone={group === "needs-you" ? "warn" : undefined}
          >
            <ul className="m-0 list-none p-0">
              {groups[group].map((change) => (
                <ChangeRow
                  key={change.name}
                  change={change}
                  workflow={pathOf(change)}
                  current={change.name === selected}
                  onOpen={() => {
                    setPass(false);
                    select(change.name);
                  }}
                />
              ))}
            </ul>
          </ListCard>
        ),
      )}
      {filter === "all" || filter === "submitted" ? <SubmittedCard submitted={submitted} /> : null}
      <SidePanel
        items={walk.map((change) => change.name)}
        current={current?.name ?? null}
        onSelect={select}
        pass={pass ? "Needs you" : undefined}
        wide={shownReading !== null}
        title={current ? `Change ${current.name}` : "Change"}
      >
        {current ? (
          <ChangeDetail
            change={current}
            workflow={pathOf(current)}
            companion={companion}
            reading={shownReading}
            onRead={(path, view = "current") =>
              setReading(path ? { change: current.name, path, view } : null)
            }
          />
        ) : null}
      </SidePanel>
    </section>
  );
}
