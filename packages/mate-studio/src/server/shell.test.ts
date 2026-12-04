import { describe, expect, it } from "bun:test";

import type { StudioServiceSummary } from "@uniqbit/mate-core/studio";

import { pluginViewsFor } from "./shell";

const ACME = "a".repeat(16);
const ACME_OTHER = "b".repeat(16);

const notes: StudioServiceSummary = {
  id: "acme-notes",
  label: "Acme notes",
  heldBy: [ACME],
  views: [{ id: "notes", label: "Notes", moduleUrl: "/studio/plugins/acme-notes/notes/view.js" }],
};

const viewIds = (digest: string | null) => pluginViewsFor([notes], digest).map((v) => v.view);

describe("A service learns which companions hold it", () => {
  it("lists the view for a selected companion that holds the plugin", () => {
    expect(viewIds(ACME)).toEqual(["notes"]);
  });

  it("hides the view for a selected companion that does not hold it", () => {
    expect(viewIds(ACME_OTHER)).toEqual([]);
  });
});
