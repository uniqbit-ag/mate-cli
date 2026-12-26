import { describe, expect, test } from "bun:test";

import {
  applyBranchTemplate,
  branchTemplatePrefixes,
  DEFAULT_BRANCH_TEMPLATE,
  matchBranchTemplate,
  NO_KINDS,
  branchSettingProblem,
  parseBranchTemplate,
  worksetIdInBranch,
} from "./branch-template";

describe("applyBranchTemplate", () => {
  test.each([
    [DEFAULT_BRANCH_TEMPLATE, "workset/acme-fix", "workset/ABC-123-acme-fix"],
    ["feature/{ticket}-{workset}", "feature/acme-fix", "feature/ABC-123-acme-fix"],
    ["feature/{ticket}/{workset}", "feature/acme-fix", "feature/ABC-123/acme-fix"],
    ["feature/{workset}", "feature/acme-fix", "feature/acme-fix"],
    ["feature/{workset}_{ticket}", "feature/acme-fix", "feature/acme-fix_ABC-123"],
    ["feature/{ticket}{workset}", "feature/acme-fix", "feature/ABC-123acme-fix"],
  ])("%s without and with a ticket", (template, plain, ticketed) => {
    expect(applyBranchTemplate(template, "acme-fix", undefined, NO_KINDS)).toBe(plain);
    expect(applyBranchTemplate(template, "acme-fix", null, NO_KINDS)).toBe(plain);
    expect(applyBranchTemplate(template, "acme-fix", "ABC-123", NO_KINDS)).toBe(ticketed);
  });
});

describe("applyBranchTemplate with {kind}", () => {
  const kinds = ["feature", "bugfix", "app"];

  test("{kind}/{ticket}-{workset} with and without a ticket and kind", () => {
    const template = "{kind}/{ticket}-{workset}";
    expect(applyBranchTemplate(template, "acme-fix", null, { kinds })).toBe("feature/acme-fix");
    expect(applyBranchTemplate(template, "acme-fix", "ABC-123", { kinds })).toBe(
      "feature/ABC-123-acme-fix",
    );
    expect(
      applyBranchTemplate(template, "acme-fix", null, {
        kind: "bugfix",
        kinds,
      }),
    ).toBe("bugfix/acme-fix");
    expect(
      applyBranchTemplate(template, "acme-fix", "ABC-123", {
        kind: "bugfix",
        kinds,
      }),
    ).toBe("bugfix/ABC-123-acme-fix");
  });

  test("acme/{kind}/{workset} keeps the fixed prefix", () => {
    expect(
      applyBranchTemplate("acme/{kind}/{workset}", "acme-fix", null, {
        kind: "bugfix",
        kinds: ["feature", "bugfix"],
      }),
    ).toBe("acme/bugfix/acme-fix");
  });
});

describe("parseBranchTemplate", () => {
  test("absent means the default", () => {
    expect(parseBranchTemplate(undefined)).toEqual({
      template: DEFAULT_BRANCH_TEMPLATE,
      kinds: [],
      diagnostic: null,
    });
  });

  test("a valid template is kept", () => {
    expect(parseBranchTemplate("feature/{ticket}-{workset}")).toEqual({
      template: "feature/{ticket}-{workset}",
      kinds: [],
      diagnostic: null,
    });
  });

  test("fixed text that reads as a Jira key is kept", () => {
    expect(parseBranchTemplate("team-1/{ticket}-{workset}")).toEqual({
      template: "team-1/{ticket}-{workset}",
      kinds: [],
      diagnostic: null,
    });
  });

  test("{kind} falls back to the default: it needs kinds, which only the workflow sets", () => {
    const setting = parseBranchTemplate("{kind}/{workset}");
    expect(setting.template).toBe(DEFAULT_BRANCH_TEMPLATE);
    expect(setting.diagnostic).toContain("needs a kinds list");
  });

  test.each([
    ["feature/{ticket}", "{workset} must appear exactly once"],
    ["feature/{workset}-{workset}", "{workset} must appear exactly once"],
    ["{workset}", "a fixed prefix ending in /"],
    ["feature-{workset}", "a fixed prefix ending in /"],
    ["feature/{user}-{workset}", "unknown placeholder {user}"],
    ["feature/{ticket}-{ticket}-{workset}", "{ticket} may appear at most once"],
    ["feature/{workset}}", "a brace is not part of a placeholder"],
    ["feature/a..b/{workset}", "valid Git branch name"],
    ["feature/{workset}.lock", "valid Git branch name"],
    ["feature/x y/{workset}", "valid Git branch name"],
    [42, "not a string"],
  ])("%p falls back to the default", (value, rule) => {
    const setting = parseBranchTemplate(value);
    expect(setting.template).toBe(DEFAULT_BRANCH_TEMPLATE);
    expect(setting.diagnostic).toContain(rule);
  });
});

describe("branchTemplatePrefixes", () => {
  test("is the text before the first placeholder", () => {
    expect(branchTemplatePrefixes(DEFAULT_BRANCH_TEMPLATE, [])).toEqual(["workset/"]);
    expect(branchTemplatePrefixes("team/feature/{workset}", [])).toEqual(["team/feature/"]);
  });

  test("has one prefix per kind", () => {
    expect(branchTemplatePrefixes("{kind}/{ticket}-{workset}", ["feature", "bugfix"])).toEqual([
      "feature/",
      "bugfix/",
    ]);
    expect(branchTemplatePrefixes("acme/{kind}/{workset}", ["feature", "bugfix"])).toEqual([
      "acme/feature/",
      "acme/bugfix/",
    ]);
  });
});

describe("matchBranchTemplate", () => {
  test("the default template, with and without a ticket", () => {
    expect(
      matchBranchTemplate(DEFAULT_BRANCH_TEMPLATE, "workset/acme-fix", "acme-fix", []),
    ).toEqual({
      ticket: null,
      kind: null,
    });
    expect(
      matchBranchTemplate(DEFAULT_BRANCH_TEMPLATE, "workset/ABC-123-acme-fix", "acme-fix", []),
    ).toEqual({ ticket: "ABC-123", kind: null });
    expect(
      matchBranchTemplate(DEFAULT_BRANCH_TEMPLATE, "workset/ACME_X-123-acme-fix", "acme-fix", []),
    ).toEqual({ ticket: "ACME_X-123", kind: null });
  });

  test("a lowercase ticket still matches", () => {
    expect(
      matchBranchTemplate(DEFAULT_BRANCH_TEMPLATE, "workset/abc-123-acme-fix", "acme-fix", []),
    ).toEqual({ ticket: "abc-123", kind: null });
  });

  test("after {workset}, an all-lowercase key is another Workset's id, not a ticket", () => {
    const template = "feature/{workset}-{ticket}";
    expect(matchBranchTemplate(template, "feature/fix-login-2", "fix", [])).toBe(null);
    expect(matchBranchTemplate(template, "feature/fix-ABC-2", "fix", [])).toEqual({
      ticket: "ABC-2",
      kind: null,
    });
  });

  test("a team template with the ticket in its own segment", () => {
    const template = "feature/{ticket}/{workset}";
    expect(matchBranchTemplate(template, "feature/ABC-123/acme-fix", "acme-fix", [])).toEqual({
      ticket: "ABC-123",
      kind: null,
    });
    expect(matchBranchTemplate(template, "feature/acme-fix", "acme-fix", [])).toEqual({
      ticket: null,
      kind: null,
    });
  });

  test("other branches do not match", () => {
    expect(matchBranchTemplate(DEFAULT_BRANCH_TEMPLATE, "workset/acme-fix-2", "acme-fix", [])).toBe(
      null,
    );
    expect(
      matchBranchTemplate(DEFAULT_BRANCH_TEMPLATE, "workset/abc123-acme-fix", "acme-fix", []),
    ).toBe(null);
    expect(matchBranchTemplate("feature/{workset}", "feature/ABC-1-acme-fix", "acme-fix", [])).toBe(
      null,
    );
    expect(
      matchBranchTemplate("feature/{ticket}-{workset}", "workset/acme-fix", "acme-fix", []),
    ).toBe(null);
  });

  test("a {kind} template matches under the given kinds only", () => {
    const template = "{kind}/{ticket}-{workset}";
    const kinds = ["feature", "bugfix", "app"];
    expect(matchBranchTemplate(template, "bugfix/ABC-123-acme-fix", "acme-fix", kinds)).toEqual({
      ticket: "ABC-123",
      kind: "bugfix",
    });
    expect(matchBranchTemplate(template, "feature/acme-fix", "acme-fix", kinds)).toEqual({
      ticket: null,
      kind: "feature",
    });
    expect(matchBranchTemplate(template, "hotfix/ABC-123-acme-fix", "acme-fix", kinds)).toBe(null);
    expect(matchBranchTemplate(template, "bugfix/acme-fix", "acme-fix", ["feature"])).toBe(null);
  });

  test("regex characters in the template are literal", () => {
    expect(matchBranchTemplate("a.b/{ticket}-{workset}", "axb/ABC-1-acme", "acme", [])).toBe(null);
  });
});

describe("branchSettingProblem", () => {
  test.each([
    ["{kind}/{ticket}-{workset}", ["feature", "bugfix"]],
    ["acme/{kind}/{workset}", ["feature", "bugfix"]],
    ["{kind}/{workset}", ["hot-fix", "v2", "2-1"]],
    ["feature/{ticket}-{workset}", undefined],
    ["team1/{ticket}-{workset}", undefined],
  ])("%p with kinds %p is valid", (template, kinds) => {
    expect(branchSettingProblem(template, kinds)).toBe(null);
  });

  test.each([
    ["{kind}-{workset}", ["feature", "bugfix"], "template", "{kind} must sit in the prefix"],
    ["x/{ticket}-{kind}-{workset}", ["feature"], "template", "{kind} must sit in the prefix"],
    ["x/{workset}-{kind}", ["feature"], "template", "{kind} must sit in the prefix"],
    ["x/{kind}-{workset}", ["feature"], "template", "{kind} must sit in the prefix"],
    ["{kind}/{kind}/{workset}", ["feature"], "template", "{kind} may appear at most once"],
    ["{workset}", undefined, "template", "a fixed prefix ending in /"],
    [42, undefined, "template", "not a string"],
    ["{kind}/{workset}", undefined, "kinds", "needs a kinds list"],
    ["{kind}/{workset}", ["Feature/x"], "kinds", "not a lower-case name"],
    ["{kind}/{workset}", ["feature", "hotfix-2"], "kinds", 'holds "hotfix-2", which reads as'],
    ["{kind}/{workset}", ["my-sprint-12-fix"], "kinds", 'holds "sprint-12", which reads as'],
    ["{kind}/{workset}", [], "kinds", "not a non-empty list"],
    ["{kind}/{workset}", "feature", "kinds", "not a non-empty list"],
    ["{kind}/{workset}", ["feature", "feature"], "kinds", "repeats a name"],
    ["feature/{workset}", ["feature"], "kinds", "needs {kind} in the template"],
    ["team-1/{ticket}-{workset}", undefined, "template", 'puts "team-1", which reads as'],
    ["{kind}-2/{workset}", ["feature"], "template", 'puts "feature-2", which reads as'],
    ["feature/{workset}-2", undefined, "template", 'puts "fix-2", which reads as'],
  ])("%p with kinds %p breaks %s", (template, kinds, key, rule) => {
    const problem = branchSettingProblem(template, kinds);
    expect(problem?.key).toBe(key as "template" | "kinds");
    expect(problem?.rule).toContain(rule);
  });
});

describe("worksetIdInBranch", () => {
  test.each([
    ["{kind}/{ticket}-{workset}", "bugfix/ABC-1-acme-login", "acme-login"],
    ["{kind}/{ticket}-{workset}", "feature/acme-login", "acme-login"],
    ["{kind}/{ticket}-{workset}", "other/acme-login", null],
    ["{kind}/{ticket}-{workset}", "feature/oauth-2-login", "oauth-2-login"],
    ["team/{workset}-{ticket}", "team/acme-login-ABC_X-12", "acme-login"],
    ["team/{workset}-{ticket}", "team/acme-login", "acme-login"],
    ["a.b/{workset}", "axb/acme-login", null],
    ["feature/{workset}", "feature/ABC-1-login", null],
    ["feature/{workset}", "feature/acme/login", null],
  ])("%p reads %p as %p", (template, branch, id) => {
    expect(worksetIdInBranch(template, branch, ["feature", "bugfix"])).toBe(id);
  });
});
