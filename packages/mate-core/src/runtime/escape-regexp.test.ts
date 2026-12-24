import { expect, test } from "bun:test";

import { escapeRegExp } from "./escape-regexp";

test("gives a source that matches every special character literally", () => {
  const text = "acme.*+?^${}()|[]\\/-1";
  expect(new RegExp(`^${escapeRegExp(text)}$`).exec(text)?.[0]).toBe(text);
  expect(new RegExp(`^${escapeRegExp("a.c")}$`).test("abc")).toBe(false);
});
