import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import type { MdNode, StudioChange } from "@uniqbit/mate-core/studio";

import { positioned } from "../../../test/positioned";

await import("../../../test/dom");

const realVault = { ...(await import("../../server/vault")) };
const realEventSource = (globalThis as { EventSource?: unknown }).EventSource;

const DIR = "openspec/changes/acme-review";

const server: {
  failListing?: boolean;
  files: Record<string, { heading: string; token: string; more?: MdNode[]; content?: string }>;
} = { files: {} };

mock.module("../../server/vault", () => ({
  getVault: async ({ data }: { data: { path?: string } }) => {
    const file = data.path ? server.files[data.path] : undefined;
    return file
      ? {
          open: {
            path: data.path,
            content: file.content ?? `# ${file.heading}`,
            token: file.token,
            markdown: [{ t: "h1", c: [file.heading] }, ...(file.more ?? [])],
          },
        }
      : { refusal: "The file does not exist." };
  },
  getVaultChildren: async ({ data }: { data: { dir: string } }) => {
    if (server.failListing) throw new Error("Listing failed");
    const names = new Map<string, "file" | "directory">();
    for (const path of Object.keys(server.files)) {
      if (!path.startsWith(`${data.dir}/`)) continue;
      const [name, ...rest] = path.slice(data.dir.length + 1).split("/");
      names.set(name!, rest.length > 0 ? "directory" : "file");
    }
    if (!names.size) return null;
    return {
      entries: [...names].map(([name, kind]) => ({ name, path: `${data.dir}/${name}`, kind })),
      generation: 0,
    };
  },
  getVaultMatches: async () => ({ shown: [], total: 0, generation: 0 }),
  previewVaultFile: async () => {
    throw new Error("the panel previews no vault file");
  },
  saveVaultFile: async () => {
    throw new Error("the panel saves no vault file");
  },
}));

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(_type: "message", listener: (event: { data: string }) => void) {
    this.onmessage = listener;
  }
  close() {}
  emit(event: object) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}
(globalThis as { EventSource: unknown }).EventSource = FakeEventSource;

afterAll(() => {
  mock.module("../../server/vault", () => ({ ...realVault }));
  (globalThis as { EventSource?: unknown }).EventSource = realEventSource;
});

const { act, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { Dashboard } = await import("./dashboard");
const { useVaultUi } = await import("../../stores/vault-ui");
const { usePanelUi } = await import("../../stores/panel-ui");
const { useReviewUi } = await import("../../stores/review-ui");

const review = positioned({
  name: "acme-review",
  completedTasks: 0,
  totalTasks: 4,
  artifacts: [
    { id: "proposal", status: "done" },
    { id: "specs", status: "ready" },
    { id: "design", status: "ready" },
    { id: "tasks", status: "ready" },
  ],
} as StudioChange);

async function mount(change: StudioChange = review) {
  const root = router.createRootRoute();
  const route = router.createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => (
      <Dashboard
        payload={{ changes: [change], warnings: [] }}
        selected={change.name}
        companion="0123456789"
      />
    ),
  });
  const instance = router.createRouter({
    routeTree: root.addChildren([route]),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
  });
  await instance.load();
  const page = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <router.RouterProvider router={instance} />
    </QueryClientProvider>,
  );
  await settle();
  return { page, doc: page.container.ownerDocument };
}

const settle = () => act(async () => new Promise((done) => setTimeout(done, 30)));
const panel = (doc: Document) => doc.querySelector('[data-slot="sheet-content"]')!;
const row = (doc: Document, id: string) =>
  panel(doc).querySelector<HTMLButtonElement>(`[data-artifact="${id}"]`)!;
let generation = 0;
const treeMoves = async () => {
  await act(async () => useVaultUi.getState().setGeneration(++generation));
  await settle();
};
const back = async (doc: Document) => {
  const button = [...panel(doc).querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.trim().endsWith("Artifacts"),
  )!;
  await act(async () => button.click());
  await settle();
};

beforeEach(() => {
  server.files = { [`${DIR}/proposal.md`]: { heading: "Acme proposal", token: "p1" } };
  localStorage.clear();
  useReviewUi.setState({ reviewed: {} });
  usePanelUi.setState({ wide: false });
  document.documentElement.removeAttribute("data-panel-wide");
});

describe("the change panel follows the companion", () => {
  it("follows and reviews a schema's nested file", async () => {
    const path = `${DIR}/docs/brief.md`;
    const { doc, page } = await mount({
      ...review,
      artifacts: [{ id: "brief", status: "done", outputPath: "docs/brief.md" }],
    });
    try {
      const brief = row(doc, "brief");
      expect(brief.disabled).toBe(true);
      server.files[path] = { heading: "Acme brief", token: "b1" };
      await treeMoves();
      expect(brief.textContent).toContain("read");
      expect(brief.disabled).toBe(false);
      await open(doc, "brief");
      expect(panel(doc).querySelector("code")?.textContent).toBe("docs/brief.md");
      expect(panel(doc).querySelector(".markdown-body h1")?.textContent).toBe("Acme brief");
      await markReviewed(doc);
      await back(doc);
      server.files[path]!.token = "b2";
      await treeMoves();
      expect(row(doc, "brief").hasAttribute("data-changed")).toBe(true);
      delete server.files[path];
      await treeMoves();
      expect(row(doc, "brief").textContent).toContain("not yet");
      expect(row(doc, "brief").disabled).toBe(true);
    } finally {
      page.unmount();
    }
  });

  it("keeps the last listing when a refresh fails", async () => {
    server.files[`${DIR}/design.md`] = { heading: "Design", token: "d1" };
    const { doc, page } = await mount();
    try {
      expect(row(doc, "design").disabled).toBe(false);
      server.failListing = true;
      await treeMoves();
      expect(row(doc, "design").disabled).toBe(false);
    } finally {
      server.failListing = false;
      page.unmount();
    }
  });

  it("uses the reported filename and keeps patterns and outside paths disabled", async () => {
    server.files[`${DIR}/docs/windows.md`] = { heading: "Windows", token: "w1" };
    server.files[`${DIR}/notes.markdown`] = { heading: "Notes", token: "n1" };
    const { doc, page } = await mount({
      ...review,
      artifacts: [
        { id: "brief", status: "blocked", outputPath: "notes.markdown" },
        { id: "windows", status: "ready", outputPath: "docs\\windows.md" },
        { id: "text", status: "done", outputPath: "notes.txt" },
        { id: "reports", status: "done", outputPath: "reports/**/*.md" },
        { id: "drafts", status: "blocked", outputPath: "drafts/*.md" },
        { id: "outside", status: "done", outputPath: "../other.md" },
        { id: "absolute", status: "done", outputPath: "/other.md" },
      ],
    });
    try {
      expect(row(doc, "brief").disabled).toBe(false);
      expect(row(doc, "windows").disabled).toBe(false);
      expect(row(doc, "drafts").textContent).toContain("not yet");
      for (const id of ["reports", "text", "outside", "absolute"]) {
        expect(row(doc, id).disabled).toBe(true);
        expect(row(doc, id).textContent).toContain("done");
      }
    } finally {
      page.unmount();
    }
  });

  it("makes a written artifact and spec file readable without a refresh", async () => {
    const { doc, page } = await mount();
    expect(row(doc, "design").disabled).toBe(true);
    server.files[`${DIR}/design.md`] = { heading: "Acme design", token: "d1" };
    server.files[`${DIR}/specs/acme-api/spec.md`] = { heading: "Acme API", token: "s1" };
    await treeMoves();
    expect(row(doc, "design").disabled).toBe(false);
    expect(
      panel(doc).querySelector(`[data-artifact-file="${DIR}/specs/acme-api/spec.md"]`),
    ).not.toBeNull();
    page.unmount();
  });

  it("says that a change skips its specs", async () => {
    const { doc, page } = await mount({
      ...review,
      artifacts: review.artifacts.map((artifact) =>
        artifact.id === "specs" ? { ...artifact, status: "skipped" } : artifact,
      ),
    });
    expect(row(doc, "specs").textContent).toContain("skipped");
    expect(row(doc, "design").textContent).toContain("not yet");
    page.unmount();
  });

  it("re-renders the open artifact when it changes and says when it is removed", async () => {
    const { doc, page } = await mount();
    await act(async () => row(doc, "proposal").click());
    await settle();
    expect(panel(doc).querySelector(".markdown-body h1")?.textContent).toBe("Acme proposal");
    server.files[`${DIR}/proposal.md`] = { heading: "Acme proposal, revised", token: "p2" };
    await act(async () => FakeEventSource.last!.emit({ kind: "changed", token: "p2" }));
    await settle();
    expect(panel(doc).querySelector(".markdown-body h1")?.textContent).toBe(
      "Acme proposal, revised",
    );
    delete server.files[`${DIR}/proposal.md`];
    await act(async () => FakeEventSource.last!.emit({ kind: "removed" }));
    await treeMoves();
    expect(panel(doc).querySelector('[role="status"]')?.textContent).toBe(
      "This artifact no longer exists.",
    );
    page.unmount();
  });
});

const button = (doc: Document, text: string) =>
  [...panel(doc).querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.trim().startsWith(text),
  )!;
const open = async (doc: Document, id: string) => {
  await act(async () => row(doc, id).click());
  await settle();
};
const diffLines = (doc: Document) =>
  [...panel(doc).querySelectorAll("[data-diff-line]")].map(
    (line) => `${line.getAttribute("data-diff-line")}:${line.lastElementChild?.textContent}`,
  );
const markReviewed = async (doc: Document) => {
  const mark = panel(doc).querySelector<HTMLButtonElement>("[data-mark-reviewed]")!;
  await act(async () => {
    mark.focus();
    mark.click();
  });
};

describe("review against the version marked reviewed", () => {
  it("marks a reviewed artifact that changed since, also after a reload", async () => {
    server.files[`${DIR}/design.md`] = { heading: "Acme design", token: "d1" };
    const { doc, page } = await mount();
    await open(doc, "proposal");
    await markReviewed(doc);
    await back(doc);
    server.files[`${DIR}/proposal.md`] = { heading: "Acme proposal, revised", token: "p2" };
    server.files[`${DIR}/design.md`] = { heading: "Acme design, revised", token: "d2" };
    await treeMoves();
    expect(row(doc, "proposal").hasAttribute("data-changed")).toBe(true);
    expect(row(doc, "design").hasAttribute("data-changed")).toBe(false);
    page.unmount();
    useReviewUi.setState({ reviewed: {} });
    const again = await mount();
    expect(row(again.doc, "proposal").hasAttribute("data-changed")).toBe(true);
    again.page.unmount();
  });

  it("shows Current as before and Changes as a line diff against the review", async () => {
    server.files[`${DIR}/tasks.md`] = {
      heading: "Tasks",
      token: "t1",
      content: "# Tasks\n- [ ] 1.1 Greet\n- [ ] 1.2 Test",
    };
    const { doc, page } = await mount();
    await open(doc, "tasks");
    await act(async () => button(doc, "Changes").click());
    expect(panel(doc).textContent).toContain("Not reviewed yet");
    await markReviewed(doc);
    expect(button(doc, "Reviewed").getAttribute("aria-disabled")).toBe("true");
    expect(doc.activeElement).toBe(button(doc, "Reviewed"));
    server.files[`${DIR}/tasks.md`] = {
      heading: "Tasks",
      token: "t2",
      content: "# Tasks\n- [x] 1.1 Greet\n- [ ] 1.2 Test\n- [ ] 2.1 Say goodbye",
    };
    await act(async () => FakeEventSource.last!.emit({ kind: "changed", token: "t2" }));
    await settle();
    expect(diffLines(doc)).toEqual([
      "same:# Tasks",
      "removed:- [ ] 1.1 Greet",
      "added:- [x] 1.1 Greet",
      "same:- [ ] 1.2 Test",
      "added:- [ ] 2.1 Say goodbye",
    ]);
    expect(panel(doc).querySelector("[data-change-count]")?.textContent).toBe("+2 −1");
    await act(async () => button(doc, "Current").click());
    expect(panel(doc).querySelector(".markdown-body h1")?.textContent).toBe("Tasks");
    expect(panel(doc).querySelector("[data-diff]")).toBeNull();
    await markReviewed(doc);
    await act(async () => button(doc, "Changes").click());
    expect(panel(doc).textContent).toContain("No changes since your review");
    page.unmount();
  });

  it("announces a change to another reviewed artifact and opens its changes", async () => {
    server.files[`${DIR}/design.md`] = { heading: "Acme design", token: "d1" };
    const { doc, page } = await mount();
    await open(doc, "design");
    await markReviewed(doc);
    await back(doc);
    await open(doc, "proposal");
    server.files[`${DIR}/design.md`] = { heading: "Acme design, revised", token: "d2" };
    await treeMoves();
    const notice = () => panel(doc).querySelector("[data-update-notice]");
    expect(notice()?.textContent).toContain("design changed since your review");
    await act(async () => button(doc, "Show changes").click());
    await settle();
    expect(diffLines(doc)).toEqual(["removed:# Acme design", "added:# Acme design, revised"]);
    expect(notice()).toBeNull();
    expect(doc.activeElement?.getAttribute("data-reader-view")).toBe("changes");
    await back(doc);
    await open(doc, "proposal");
    await act(async () =>
      notice()!.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click(),
    );
    expect(notice()).toBeNull();
    expect(doc.activeElement?.id).toBe("side-panel-close");
    page.unmount();
  });

  it("marks a declared artifact outside the change folder that changed since review", async () => {
    const declared = positioned({
      name: "acme-notes",
      artifacts: [{ id: "brief", path: "notes/acme-notes/brief.md" }],
    } as StudioChange);
    server.files["notes/acme-notes/brief.md"] = { heading: "Acme brief", token: "b1" };
    const { doc, page } = await mount(declared);
    await open(doc, "brief");
    await markReviewed(doc);
    await back(doc);
    server.files["notes/acme-notes/brief.md"] = { heading: "Acme brief, revised", token: "b2" };
    await treeMoves();
    expect(row(doc, "brief").hasAttribute("data-changed")).toBe(true);
    expect(panel(doc).querySelector("[data-update-notice]")?.textContent).toContain(
      "brief changed since your review",
    );
    page.unmount();
  });
});

describe("the panel width", () => {
  it("widens on request and remembers it in the browser", async () => {
    const { doc, page } = await mount();
    const toggle = panel(doc).querySelector<HTMLButtonElement>('[aria-label="Widen panel"]')!;
    const html = doc.documentElement;
    expect(html.hasAttribute("data-panel-wide")).toBe(false);
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(html.hasAttribute("data-panel-wide")).toBe(true);
    expect(localStorage.getItem("mate-studio-panel-wide")).toBe("1");
    page.unmount();
    usePanelUi.setState({ wide: false });
    const again = await mount();
    const restored = panel(again.doc).querySelector('[aria-label="Widen panel"]');
    expect(restored?.getAttribute("aria-pressed")).toBe("true");
    again.page.unmount();
  });
});
