import { describe, expect, it, mock } from "bun:test";
import {
  pathPosition,
  type StudioChange,
  type StudioCompanionPayload,
  type StudioPath,
} from "@uniqbit/mate-core/studio";

import { builtinWorkflow } from "../../../test/builtin-workflow";
import { positioned } from "../../../test/positioned";

await import("../../../test/dom");
const { act, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { staticMarkup } = await import("../../../test/render");
const { Dashboard } = await import("./dashboard");
const { changePath } = await import("./change-group");
const { vaultQuery } = await import("../../lib/studio-queries");

/**
 * The dashboard reads the vault only through seeded query caches, so its suite pins the server
 * functions to refusals: whichever files bun happens to run first, a vault fixture mocked
 * elsewhere (bun's mock.module overrides are process-wide) must not feed this suite's documents.
 */
mock.module("../../server/vault", () => ({
  getVault: async ({ data }: { data: { path?: string } }) => {
    throw new Error(`the dashboard reads no vault file (${data.path ?? "no path"})`);
  },
  // Each change directory holds a proposal; the panel reads which artifacts exist from it.
  getVaultChildren: async ({ data }: { data: { dir: string } }) => ({
    entries: /^openspec\/changes\/[^/]+$/.test(data.dir)
      ? [{ name: "proposal.md", path: `${data.dir}/proposal.md`, kind: "file" }]
      : [],
    generation: 0,
  }),
  getVaultMatches: async () => ({ shown: [], total: 0, generation: 0 }),
  previewVaultFile: async () => {
    throw new Error("the dashboard previews no vault file");
  },
  saveVaultFile: async () => {
    throw new Error("the dashboard saves no vault file");
  },
}));

const change = (
  name: string,
  done: number | undefined,
  total: number | undefined,
  extra: Partial<StudioChange> = {},
): StudioChange =>
  positioned({
    name,
    completedTasks: done,
    totalTasks: total,
    artifacts: [],
    ...extra,
  });

const DEFAULT = builtinWorkflow();

/** Every step before `submit`, recorded: a change without a plan is then at `submit`. */
const RECORDED_TO_SUBMIT = Object.fromEntries(
  DEFAULT.stages
    .slice(
      0,
      DEFAULT.stages.findIndex((stage) => stage.id === "submit"),
    )
    .flatMap((stage) =>
      stage.kind === "skill" ? [[stage.id, stage.steps.map((step) => step.skill)]] : [],
    ),
);

/** A change of a type without a plan, as the payload places it from its recorded steps. */
const unplanned = (
  name: string,
  steps: Record<string, string[]>,
  artifacts: StudioChange["artifacts"] = [],
): StudioChange => ({
  name,
  artifacts,
  planned: false,
  steps,
  position: pathPosition(DEFAULT, { steps }, { name }),
});

const changes = [
  change("acme-review", 0, 16),
  change("acme-build", 12, 20),
  change("acme-ready", 7, 7),
];

const payload = (list: StudioChange[], warnings: string[] = [], paths?: StudioPath[]) =>
  ({ changes: list, warnings, workflow: DEFAULT, ...(paths ? { paths } : {}) }) satisfies Pick<
    StudioCompanionPayload,
    "changes" | "warnings" | "workflow"
  > &
    Partial<Pick<StudioCompanionPayload, "paths">>;

/** The Overview at `/`, with the `change` address the route reads. */
async function mount(
  list: StudioChange[],
  client = new QueryClient(),
  companion?: string,
  paths?: StudioPath[],
) {
  const root = router.createRootRoute();
  const route = router.createRoute({
    getParentRoute: () => root,
    path: "/",
    validateSearch: (raw: { change?: unknown }) =>
      typeof raw.change === "string" ? { change: raw.change } : {},
    component: function Overview() {
      const { change: selected } = route.useSearch();
      return (
        <Dashboard payload={payload(list, [], paths)} selected={selected} companion={companion} />
      );
    },
  });
  const instance = router.createRouter({
    routeTree: root.addChildren([route]),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
  });
  await instance.load();
  const page = render(
    <QueryClientProvider client={client}>
      <router.RouterProvider router={instance} />
    </QueryClientProvider>,
  );
  await act(async () => {});
  return { page, instance, doc: page.container.ownerDocument };
}

const settle = () => act(async () => new Promise((done) => setTimeout(done, 20)));

/** The list cards' names, in order. */
const groups = (doc: Document) =>
  [...doc.querySelectorAll(".list-card h2")].map((heading) => heading.textContent);

const panel = (doc: Document) => doc.querySelector('[data-slot="sheet-content"]');

describe("Dashboard", () => {
  it("lists each change once under what it needs, in order, and no specs or skills", () => {
    const markup = staticMarkup(<Dashboard payload={payload(changes)} />);
    const order = ["Needs you", "Implementation started", "Ready to submit"].map((title) =>
      markup.indexOf(`>${title}</h2>`),
    );
    expect(order.every((index) => index !== -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    for (const name of ["acme-review", "acme-build", "acme-ready"]) {
      expect(markup.split(`data-change="${name}"`)).toHaveLength(2);
    }
    expect(markup.indexOf('data-change="acme-review"')).toBeLessThan(
      markup.indexOf(">Implementation started</h2>"),
    );
    expect(markup).not.toContain("Specs by Area");
    expect(markup).not.toContain("mate-apply-change");
  });

  it("lists submitted changes awaiting publication, marking the user's own and naming others", () => {
    const markup = staticMarkup(
      <Dashboard
        payload={{
          ...payload([change("acme-ready", 7, 7), change("acme-login", 5, 5)]),
          submitted: [
            {
              name: "acme-login",
              group: "acme/product@workset/acme-login",
              blocked: false,
              mine: true,
              author: "Acme Me",
            },
            { name: "acme-theirs", group: "", blocked: true, mine: false, author: "Acme Dev" },
          ],
        }}
      />,
    );
    expect(markup.indexOf(">Ready to submit</h2>")).toBeLessThan(
      markup.indexOf(">Awaiting publication</h2>"),
    );
    // A local copy of a submitted change is not also listed as active.
    expect(markup).not.toContain('data-change="acme-login"');
    expect(markup).toContain('data-submitted="acme-login"');
    expect(markup).toContain("Yours");
    expect(markup).toContain("acme/product@workset/acme-login");
    expect(markup).toContain("Acme Dev");
    expect(markup).toContain("Blocked");
    expect(markup).toContain("/mate-publish-artifact");
  });

  it("shows only submitted changes when nothing else is in flight", () => {
    const markup = staticMarkup(
      <Dashboard
        payload={{
          ...payload([]),
          submitted: [{ name: "acme-theirs", group: "", blocked: false, mine: false }],
        }}
      />,
    );
    expect(markup).not.toContain("No change is in flight");
    expect(markup).toContain("Someone else");
    expect(markup).toContain("no delivery branch");
  });

  it("shows a change's progress as done of total with a bar", () => {
    const markup = staticMarkup(<Dashboard payload={payload([change("acme-build", 12, 20)])} />);
    expect(markup).toContain("12 of 20 tasks");
    expect(markup).toContain('role="progressbar"');
    expect(markup).toContain('aria-valuenow="60"');
  });

  it("describes task progress without claiming agent activity in the list and detail", async () => {
    const { doc, page } = await mount([change("acme-partial", 12, 20)]);
    expect(groups(doc)).toEqual(["Implementation started"]);
    expect(doc.body.textContent).toContain("Some tasks are done; others remain");
    const row = doc.querySelector<HTMLButtonElement>('[data-change="acme-partial"]')!;
    expect(row.querySelector(".status-word")?.textContent).toBe("Implementation started");
    await act(async () => row.click());
    await settle();
    expect(panel(doc)!.querySelector(".status-word")?.textContent).toBe("Implementation started");
    expect(panel(doc)!.textContent).toContain("Apply change");
    expect(panel(doc)!.textContent).toContain("/mate-apply-change acme-partial");
    expect(doc.body.textContent).not.toContain("An agent is working through the tasks");
    expect(doc.body.textContent).not.toContain("Building");
    page.unmount();
  });

  it("draws a change on a named path with that path's stages", async () => {
    const kept = new Set(["propose", "apply", "submit", "publish"]);
    const bugfix = { ...DEFAULT, stages: DEFAULT.stages.filter((stage) => kept.has(stage.id)) };
    const dropped = DEFAULT.stages.find((stage) => !kept.has(stage.id))!.label;
    const paths: StudioPath[] = [
      { name: "default", label: "default", description: null, workflow: DEFAULT },
      { name: "bugfix", label: "Bugfix", description: null, workflow: bugfix },
    ];
    const fix = positioned(
      { name: "acme-fix", completedTasks: 12, totalTasks: 20, artifacts: [], workflow: "bugfix" },
      bugfix,
    );
    const { doc, page } = await mount([fix], new QueryClient(), undefined, paths);
    await act(async () =>
      doc.querySelector<HTMLButtonElement>('[data-change="acme-fix"]')!.click(),
    );
    await settle();
    const steps = [...panel(doc)!.querySelectorAll('[aria-label="Delivery Path"] li')].map(
      (step) => step.textContent,
    );
    expect(steps).toEqual(changePath(bugfix).map((stage) => stage.label));
    expect(steps).not.toContain(dropped);
    page.unmount();
  });

  it("draws no Delivery Path for a change on a path the companion does not declare", async () => {
    const paths: StudioPath[] = [
      { name: "default", label: "default", description: null, workflow: DEFAULT },
    ];
    // As the payload sends a change it could not place: no path and no position.
    const fix: StudioChange = {
      name: "acme-fix",
      completedTasks: 12,
      totalTasks: 20,
      artifacts: [],
    };
    const { doc, page } = await mount([fix], new QueryClient(), undefined, paths);
    await act(async () =>
      doc.querySelector<HTMLButtonElement>('[data-change="acme-fix"]')!.click(),
    );
    await settle();
    expect(panel(doc)!.querySelectorAll('[aria-label="Delivery Path"] li')).toHaveLength(0);
    page.unmount();
  });

  it("shows a plan's artifacts done of total while no task is done", () => {
    const markup = staticMarkup(
      <Dashboard
        payload={payload([
          change("acme-plan", undefined, undefined, {
            artifacts: [
              { id: "proposal", status: "done" },
              { id: "specs", status: "done" },
              { id: "tasks", status: "blocked" },
            ],
          }),
        ])}
      />,
    );
    expect(markup).toContain("2 of 3 artifacts");
    expect(markup).toContain('aria-valuenow="67"');
    expect(markup).toContain(">Needs you</h2>");
  });

  it("says so when a change tracks no tasks, and lists it under Needs you", () => {
    const markup = staticMarkup(
      <Dashboard payload={payload([change("acme-new", undefined, undefined)])} />,
    );
    expect(markup).toContain("No tasks");
    expect(markup).not.toContain('role="progressbar"');
    expect(markup).toContain(">Needs you</h2>");
  });

  it("labels and groups a change without a plan by its stage, never by tasks", () => {
    const markup = staticMarkup(
      <Dashboard
        payload={payload([
          unplanned("acme-glossary", {}),
          unplanned("acme-notes", RECORDED_TO_SUBMIT, [
            { id: "brief", path: "notes/acme-notes/brief.md" },
          ]),
        ])}
      />,
    );
    expect(markup).not.toContain("No tasks");
    expect(markup).not.toContain('role="progressbar"');
    expect(markup.indexOf('data-change="acme-glossary"')).toBeLessThan(
      markup.indexOf(">Ready to submit</h2>"),
    );
    expect(markup.indexOf('data-change="acme-notes"')).toBeGreaterThan(
      markup.indexOf(">Ready to submit</h2>"),
    );
    const submit = DEFAULT.stages.find((stage) => stage.id === "submit")!;
    expect(markup).toContain(`>${submit.label}<`);
  });

  it("puts a change with a validation issue under Needs you, saying it does not validate", () => {
    const markup = staticMarkup(
      <Dashboard
        payload={payload([change("acme-broken", 7, 7, { valid: false, issueCount: 2 })])}
      />,
    );
    expect(markup).toContain(">Needs you</h2>");
    expect(markup).not.toContain(">Ready to submit</h2>");
    expect(markup).toContain("the change does not validate");
    expect(markup).toContain("Invalid");
  });

  it("hides a group without changes, and says when no change is in flight", () => {
    expect(
      staticMarkup(<Dashboard payload={payload([change("acme-build", 1, 2)])} />),
    ).not.toContain(">Needs you</h2>");
    const empty = staticMarkup(<Dashboard payload={payload([])} />);
    expect(empty).toContain("No change is in flight in this companion.");
    expect(empty).not.toContain("list-card");
  });

  it("reports degraded collection without costing the list", () => {
    const markup = staticMarkup(<Dashboard payload={payload(changes, ["openspec list failed"])} />);
    expect(markup).toContain("openspec list failed");
    expect(markup).toContain("acme-build");
  });

  it("narrows to one group with a filter that shows its count", async () => {
    const { doc, page } = await mount(changes);
    const filter = [
      ...doc.querySelectorAll<HTMLButtonElement>('[aria-label="Show changes"] button'),
    ];
    expect(filter.map((button) => button.textContent)).toEqual([
      "All3",
      "Needs you1",
      "Implementation started1",
      "Ready to submit1",
    ]);
    await act(async () => filter[2]!.click());
    expect(groups(doc)).toEqual(["Implementation started"]);
    page.unmount();
  });

  it("opens a change in the panel, walks it with Next, and keeps it in the address", async () => {
    const { doc, instance, page } = await mount(changes);
    await act(async () =>
      doc.querySelector<HTMLButtonElement>('[data-change="acme-review"]')!.click(),
    );
    await settle();
    expect(instance.state.location.search).toMatchObject({ change: "acme-review" });
    const open = panel(doc)!;
    expect(open.textContent).toContain("1 of 3");
    expect(open.textContent).toContain("Human review");
    expect(open.textContent).toContain("/mate-apply-change acme-review");
    expect(open.querySelector('[data-copy="/mate-apply-change acme-review"]')).not.toBeNull();
    await act(async () =>
      open.querySelector<HTMLButtonElement>('button[aria-label="Next"]')!.click(),
    );
    await settle();
    expect(instance.state.location.search).toMatchObject({ change: "acme-build" });
    expect(panel(doc)!.textContent).toContain("2 of 3");
    page.unmount();
  });

  it("walks only what needs the person in a review pass", async () => {
    const list = [change("acme-a", 0, 3), change("acme-b", 1, 3), change("acme-c", 0, 4)];
    const { doc, instance, page } = await mount(list);
    const start = [...doc.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith("Start review pass"),
    )!;
    await act(async () => start.click());
    await settle();
    expect(instance.state.location.search).toMatchObject({ change: "acme-a" });
    expect(panel(doc)!.textContent).toContain("1 of 2 · Needs you");
    await act(async () =>
      panel(doc)!.querySelector<HTMLButtonElement>('button[aria-label="Next"]')!.click(),
    );
    await settle();
    expect(instance.state.location.search).toMatchObject({ change: "acme-c" });
    page.unmount();
  });

  it("reads a written artifact in the panel for review, and goes back to the summary", async () => {
    const client = new QueryClient();
    const path = "openspec/changes/acme-review/proposal.md";
    client.setQueryData(vaultQuery("0123456789", { path }).queryKey, {
      open: { path, content: "", token: "t", markdown: [{ t: "h1", c: ["Acme proposal"] }] },
    } as never);
    const review = change("acme-review", 0, 4, {
      artifacts: [
        { id: "proposal", status: "done" },
        { id: "design", status: "ready" },
      ],
    } as Partial<StudioChange>);
    const { doc, page } = await mount([review], client, "0123456789");
    await act(async () =>
      doc.querySelector<HTMLButtonElement>('[data-change="acme-review"]')!.click(),
    );
    await settle();
    const sections = [...panel(doc)!.querySelectorAll("section h3")].map((h) => h.textContent);
    expect(sections[0]).toStartWith("Artifacts");
    expect(panel(doc)!.querySelector<HTMLButtonElement>('[data-artifact="design"]')!.disabled).toBe(
      true,
    );
    await act(async () =>
      panel(doc)!.querySelector<HTMLButtonElement>('[data-artifact="proposal"]')!.click(),
    );
    await settle();
    expect(panel(doc)!.querySelector(".markdown-body h1")?.textContent).toBe("Acme proposal");
    const back = [...panel(doc)!.querySelectorAll("button")].find((button) =>
      button.textContent?.trim().endsWith("Artifacts"),
    )!;
    await act(async () => back.click());
    await settle();
    expect(panel(doc)!.querySelector(".markdown-body")).toBeNull();
    expect(panel(doc)!.textContent).toContain("Next step");
    page.unmount();
  });
});
