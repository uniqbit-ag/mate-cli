import { describe, expect, it } from "bun:test";

import { Route } from "../routes/__root";
import { studioPaletteCss } from "../styles/palette";
import { STUDIO_PREPAINT_SCRIPT } from "./prepaint";

describe("the document head", () => {
  it("inlines authored constants only, never a payload value", async () => {
    const head = await Route.options.head!({} as never);
    expect(head.styles).toEqual([{ children: studioPaletteCss() }]);
    expect(head.scripts).toEqual([{ children: STUDIO_PREPAINT_SCRIPT }]);
  });
});
