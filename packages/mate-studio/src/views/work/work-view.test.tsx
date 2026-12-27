import { afterAll, describe, expect, it, mock } from "bun:test";

import type {
  WorkLaunchOffer,
  StudioWorkCard,
  StudioWorkPayload,
  WorkResult,
} from "@uniqbit/mate-core/studio";

import { staticMarkup } from "../../../test/render";
import { acceptedActions, dropTargetsOf } from "./work-card-model";
import { validateWorkSearch } from "./work-search";

/** What the fake server does before it answers; mock.module is process-wide, so it is put back. */
let onAction = async (): Promise<WorkResult> => ({ ok: true });
const realWork = await import("../../server/work");
mock.module("../../server/work", () => ({ ...realWork, runWorkAction: () => onAction() }));
afterAll(() => {
  mock.module("../../server/work", () => ({ ...realWork }));
});

const { act, fireEvent, render: mount, within } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { useState } = await import("react");
const { workResultOf } = await import("./use-work-action");
const { Work } = await import("./work-view");

function card(overrides: Partial<StudioWorkCard> = {}): StudioWorkCard {
  return {
    id: "acme-login",
    title: "Acme login",
    memberNames: ["acme-login"],
    claimMemberNames: ["acme-login"],
    offers: [],
    needsYou: false,
    bucket: "local",
    claim: { kind: "none" },
    progress: { kind: "none" },
    stage: "human-review",
    stageLabel: "Review proposal",
    sharing: {
      presence: "local",
      missingMembers: [],
      sync: "in-sync",
      stale: false,
      remoteOnly: false,
    },
    members: [
      {
        name: "acme-login",
        stage: "human-review",
        stageLabel: "Review proposal",
        delivered: false,
      },
    ],
    done: false,
    actions: { share: null, "start-manual": null },
    diagnostics: [],
    ...overrides,
  };
}

const SHARED = {
  presence: "shared" as const,
  missingMembers: [],
  sync: "in-sync" as const,
  stale: false,
  remoteOnly: false,
};

function payload(overrides: Partial<StudioWorkPayload> = {}): StudioWorkPayload {
  return {
    operator: { id: "dev@acme.test", label: "Acme Developer" },
    gitBacked: true,
    team: { remote: "origin", branch: "main", fetchedAt: "2026-11-02T11:00:00.000Z" },
    cards: [
      card({
        id: "acme-idea",
        title: "Acme idea",
        bucket: "scratchpad",
        memberNames: [],
        members: [],
        actions: {},
      }),
      card(),
      card({
        id: "acme-taken",
        title: "Acme taken",
        bucket: "remote",
        sharing: SHARED,
        claim: { kind: "other", label: "Acme Teammate" },
        actions: { claim: "claimed by Acme Teammate" },
      }),
      card({
        id: "acme-open",
        title: "Acme open",
        bucket: "remote",
        sharing: SHARED,
        actions: { claim: null },
      }),
    ],
    linkedRepositories: ["acme/web"],
    ticketFormat: "none",
    diagnostics: [],
    ...overrides,
  };
}

const render = (data: StudioWorkPayload, bucket?: StudioWorkCard["bucket"]) =>
  staticMarkup(
    <Work payload={data} search={{ companion: "0123456789", ...(bucket ? { bucket } : {}) }} />,
  );

describe("Work's address", () => {
  it("validates the bucket, dropping unknown values", () => {
    expect(validateWorkSearch({ bucket: "remote" })).toEqual({ bucket: "remote" });
    expect(validateWorkSearch({ bucket: "team" })).toEqual({});
  });
});

describe("Work on a plain installation", () => {
  it("offers Scratchpad, Local work and Remote work", async () => {
    const markup = render(payload());
    for (const label of ["Scratchpad", "Local work", "Remote work"])
      expect(markup).toContain(label);
    expect(markup).toContain("What should we build or improve?");
    expect(markup).toContain(">Save<");
  });

  it("shows each Workset once, in its bucket, with its claim in words", async () => {
    const remote = render(payload(), "remote");
    expect(remote.match(/data-workset="acme-taken"/g)).toHaveLength(1);
    expect(remote).toContain("Claimed by Acme Teammate");
    expect(remote).toContain("Available");
    expect(remote).toContain('data-work-action="claim"');
    const local = render(payload(), "local");
    expect(local).toContain('data-work-action="share"');
    expect(local).toContain('data-work-action="start-manual"');
    expect(local.indexOf('data-workset="acme-taken"')).toBeGreaterThan(
      local.indexOf('data-work-lane="remote"'),
    );
    expect(local.indexOf('data-workset="acme-login"')).toBeLessThan(
      local.indexOf('data-work-lane="remote"'),
    );
  });

  it("names the change on a prompt only when several changes offer the same action", () => {
    const offer = (subject: string) => ({
      action: "apply-change",
      subject,
      label: "Apply",
      prompts: { claude: `/mate-apply-change ${subject}` },
    });
    const several = render(
      payload({ cards: [card({ offers: [offer("acme-a"), offer("acme-b")] })] }),
      "local",
    );
    for (const subject of ["acme-a", "acme-b"]) {
      expect(several).toContain(`Apply prompt for Claude Code: ${subject}</button>`);
      expect(several).toContain(`data-copy-label="Apply prompt for Claude Code: ${subject}"`);
    }
    const one = render(payload({ cards: [card({ offers: [offer("acme-a")] })] }), "local");
    expect(one).toContain("Apply prompt for Claude Code</button>");
  });

  it("says nothing is left to claim when all shared work is in Local work", () => {
    const mine = card({ claim: { kind: "mine", label: "Acme Developer" }, sharing: SHARED });
    expect(render(payload({ cards: [mine] }), "remote")).toContain("No shared work to claim.");
    expect(render(payload({ cards: [card()] }), "remote")).toContain("Nothing shared.");
  });

  it("names no stage for work only on the inbox", () => {
    const markup = render(
      payload({
        cards: [card({ bucket: "remote", sharing: { ...SHARED, remoteOnly: true } })],
      }),
      "remote",
    );
    expect(markup).toContain("Only on the inbox");
    expect(markup).not.toContain("Review proposal");
  });

  it("names progress on a Delivery Branch and the sync state", async () => {
    const markup = render(
      payload({
        cards: [
          card({
            bucket: "remote",
            sharing: SHARED,
            progress: { kind: "elsewhere", branch: "workset/acme-login" },
            actions: { claim: "in progress on workset/acme-login" },
          }),
          card({
            id: "acme-mine",
            claim: { kind: "mine", label: "Acme Developer" },
            sharing: { ...SHARED, sync: "behind" },
          }),
        ],
      }),
      "remote",
    );
    expect(markup).toContain("In progress on workset/acme-login");
    expect(markup).not.toContain("Available");
    const local = render(
      payload({
        cards: [
          card({
            claim: { kind: "mine", label: "Acme Developer" },
            sharing: { ...SHARED, sync: "behind" },
          }),
        ],
      }),
      "local",
    );
    expect(local).toContain("Claimed by you (Acme Developer)");
    expect(local).toContain("The shared version is newer; take it with mate artifact take");
  });

  it("names stale shared information and the failure", async () => {
    const markup = render(
      payload({
        team: { remote: "origin", branch: "main", failure: "could not resolve host" },
      }),
    );
    expect(markup).toContain("Stale: could not resolve host");
  });

  it("shows multi-change progress on one card with its members", async () => {
    const group = card({
      memberNames: ["acme-login-api", "acme-login-ui"],
      members: [
        { name: "acme-login-api", stage: "done", stageLabel: "Done", delivered: true },
        {
          name: "acme-login-ui",
          stage: "propose",
          stageLabel: "Propose",
          delivered: false,
          problem: "neither active nor archived",
        },
      ],
      stage: "propose",
      stageLabel: "Propose",
      diagnostics: ["acme-login-ui: neither active nor archived"],
    });
    const markup = render(payload({ cards: [group] }), "local");
    expect(markup.match(/data-workset="acme-login"/g)).toHaveLength(1);
    expect(markup).toContain("2 changes");
    expect(markup).toContain("acme-login-ui: neither active nor archived");
    expect(markup).not.toContain(">Done<");
  });
});

describe("a failed request", () => {
  it("is shown as a refusal with the server's reason", () => {
    const refusal = workResultOf({ data: { ok: true }, error: new Error("ticket is too long") });
    expect(refusal).toEqual({ ok: false, kind: "failed", reason: "ticket is too long" });
  });
});

describe("drag targets", () => {
  it("Local work drops on Remote work to share; available Remote work drops on Local to claim", () => {
    expect(dropTargetsOf(card())).toEqual({ remote: "share" });
    expect(dropTargetsOf(card({ bucket: "remote", actions: { claim: null } }))).toEqual({
      local: "claim",
    });
    expect(dropTargetsOf(card({ bucket: "remote", actions: { claim: "claimed" } }))).toEqual({});
    expect(dropTargetsOf(card({ actions: { share: "read-only" } }))).toEqual({});
  });

  it("your claimed work drops on Remote work to release it; nothing drops on Scratchpad", () => {
    const mine = card({
      claim: { kind: "mine", label: "Acme Developer" },
      actions: { share: null, release: null },
    });
    expect(dropTargetsOf(mine)).toEqual({ remote: "release" });
    expect(dropTargetsOf(card({ bucket: "scratchpad", actions: {} }))).toEqual({});
  });

  it("lays out all three buckets as lanes, with a drag handle only on movable cards", async () => {
    const markup = render(payload());
    for (const lane of ["scratchpad", "local", "remote"])
      expect(markup).toContain(`data-work-lane="${lane}"`);
    expect(markup).toContain('data-work-drag="acme-login"');
    expect(markup).toContain('data-work-drag="acme-open"');
    expect(markup).not.toContain('data-work-drag="acme-taken"');
    expect(markup).not.toContain('data-work-drag="acme-idea"');
    expect(markup).toContain('aria-label="Move Acme login"');
  });

  it("escapes Workset text and keeps a draft across a refetch", async () => {
    const { useWorkUi } = await import("../../stores/work-ui");
    const hostile = card({ title: '<img src=x onerror="alert(1)">', bucket: "local" });
    const markup = render(payload({ cards: [hostile] }), "local");
    expect(markup).not.toContain("<img src=x");
    expect(markup).toContain("&lt;img src=x");
    useWorkUi.getState().setDraft("0123456789", "Acme unsaved idea");
    useWorkUi.getState().open({ kind: "share", workset: "acme-login" });
    render(payload({ cards: [] }));
    expect(useWorkUi.getState().drafts["0123456789"]).toBe("Acme unsaved idea");
    expect(useWorkUi.getState().dialog).toEqual({ kind: "share", workset: "acme-login" });
    useWorkUi.getState().setDraft("0123456789", "");
    useWorkUi.getState().close();
  });

  it("only accepted actions are offered", () => {
    expect(acceptedActions(card({ actions: { claim: "claimed", share: null } }))).toEqual([
      "share",
    ]);
  });
});

describe("focus after an action", () => {
  it("lands on the first action of the card where the action moved it", async () => {
    const instance = router.createRouter({
      routeTree: router.createRootRoute(),
      history: router.createMemoryHistory({ initialEntries: ["/?companion=0123456789"] }),
    });
    await instance.load();
    const claimed = card({
      id: "acme-open",
      title: "Acme open",
      claimMemberNames: ["acme-open"],
      claim: { kind: "mine", label: "Acme Developer" },
      sharing: SHARED,
      actions: { release: null, "start-manual": null },
    });
    let move = () => {};
    function Live() {
      const [data, setData] = useState(payload());
      move = () => setData(payload({ cards: [claimed] }));
      return <Work payload={data} search={{ companion: "0123456789", bucket: "remote" }} />;
    }
    onAction = async () => ({ ok: true });
    const page = mount(
      <QueryClientProvider client={new QueryClient()}>
        <router.RouterContextProvider router={instance}>
          <Live />
        </router.RouterContextProvider>
      </QueryClientProvider>,
    );
    const open = page.container.querySelector('[data-workset="acme-open"]') as HTMLElement;
    fireEvent.click(within(open).getByRole("button", { name: "Claim" }));
    fireEvent.click(within(page.getByRole("dialog")).getByRole("button", { name: "Claim" }));
    await act(async () => new Promise((done) => setTimeout(done, 50)));
    expect(page.queryByRole("dialog")).toBeNull();
    await act(async () => move());

    const moved = page.container.querySelector('[data-workset="acme-open"]') as HTMLElement;
    expect(document.activeElement).toBe(
      within(moved).getByRole("button", { name: "Continue manually" }),
    );
  });
});

describe("the prompts for continuing manually", () => {
  async function continued(offers: WorkLaunchOffer[], promptProblem?: string, problems?: string[]) {
    onAction = async () => ({ ok: true, offers, ...(problems ? { problems } : {}) });
    const instance = router.createRouter({
      routeTree: router.createRootRoute(),
      history: router.createMemoryHistory({ initialEntries: ["/?companion=0123456789"] }),
    });
    await instance.load();
    const page = mount(
      <QueryClientProvider client={new QueryClient()}>
        <router.RouterContextProvider router={instance}>
          <Work
            payload={payload({
              cards: [card({ actions: { "start-manual": null } })],
              ...(promptProblem ? { promptProblem } : {}),
            })}
            search={{ companion: "0123456789", bucket: "local" }}
          />
        </router.RouterContextProvider>
      </QueryClientProvider>,
    );
    const shown = within(page.container);
    fireEvent.click(shown.getByRole("button", { name: "Continue manually" }));
    fireEvent.click(within(page.getByRole("dialog")).getByRole("button", { name: "Continue" }));
    await act(async () => new Promise((done) => setTimeout(done, 50)));
    return page.getByRole("dialog");
  }

  const apply = (subject: string, prompts: WorkLaunchOffer["prompts"]): WorkLaunchOffer => ({
    action: "apply-change",
    label: "Apply",
    subject,
    prompts,
  });
  const labels = (dialog: HTMLElement) =>
    [...dialog.querySelectorAll("[data-copy]")].map(
      (button) => button.parentElement?.previousElementSibling?.textContent,
    );

  it("names the runtime of each prompt, also when the text is the same", async () => {
    const text = "Use the mate-apply-change skill on change acme-login.";
    const dialog = await continued([apply("acme-login", { opencode: text, shared: text })]);
    expect(labels(dialog)).toEqual(["Apply prompt for OpenCode", "Apply prompt"]);
  });

  it("names the change of each prompt when there are several", async () => {
    const dialog = await continued([
      apply("acme-refresh", { shared: "refresh" }),
      apply("acme-revoke", { shared: "revoke" }),
    ]);
    expect(labels(dialog)).toEqual(["Apply prompt: acme-refresh", "Apply prompt: acme-revoke"]);
    within(dialog).getByRole("button", { name: "Copy Apply prompt: acme-revoke" });
  });

  it("shows what keeps another change from its prompt", async () => {
    const dialog = await continued([apply("acme-login", { claude: "apply" })], undefined, [
      "acme-audit lacks its tasks artifact",
    ]);
    expect(labels(dialog)).toHaveLength(1);
    expect(dialog.textContent).toContain("acme-audit lacks its tasks artifact");
  });

  it("names the reason when no runtime can get a prompt", async () => {
    const dialog = await continued([], "framework.yaml is missing.");
    expect(dialog.textContent).toContain("It is yours to continue. framework.yaml is missing.");
    expect(render(payload({ promptProblem: "framework.yaml is missing." }))).toContain(
      "framework.yaml is missing.",
    );
  });

  it("says when there is none to copy", async () => {
    const dialog = await continued([]);
    expect(dialog.textContent).toContain("Studio has no prompt to copy for it.");
    expect(dialog.textContent).not.toContain("A copied prompt runs");
  });
});
