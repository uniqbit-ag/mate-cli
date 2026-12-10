import { expect, test } from "bun:test";

import { LAUNCH_TARGETS } from "./launch-selector";

test("pi and agy are launch targets after claude and opencode", () => {
  expect([...LAUNCH_TARGETS]).toEqual(["claude", "opencode", "pi", "agy"]);
});
