import { expect, test } from "bun:test";

import { takeCompanionFlag } from "./companion-selection";

test("takes --companion before --, and leaves every word after it untouched", () => {
  expect(takeCompanionFlag(["--companion", "/acme", "next", "--", "--companion", "x"])).toEqual({
    args: ["next", "--", "--companion", "x"],
    companion: "/acme",
  });
  expect(takeCompanionFlag(["next", "--", "-draft"])).toEqual({ args: ["next", "--", "-draft"] });
});
