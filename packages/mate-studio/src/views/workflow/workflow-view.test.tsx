import { describe, expect, it } from "bun:test";
import { type StudioChange, type StudioCompanionPayload } from "@uniqbit/mate-core/studio";

import { builtinWorkflow } from "../../../test/builtin-workflow";
import { positioned } from "../../../test/positioned";
import type { WorkflowMapNode, WorkflowPath } from "./steps";

await import("../../../test/dom");
const { act, fireEvent, render: mountDom } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { staticMarkup } = await import("../../../test/render");
const { buildPath, workflowPlan } = await import("./steps");
const { Workflow } = await import("./workflow-view");

const BUILTIN = builtinWorkflow();

const ALL_SKILLS = [
  "mate-clarify-intent",
  "mate-interview-me",
  "mate-grill-me",
  "mate-grill-with-docs",
  "mate-explore-change",
  "mate-propose-change",
  "mate-apply-change",
  "mate-show-me",
  "mate-simplify-code",
  "mate-submit-change",
  "mate-write-pr",
  "mate-publish-artifact",
];

function payload(overrides: Partial<StudioCompanionPayload> = {}): StudioCompanionPayload {
  return {
    companionPath: "/home/dev/.mate/companions/acme-companion",
    changes: [],
    specs: [],
    shipped: [],
    skills: ALL_SKILLS,
    topology: null,
    workflow: BUILTIN,
    warnings: [],
    ...overrides,
  } as StudioCompanionPayload;
}

function render(data: StudioCompanionPayload = payload(), changes: StudioChange[] = []): string {
  return staticMarkup(<Workflow payload={data} changes={changes} />);
}

const change = (
  name: string,
  done: number,
  total: number,
  extra: Partial<StudioChange> = {},
): StudioChange =>
  positioned({ name, completedTasks: done, totalTasks: total, artifacts: [], ...extra });

/** The Workflow view in a browser, for the stage panel. */
async function mount(
  changes: StudioChange[] = [],
  overrides: Partial<StudioCompanionPayload> = {},
) {
  const root = router.createRootRoute();
  const route = router.createRoute({
    getParentRoute: () => root,
    path: "/workflow",
    component: () => <Workflow payload={payload(overrides)} changes={changes} />,
  });
  const instance = router.createRouter({
    routeTree: root.addChildren([route]),
    history: router.createMemoryHistory({ initialEntries: ["/workflow"] }),
  });
  await instance.load();
  const page = mountDom(
    <QueryClientProvider client={new QueryClient()}>
      <router.RouterProvider router={instance} />
    </QueryClientProvider>,
  );
  await act(async () => {});
  const doc = page.container.ownerDocument;
  const open = async (stage: string) => {
    const node = doc.querySelector<HTMLButtonElement>(`button[data-map-stage="${stage}"]`)!;
    await act(async () => node.click());
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    return doc.querySelector('[data-slot="sheet-content"]')!;
  };
  return { page, doc, open };
}

const labels = (path: WorkflowPath): string[] => path.steps.map((step) => step.label);

/** Consecutive steps of one phase, in stage order. */
const phaseIds = (path: WorkflowPath) => {
  const phases: [string, string[]][] = [];
  for (const step of path.steps) {
    const last = phases.at(-1);
    if (last?.[0] === step.phase) last[1].push(step.id);
    else phases.push([step.phase, [step.id]]);
  }
  return phases;
};

const mapShape = (path: WorkflowPath) =>
  path.map.map((node: WorkflowMapNode) =>
    node.kind === "stage" ? node.step.id : { [node.group]: node.steps.map((step) => step.id) },
  );

const ACME_TOPOLOGY = {
  schemaName: "acme-v1",
  workflowCapabilityId: "openspec",
  source: "project" as const,
  artifacts: [
    { id: "brief", description: "States the outcome.", requires: [] },
    { id: "tasks", requires: ["brief"] },
  ],
  edges: [],
  apply: { requires: ["tasks"] },
};

describe("workflowPlan", () => {
  it("presents the full and minimal paths in Delivery Path order", () => {
    const plan = workflowPlan({ workflow: BUILTIN, skills: ALL_SKILLS });
    expect(plan.paths.map((path) => path.schema)).toEqual(["mate-full", "mate-minimal"]);
    expect(labels(plan.paths[0])).toEqual([
      "Clarify intent",
      "Explore change",
      "Propose change",
      "Review proposal",
      "Review specs",
      "Review design",
      "Review tasks",
      "Apply change",
      "Inspect outcome",
      "Refine code",
      "Submit change",
      "Publish companion artifacts",
    ]);
    expect(labels(plan.paths[1])).toEqual([
      "Clarify intent",
      "Explore change",
      "Propose change",
      "Review specs",
      "Review tasks",
      "Apply change",
      "Inspect outcome",
      "Refine code",
      "Submit change",
      "Publish companion artifacts",
    ]);
  });

  it("offers clarify-intent by default and the two explicit modes, never grill-with-docs", () => {
    const clarify = workflowPlan({ workflow: BUILTIN, skills: ALL_SKILLS }).paths[0].steps[0];
    expect(clarify.optional).toBe(true);
    expect(clarify.alternatives?.map((option) => option.name)).toEqual([
      "mate-clarify-intent",
      "mate-interview-me",
      "mate-grill-me",
    ]);
    expect(JSON.stringify(clarify)).not.toContain("mate-grill-with-docs");
  });

  it("marks review stages as human stages with no skill and no prompt", () => {
    for (const step of workflowPlan({ workflow: BUILTIN, skills: ALL_SKILLS }).paths[0].steps) {
      if (step.kind !== "human") continue;
      expect(step.skill).toBeNull();
      expect(step.prompt).toBeNull();
      expect(step.badges).toEqual(["human-review"]);
    }
  });

  it("marks the stages that run on OpenSpec", () => {
    const openspec = workflowPlan({ workflow: BUILTIN, skills: ALL_SKILLS })
      .paths[0].steps.filter((step) => step.badges.includes("openspec"))
      .map((step) => step.id);
    expect(openspec).toEqual(["explore", "propose", "apply", "submit"]);
  });

  it("names each skill stage's Mate skill in its prompt", () => {
    const prompts = workflowPlan({ workflow: BUILTIN, skills: ALL_SKILLS })
      .paths[0].steps.filter((step) => step.kind === "skill" && !step.alternatives)
      .map((step) => step.prompt);
    expect(prompts).toEqual([
      "/mate-explore-change for <change-name>",
      "/mate-propose-change for <change-name>",
      "/mate-apply-change for <change-name>",
      "/mate-show-me for <change-name>",
      "/mate-simplify-code for <change-name>",
      "/mate-submit-change for <change-name>",
      "/mate-publish-artifact for <change-name>",
    ]);
  });

  it("reports a missing stage skill instead of hiding the stage", () => {
    const steps = workflowPlan({
      workflow: BUILTIN,
      skills: ALL_SKILLS.filter((skill) => skill !== "mate-submit-change"),
    }).paths[0].steps;
    const submit = steps.find((step) => step.id === "submit");
    expect(submit?.missingSkill).toBe("mate-submit-change");
  });

  it("reports a missing optional peer skill instead of hiding the stage", () => {
    const steps = workflowPlan({
      workflow: BUILTIN,
      skills: ALL_SKILLS.filter((skill) => skill !== "mate-show-me"),
    }).paths[0].steps;
    expect(steps.find((step) => step.id === "inspect-outcome")?.missingSkill).toBe("mate-show-me");
    expect(steps.find((step) => step.id === "refine-code")?.sessionBreakBefore).toBeUndefined();
  });

  it("reports the missing default Clarify skill while its explicit modes remain", () => {
    const clarify = workflowPlan({
      workflow: BUILTIN,
      skills: ALL_SKILLS.filter((skill) => skill !== "mate-clarify-intent"),
    }).paths[0].steps[0];
    expect(clarify.missingSkill).toBe("mate-clarify-intent");
    expect(clarify.alternatives?.map((mode) => mode.name)).toEqual([
      "mate-interview-me",
      "mate-grill-me",
    ]);
  });

  it("takes review stages and their purpose from the served topology", () => {
    const plan = workflowPlan({ workflow: BUILTIN, skills: ALL_SKILLS, topology: ACME_TOPOLOGY });
    expect(plan.paths).toHaveLength(1);
    expect(plan.paths[0].tagline).toBe("custom schema");
    const brief = plan.paths[0].steps.find((step) => step.id === "review-brief");
    expect(brief?.what).toBe("States the outcome.");
  });

  it("shows a companion serving the legacy mate-v1 name as the mate-full path", () => {
    const plan = workflowPlan({
      workflow: BUILTIN,
      skills: ALL_SKILLS,
      topology: {
        ...ACME_TOPOLOGY,
        schemaName: "mate-v1",
        artifacts: [
          { id: "proposal", description: "Says why.", requires: [] },
          { id: "specs", requires: ["proposal"] },
          { id: "design", requires: ["proposal"] },
          { id: "tasks", requires: ["specs", "design"] },
        ],
      },
    });
    expect(plan.paths.map((path) => path.schema)).toEqual(["mate-full", "mate-minimal"]);
    expect(plan.paths[0].tagline).toBe("full planning");
    const proposal = plan.paths[0].steps.find((step) => step.id === "review-proposal");
    expect(proposal?.what).toBe("Says why.");
    const propose = plan.paths[0].steps.find((step) => step.id === "propose");
    expect(propose?.prompt).toBe("/mate-propose-change for <change-name>");
  });
});

describe("workflowPlan phases and map", () => {
  it("groups the full path into Plan, Review, Build, and Ship", () => {
    const path = workflowPlan({ workflow: BUILTIN, skills: ALL_SKILLS }).paths[0];
    expect(phaseIds(path)).toEqual([
      ["plan", ["clarify-intent", "explore", "propose"]],
      ["review", ["review-proposal", "review-specs", "review-design", "review-tasks"]],
      ["build", ["apply", "inspect-outcome", "refine-code"]],
      ["ship", ["submit", "publish"]],
    ]);
    expect(mapShape(path)).toEqual([
      "clarify-intent",
      "explore",
      "propose",
      { human: ["review-proposal", "review-specs", "review-design", "review-tasks"] },
      "apply",
      { optional: ["inspect-outcome", "refine-code"] },
      "submit",
      "publish",
    ]);
  });

  it("holds only the specs and tasks reviews on the minimal path", () => {
    const path = workflowPlan({ workflow: BUILTIN, skills: ALL_SKILLS }).paths[1];
    expect(phaseIds(path)[1]).toEqual(["review", ["review-specs", "review-tasks"]]);
    expect(mapShape(path)[3]).toEqual({ human: ["review-specs", "review-tasks"] });
  });

  it("derives phases and map groups for a custom schema's reviews", () => {
    const path = workflowPlan({ workflow: BUILTIN, skills: ALL_SKILLS, topology: ACME_TOPOLOGY })
      .paths[0];
    expect(phaseIds(path)[1]).toEqual(["review", ["review-brief", "review-tasks"]]);
    expect(mapShape(path)[3]).toEqual({ human: ["review-brief", "review-tasks"] });
  });

  it("drops the Review phase and group when reviews are unknown", () => {
    const path = buildPath("acme-v1", undefined, { workflow: BUILTIN, skills: ALL_SKILLS });
    expect(path.reviewsKnown).toBe(false);
    expect(phaseIds(path).map(([phase]) => phase)).toEqual(["plan", "build", "ship"]);
    expect(path.steps.find((step) => step.id === "apply")?.sessionBreakBefore).toBe(true);
    expect(path.map.some((node) => node.kind === "group" && node.group === "human")).toBe(false);
  });
});

describe("Workflow view", () => {
  it("shows no stages for a companion without a workflow", () => {
    const markup = render(payload({ workflow: null, noWorkflow: true }));
    expect(markup).toContain("This companion has no Delivery Path to show");
    expect(markup).not.toContain("workflow-delivery-path");
    expect(markup).not.toContain("Submit change");
  });

  it("renders the graph on the page, without a change picker or a card around it", () => {
    const markup = render();
    expect(markup).toContain("workflow-delivery-path");
    expect(markup).toContain("Submit change");
    expect(markup).not.toContain('name="change"');
    const graph = markup.indexOf('aria-label="Delivery Path map"');
    expect(markup.lastIndexOf("list-card", graph)).toBe(-1);
  });

  it("hides the schema switch until a human review opens, showing the first path", () => {
    const markup = render();
    expect(markup).not.toContain("OpenSpec schema");
    expect(markup).not.toContain("data-workflow-schema-root");
    expect(markup).toContain('data-workflow-schema-panel="mate-full"');
    expect(markup).not.toContain('data-workflow-schema-panel="mate-minimal"');
    expect(markup).not.toContain("name the change after pasting");
  });

  it("describes the path beside the graph with a hint to choose a stage", () => {
    const markup = render();
    expect(markup).toContain("Choose a stage");
    expect(markup).toContain("A workset is one or more changes published together");
    expect(markup).not.toContain("the whole run");
  });

  /** The markup of the mate-full path. */
  const fullPanel = (markup: string): string =>
    markup.slice(markup.indexOf('data-workflow-schema-panel="mate-full"'));

  const attributes = (markup: string, name: string): string[] =>
    [...markup.matchAll(new RegExp(`${name}="([^"]+)"`, "g"))].map((match) => match[1]!);

  /** The graph's markup within a panel. */
  const graphOf = (panel: string): string =>
    panel.slice(panel.indexOf('aria-label="Delivery Path map"'), panel.indexOf("</nav>"));

  const edgeKeys = (markup: string, kind: "flow" | "bypass"): string[] =>
    [
      ...markup.matchAll(
        new RegExp(`data-edge-kind="${kind}" data-edge-from="([^"]+)" data-edge-to="([^"]+)"`, "g"),
      ),
    ].map((match) => `${match[1]}>${match[2]}`);

  it("draws a node per stage in stage order, each a button", () => {
    const map = graphOf(fullPanel(render()));
    const stages = workflowPlan({ workflow: BUILTIN, skills: ALL_SKILLS }).paths[0]!.steps.map(
      (step) => step.id,
    );
    expect(attributes(map, "data-map-stage")).toEqual(stages);
    expect(map.match(/<button type="button" class="workflow-graph-link/g)).toHaveLength(
      stages.length,
    );
  });

  it("lists the reviews inside one group node that names no skill", () => {
    const graph = graphOf(fullPanel(render()));
    const start = graph.indexOf('data-map-group="human"');
    const group = graph.slice(start, graph.indexOf("</ol>", start));
    expect(attributes(group, "data-map-stage")).toEqual([
      "review-proposal",
      "review-specs",
      "review-design",
      "review-tasks",
    ]);
    expect(group.replace(/<[^>]+>/g, " ")).not.toContain("mate-");
    expect(graph.match(/data-map-group=/g)).toHaveLength(1);
    expect(graph).toMatch(/data-map-stage="review-specs" data-stage-kind="human"/);
    expect(graph).toMatch(
      /data-map-stage="refine-code" data-stage-kind="skill" data-optional="true"/,
    );
  });

  it("draws the peer branches, bypasses, session marks, and labelled bands", () => {
    const graph = graphOf(fullPanel(render()));
    expect(edgeKeys(graph, "flow")).toEqual(
      expect.arrayContaining([
        "apply>inspect-outcome",
        "apply>refine-code",
        "inspect-outcome>submit",
        "refine-code>submit",
      ]),
    );
    expect(edgeKeys(graph, "bypass")).toEqual(["start>explore", "apply>submit"]);
    expect(attributes(graph, "data-session-mark")).toEqual(["apply"]);
    expect(attributes(graph, "data-band")).toEqual(["plan", "review", "build", "ship"]);
    expect(graph).toMatch(/data-band="review"[^>]*>Review</);
  });

  it("frames the stages each change repeats inside the workset, leaving Publish outside the cycle", () => {
    const panel = fullPanel(render());
    const graph = graphOf(panel);
    const bands = graph.slice(graph.indexOf("workflow-graph-bands"), graph.indexOf("<svg"));
    expect(bands).toMatch(/class="workflow-graph-cycle" style="top:0%;height:88\.8889%"/);
    expect(bands).toContain(">repeats for each change<");
    expect(bands.match(/workflow-graph-cycle/g)).toHaveLength(1);
    expect(bands).toContain('<div class="workflow-graph-workset"><span>workset</span></div>');
    expect(panel).toContain("A workset is one or more changes published together");
  });

  it("says each Submit change writes the pull request, only when submit holds the step", () => {
    expect(render()).toContain(
      "Each Submit change writes or updates the workset&#x27;s pull request, a draft until every change of the branch is submitted.",
    );
    const declared = {
      ...BUILTIN,
      stages: BUILTIN.stages.map((stage) =>
        stage.id === "submit" && stage.kind === "skill"
          ? { ...stage, steps: stage.steps.filter((step) => step.own) }
          : stage,
      ),
    };
    expect(render(payload({ workflow: declared }))).not.toContain("pull request");
  });

  it("marks OpenSpec nodes with a dot the legend explains, hidden from the accessible name", () => {
    const panel = fullPanel(render());
    const graph = graphOf(panel);
    const node = (id: string) => {
      const start = graph.indexOf(`data-map-stage="${id}"`);
      return graph.slice(start, graph.indexOf("</button>", start));
    };
    expect(node("propose")).toContain('class="workflow-graph-openspec" aria-hidden="true"');
    expect(node("refine-code")).not.toContain("workflow-graph-openspec");
    expect(node("publish")).not.toContain("workflow-graph-openspec");
    const legend = panel.slice(
      panel.indexOf("workflow-graph-legend"),
      panel.indexOf("</ul>", panel.indexOf("workflow-graph-legend")),
    );
    expect(panel).toContain('<ul class="workflow-graph-legend" aria-hidden="true">');
    for (const entry of ["optional", "OpenSpec", "new session", "can be skipped"]) {
      expect(legend).toContain(entry);
    }
  });

  it("keeps the drawing out of the accessibility tree", () => {
    const graph = graphOf(fullPanel(render()));
    const nodes = graph.indexOf('class="workflow-graph-nodes"');
    expect(graph).toContain('<div class="workflow-graph-bands" aria-hidden="true">');
    const layers = [...graph.matchAll(/<svg class="workflow-graph-layer"[^>]*>/g)];
    expect(layers).toHaveLength(1);
    expect(layers[0]![0]).toContain('aria-hidden="true"');
    expect(graph.lastIndexOf("</svg>")).toBeLessThan(nodes);
    expect(graph.slice(nodes)).not.toContain("data-band");
  });

  it("connects Propose to Apply with no review group when reviews are unknown", () => {
    const graph = graphOf(render(payload({ topology: { ...ACME_TOPOLOGY, artifacts: [] } })));
    expect(edgeKeys(graph, "flow")).toContain("propose>apply");
    expect(attributes(graph, "data-session-mark")[0]).toBe("apply");
    expect(attributes(graph, "data-band")).toEqual(["plan", "build", "ship"]);
  });

  it("puts no arrow text in the markup", () => {
    const markup = render();
    for (const arrow of ["→", "↓", "-->", "&rarr;"]) expect(markup).not.toContain(arrow);
    expect(markup).not.toContain("workflow-console-gutter");
  });

  it("shows no Review band or group when the schema has no reviews", () => {
    const markup = render(payload({ topology: { ...ACME_TOPOLOGY, artifacts: [] } }));
    expect(markup).not.toContain('data-map-group="human"');
    expect(markup).not.toContain('data-band="review"');
    expect(markup).not.toContain('data-map-stage="review-');
  });

  it("counts the changes waiting for review, building and ready, named for assistive technology", () => {
    const changes = [
      ...Array.from({ length: 6 }, (_, index) => change(`acme-review-${index}`, 0, 4)),
      ...Array.from({ length: 3 }, (_, index) => change(`acme-build-${index}`, 1, 4)),
      change("acme-ready-0", 4, 4),
      change("acme-ready-1", 2, 2),
    ];
    const panel = fullPanel(render(payload(), changes));
    const counts = [
      ...graphOf(panel).matchAll(
        /class="workflow-graph-count[^"]*" aria-label="([^"]+)" role="img">(\d+)</g,
      ),
    ].map((match) => [match[1], match[2]]);
    expect(counts).toEqual([
      ["6 changes wait for review", "6"],
      ["3 changes at Apply change", "3"],
      ["2 changes at Submit change", "2"],
    ]);
    expect(panel).toContain("Where your changes are");
  });

  it("places invalid and taskless changes at Propose change, as the Overview names them", () => {
    const changes = [
      change("acme-invalid", 0, 4, { valid: false }),
      change("acme-empty", 0, 0),
      change("acme-review", 0, 4),
    ];
    const panel = fullPanel(render(payload(), changes));
    const counts = [
      ...graphOf(panel).matchAll(
        /class="workflow-graph-count[^"]*" aria-label="([^"]+)" role="img">(\d+)</g,
      ),
    ].map((match) => [match[1], match[2]]);
    expect(counts).toEqual([
      ["2 changes at Propose change", "2"],
      ["1 change waits for review", "1"],
    ]);
  });

  it("shows no count without active changes", () => {
    expect(render()).not.toContain("workflow-graph-count");
    expect(render()).not.toContain("Where your changes are");
  });

  it("opens a review stage in the panel, marked current, saying it has no skill and no prompt", async () => {
    const { page, doc, open } = await mount();
    const panel = await open("review-specs");
    expect(panel.textContent).toContain("Review specs yourself — no skill, no prompt");
    expect(panel.querySelector('[aria-label="OpenSpec schema"]')).not.toBeNull();
    expect(
      doc.querySelector('button[data-map-stage="review-specs"]')?.getAttribute("aria-current"),
    ).toBe("true");
    expect(doc.querySelector('[data-map-group="human"]')?.getAttribute("data-current")).toBe(
      "true",
    );
    page.unmount();
  });

  it("opens Human review and keeps the panel open when switching away from an unavailable review", async () => {
    const { page, doc } = await mount();
    const human = doc.querySelector<HTMLButtonElement>("button.workflow-graph-group-label")!;
    await act(async () => human.click());
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    const panel = () => doc.querySelector('[data-slot="sheet-content"]')!;
    expect(panel().textContent).toContain("Review proposal");
    const choose = async (schema: string) => {
      const button = Array.from(panel().querySelectorAll("button")).find(
        (entry) => entry.textContent === schema,
      )!;
      await act(async () => button.click());
      expect(doc.querySelector(`[data-workflow-schema-panel="${schema}"]`)).not.toBeNull();
      expect(panel().querySelector('[aria-label="OpenSpec schema"]')).not.toBeNull();
    };
    await choose("mate-minimal");
    expect(panel().textContent).toContain("Review specs yourself");
    expect(doc.querySelector('[data-map-stage="review-proposal"]')).toBeNull();
    await choose("mate-full");
    expect(panel().textContent).toContain("Review specs yourself");
    expect(doc.querySelector('[data-map-stage="review-proposal"]')).not.toBeNull();
    page.unmount();
  });

  it("shows Apply change's phase, skill, new session, prompt and text, then steps to the next stage", async () => {
    const { page, doc, open } = await mount([change("acme-build", 1, 3)]);
    const panel = await open("apply");
    const text = panel.textContent!;
    expect(panel.querySelector('[aria-label="OpenSpec schema"]')).toBeNull();
    expect(text).toContain("Build");
    expect(text).toContain("mate-apply-change");
    expect(text).toContain("New session / clean chat");
    expect(text).toContain("/mate-apply-change for <change-name>");
    expect(panel.querySelector('[data-copy-label="Apply change prompt"]')).not.toBeNull();
    expect(text).toContain("What");
    expect(text).toContain("Why");
    expect(text).toContain("acme-build");
    const next = panel.querySelector<HTMLButtonElement>('button[aria-label="Next"]')!;
    await act(async () => next.click());
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    expect(doc.querySelector('[data-slot="sheet-content"]')!.textContent).toContain(
      "Inspect outcome",
    );
    page.unmount();
  });

  it("shows Submit change with its prompt and both steps", async () => {
    const { page, open } = await mount();
    const panel = await open("submit");
    const text = panel.textContent!;
    expect(text).toContain("/mate-submit-change for <change-name>");
    expect(
      [...panel.querySelectorAll(".workflow-stage-steps code")].map((code) => code.textContent),
    ).toEqual(["mate-submit-change", "mate-write-pr"]);
    page.unmount();
  });

  it("lists the Clarify intent alternatives, each with a copy control", async () => {
    const { page, open } = await mount();
    const panel = await open("clarify-intent");
    for (const name of ["mate-clarify-intent", "mate-interview-me", "mate-grill-me"]) {
      expect(panel.querySelector(`[data-copy-label="${name} prompt"]`)).not.toBeNull();
    }
    page.unmount();
  });

  it("lists a stage's steps, except for the built-in path shown for an invalid declaration", async () => {
    const valid = await mount();
    expect((await valid.open("apply")).querySelector(".workflow-stage-steps")).not.toBeNull();
    valid.page.unmount();

    const invalid = await mount([], {
      workflowProblems: [{ path: "stages", message: "a custom workflow declares its `stages`" }],
    });
    expect((await invalid.open("apply")).querySelector(".workflow-stage-steps")).toBeNull();
    invalid.page.unmount();
  });

  describe("with named Delivery Paths", () => {
    const BUGFIX = {
      ...BUILTIN,
      stages: BUILTIN.stages.filter((stage) => !["clarify-intent", "explore"].includes(stage.id)),
    };
    const path = (name: string, label: string, workflow = BUILTIN) => ({
      name,
      label,
      description: null,
      workflow,
    });

    it("shows no path selector with only the default path", () => {
      expect(render(payload({ paths: [path("default", "Default")] }))).not.toContain("<select");
    });

    it("draws the chosen path with only the changes that follow it", async () => {
      const paths = [path("default", "Default"), path("bugfix", "Bugfix", BUGFIX)];
      const { page, doc } = await mount([change("acme-fix", 1, 3, { workflow: "bugfix" })], {
        paths,
      });
      expect(doc.querySelector('button[data-map-stage="explore"]')).not.toBeNull();
      expect(doc.querySelector(".workflow-graph-count")).toBeNull();

      await act(async () => {
        fireEvent.change(doc.querySelector("select")!, { target: { value: "bugfix" } });
      });
      expect(doc.querySelector('button[data-map-stage="explore"]')).toBeNull();
      expect(doc.querySelector(".workflow-graph-count")?.getAttribute("aria-label")).toBe(
        "1 change at Apply change",
      );
      page.unmount();
    });
  });
});
