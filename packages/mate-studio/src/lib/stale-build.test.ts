import { describe, expect, it } from "bun:test";

import { isFailedCodeLoad, isRestartAnswer } from "./stale-build";

describe("isRestartAnswer", () => {
  it("recognises the server's 503 thrown as a response, and only that", () => {
    expect(isRestartAnswer(new Response("{}", { status: 503 }))).toBe(true);
    expect(isRestartAnswer(new Response("{}", { status: 500 }))).toBe(false);
  });
});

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
