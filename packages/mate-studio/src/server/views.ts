import { createServerFn } from "@tanstack/react-start";
import {
  COMPANION_DIGEST_PATTERN,
  COMPANION_PARAM,
  companionDigest,
  type SpecActionOffer,
  specActionOffers,
  STUDIO_MODE_PARAM,
  type StudioCompanionPayload,
  type StudioMode,
  VIEW_PARAM,
} from "@uniqbit/mate-core/studio";

import { validateStudioSearch, type StudioSearch } from "../lib/search";

/** The companion views this function answers; Vault has its own. */
export type CompanionView = "dashboard" | "workflow" | "skills" | "specs";

/** What each view reads from the payload; nothing else crosses to the browser. */
export interface CompanionViewData {
  error: { companionPath: string; reason: string } | null;
  /** The effective mode the server answered for; it picks the Overview. */
  studioMode: StudioMode;
  /** Overview, Engineering. */
  changes?: StudioCompanionPayload["changes"];
  submitted?: StudioCompanionPayload["submitted"];
  /** Overview, Analysis. */
  shipped?: StudioCompanionPayload["shipped"];
  specs?: StudioCompanionPayload["specs"];
  /** Workflow. */
  skills?: StudioCompanionPayload["skills"];
  topology?: StudioCompanionPayload["topology"];
  /** Workflow, Skills and Overview, Engineering: the path the server resolved. */
  workflow?: StudioCompanionPayload["workflow"];
  /** Workflow and Overview, Engineering: the companion has no workflow, so no path. */
  noWorkflow?: true;
  /** Workflow and Overview, Engineering: every Delivery Path, `default` first. */
  paths?: StudioCompanionPayload["paths"];
  skillInventory?: StudioCompanionPayload["skillInventory"];
  /** Spec actions by id; the browser rebuilds each offer's prompts from core's action list. */
  actions?: {
    id: string;
    runAgents: SpecActionOffer["runAgents"];
    copyAgents: SpecActionOffer["copyAgents"];
  }[];
  warnings: string[];
}

type Input = StudioSearch & { view: CompanionView };

const VIEWS: ReadonlySet<CompanionView> = new Set(["dashboard", "workflow", "skills", "specs"]);

export const getCompanionView = createServerFn({ method: "GET" })
  .validator((input: Input): Input => {
    if (!VIEWS.has(input?.view)) throw new Error("unknown view");
    const search = validateStudioSearch(input);
    if (!search.companion || !COMPANION_DIGEST_PATTERN.test(search.companion)) {
      throw new Error("no registered companion was selected");
    }
    return { ...search, view: input.view };
  })
  .handler(async ({ data, context }): Promise<CompanionViewData> => {
    const url = new URL("http://studio.local/");
    url.searchParams.set(COMPANION_PARAM, data.companion!);
    url.searchParams.set(VIEW_PARAM, data.view);
    if (data.studioMode) url.searchParams.set(STUDIO_MODE_PARAM, data.studioMode);
    const page = await context.studio.page(url);
    if (!page.companion || companionDigest(page.companion.path) !== data.companion) {
      throw new Error("no registered companion was selected");
    }
    const studioMode = page.selection.studioMode;
    if (page.error) return { error: page.error, studioMode, warnings: [] };
    const payload = page.payload;
    if (!payload)
      return {
        error: {
          companionPath: page.companion.path,
          reason: "No state collected for this companion.",
        },
        studioMode,
        warnings: [],
      };
    const base = { error: null, studioMode, warnings: payload.warnings };
    const noWorkflow = payload.noWorkflow ? { noWorkflow: true as const } : {};
    // The view the server resolved, not the one asked for: a mode never answers another's view.
    const view = page.selection.view;
    if (view === "workflow") {
      return {
        ...base,
        skills: payload.skills,
        topology: payload.topology,
        workflow: payload.workflow,
        ...(payload.paths ? { paths: payload.paths } : {}),
        ...noWorkflow,
      };
    }
    if (view === "skills") {
      return { ...base, skillInventory: payload.skillInventory, workflow: payload.workflow };
    }
    if (view === "specs") {
      return {
        ...base,
        specs: payload.specs,
        actions: specActionOffers(payload.companionPath, payload.skillInventory, page.terminal).map(
          ({ action, runAgents, copyAgents }) => ({ id: action.id, runAgents, copyAgents }),
        ),
      };
    }
    return studioMode === "analysis"
      ? { ...base, shipped: payload.shipped }
      : {
          ...base,
          changes: payload.changes,
          submitted: payload.submitted,
          workflow: payload.workflow,
          ...(payload.paths ? { paths: payload.paths } : {}),
          ...noWorkflow,
        };
  });
