import { describe, expect, test } from "bun:test";

import {
  handoffLines,
  renderHandoff,
  type Handoff,
  type HandoffAction,
  type SkillAction,
} from "./handoff";

const submit: SkillAction = { kind: "skill", skill: "mate-submit-change", change: "acme-fix" };

function render(actions: HandoffAction[], rest: Partial<Handoff> = {}): string {
  return renderHandoff({ actions, optional: [], counted: [], ...rest }, "claude");
}

describe("renderHandoff with one action", () => {
  test("a skill action is the bare last line", () => {
    expect(render([submit])).toBe("## Next steps\n/mate-submit-change acme-fix");
  });

  test("its note stands on the line above", () => {
    expect(
      render([
        { kind: "skill", skill: "mate-apply-change", change: "acme-fix", note: "2 tasks open" },
      ]),
    ).toBe("## Next steps\n2 tasks open:\n/mate-apply-change acme-fix");
  });

  test("its review prefix stands on the line above, joined with a note", () => {
    expect(render([{ ...submit, afterReview: true }])).toBe(
      "## Next steps\nAfter your review:\n/mate-submit-change acme-fix",
    );
    expect(render([{ ...submit, afterReview: true, note: "not submitted" }])).toBe(
      "## Next steps\nAfter your review (not submitted):\n/mate-submit-change acme-fix",
    );
  });

  test("a text action is its text", () => {
    expect(render([{ kind: "text", text: "Merge workset/acme-fix" }])).toBe(
      "## Next steps\nMerge workset/acme-fix",
    );
  });

  test("another runtime's syntax", () => {
    expect(renderHandoff({ actions: [submit], optional: [], counted: [] }, "pi")).toBe(
      "## Next steps\n/skill:mate-submit-change acme-fix",
    );
  });
});

describe("handoffLines", () => {
  const lines = (actions: HandoffAction[]) =>
    handoffLines({ actions, optional: [], counted: [] }, "claude");

  test("a lone action's next line is its bare invocation, its lead a note line above", () => {
    expect(
      lines([
        { kind: "skill", skill: "mate-apply-change", change: "acme-fix", note: "2 tasks open" },
      ]),
    ).toEqual(["note: 2 tasks open:", "next: /mate-apply-change acme-fix"]);
    expect(lines([{ ...submit, afterReview: true }])).toEqual([
      "note: After your review:",
      "next: /mate-submit-change acme-fix",
    ]);
    expect(lines([submit])).toEqual(["next: /mate-submit-change acme-fix"]);
  });

  test("several actions keep their inline form", () => {
    expect(
      lines([
        { kind: "text", text: "Merge workset/acme-fix" },
        { ...submit, afterReview: true, note: "not submitted" },
      ]),
    ).toEqual([
      "next: Merge workset/acme-fix",
      "next: After your review: /mate-submit-change acme-fix (not submitted)",
    ]);
  });
});
