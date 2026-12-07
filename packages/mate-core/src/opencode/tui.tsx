/** @jsxRuntime automatic */
/** @jsxImportSource @opentui/solid */
// OpenCode scans source imports to bind host modules; implicit JSX imports are missed in node_modules.
import { jsx } from "@opentui/solid/jsx-runtime";

import { BRAND_ACCENT } from "../brand/palette";
import { mateVersion } from "../runtime/install";
import { readContext, readStalenessLines } from "./companion-policy";

/** Minimal structural slice of the OpenCode V2 TUI API; the published SDK ships no V2 TUI types. */
export type MateTuiApi = {
  /** Host getter: returns the current theme tokens on every read. */
  readonly theme: {
    text: {
      muted: string;
      feedback?: { warning?: { base: string } };
    };
  };
  ui: {
    slot(claim: MateSlotClaim): () => void;
    toast: { show(options: { title?: string; message: string; variant?: "warning" }): void };
  };
  storage: {
    /** A host Solid store: reads inside a render are reactive. */
    memory<Value extends object>(
      key: string,
      options: { readonly initial: Value },
    ): readonly [Value, (mutation: (draft: Value) => void) => void];
  };
};

export type MateSlotClaim = {
  prepend?: "home.footer";
  append?: "sidebar.content";
  render: () => unknown;
};

export type MateTuiPluginModule = {
  id: string;
  setup(api: MateTuiApi): void | (() => void) | Promise<void | (() => void)>;
};

/** A background sync finishes after the first render; the lines must follow it. */
export const STALENESS_POLL_MS = 5_000;

type SessionNotes = { lines: string[] };

/** The `mate v<version>` line uses the brand accent, which reads on light and dark themes alike. */
export const MATE_VERSION_COLOR = BRAND_ACCENT;
const MATE_VERSION = process.env.MATE_VERSION ?? mateVersion();

function footerNoteSummary(count: number, fg: string) {
  if (count === 0) return [];
  const noun = count === 1 ? "note" : "notes";
  return [jsx("text", { fg, children: `mate: ${count} ${noun} — see the sidebar` })];
}

function SessionContext({
  api,
  notes,
  sidebar = false,
}: {
  api: MateTuiApi;
  notes: SessionNotes;
  sidebar?: boolean;
}) {
  const context = readContext();
  const text = api.theme.text;
  const warning = text.feedback?.warning?.base ?? text.muted;

  return jsx("box", {
    width: "100%",
    maxWidth: sidebar ? undefined : 75,
    paddingLeft: sidebar ? 0 : 2,
    paddingRight: sidebar ? 0 : 2,
    paddingBottom: sidebar ? 1 : 0,
    flexShrink: 0,
    children: [
      jsx("text", { fg: MATE_VERSION_COLOR, children: `mate v${MATE_VERSION}` }),
      jsx("text", { fg: text.muted, children: `repo: ${context.repositoryPath}` }),
      jsx("text", { fg: text.muted, children: `mate: ${context.companionPath}` }),
      // A function child keeps late staleness updates reactive without the Solid transform.
      () =>
        sidebar
          ? notes.lines.map((note) => jsx("text", { fg: warning, children: note }))
          : footerNoteSummary(notes.lines.length, warning),
    ],
  });
}

/** Polls the session lines; the startup lines raise one toast, each later line its own. */
function setup(api: MateTuiApi): (() => void) | undefined {
  const context = readContext();
  if (!context.companionPath || !context.repositoryPath) {
    return undefined;
  }

  const [notes, setNotes] = api.storage.memory<SessionNotes>("mate-session-notes", {
    initial: { lines: context.stalenessLines },
  });
  setNotes((draft) => {
    draft.lines = context.stalenessLines;
  });
  // OpenCode replaces a showing toast, so the startup notes go out as one.
  if (context.stalenessLines.length > 0) {
    api.ui.toast.show({
      title: "mate",
      message: context.stalenessLines.join("\n"),
      variant: "warning",
    });
  }
  const timer = setInterval(() => {
    const lines = readStalenessLines();
    if (lines.join("\n") === notes.lines.join("\n")) return;
    const shown = new Set(notes.lines);
    const added = lines.filter((line) => !shown.has(line));
    setNotes((draft) => {
      draft.lines = lines;
    });
    for (const message of added) api.ui.toast.show({ title: "mate", message, variant: "warning" });
  }, STALENESS_POLL_MS);
  timer.unref?.();

  api.ui.slot({
    prepend: "home.footer",
    render: () => SessionContext({ api, notes }),
  });
  api.ui.slot({
    append: "sidebar.content",
    render: () => SessionContext({ api, notes, sidebar: true }),
  });
  return () => clearInterval(timer);
}

const plugin: MateTuiPluginModule = {
  id: "mate-companion-tui",
  setup,
};

export default plugin;
