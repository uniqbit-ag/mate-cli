import { expect, test } from "bun:test";

import { LAUNCH_TARGETS } from "./launch-selector";

test("pi is a launch target after claude and opencode", () => {
  expect([...LAUNCH_TARGETS]).toEqual(["claude", "opencode", "pi"]);
});
