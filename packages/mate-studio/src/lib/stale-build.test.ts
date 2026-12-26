import { describe, expect, it } from "bun:test";

import { isFailedCodeLoad } from "./stale-build";

describe("isFailedCodeLoad", () => {
  it.each([
    "Failed to fetch dynamically imported module: http://localhost/assets/acme-Ab12.js",
    "error loading dynamically imported module: http://localhost/assets/acme-Ab12.js",
    "Importing a module script failed.",
    "Unable to preload CSS for /assets/acme-Ab12.css",
  ])("recognises %s", (message) => {
    expect(isFailedCodeLoad(new TypeError(message))).toBe(true);
  });

  it("leaves any other error to the usual display", () => {
    expect(isFailedCodeLoad(new Error("acme is not defined"))).toBe(false);
  });
});
