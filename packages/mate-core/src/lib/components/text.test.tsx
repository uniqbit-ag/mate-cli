/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { afterEach, describe, expect, test } from "bun:test";

import { Text } from "./text";

const original = process.env.NO_COLOR;
afterEach(() => {
  if (original === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = original;
});

const styled = () =>
  Text({ color: "red", bold: true, dimColor: true, wrap: "truncate-end", children: "Acme" }).props;

describe("Text", () => {
  test("keeps its style without NO_COLOR, and with an empty one", () => {
    delete process.env.NO_COLOR;
    expect(styled()).toMatchObject({ color: "red", bold: true, dimColor: true });
    process.env.NO_COLOR = "";
    expect(styled()).toMatchObject({ color: "red", bold: true, dimColor: true });
  });

  test("drops only its style with NO_COLOR", () => {
    process.env.NO_COLOR = "1";
    expect(styled()).toEqual({ wrap: "truncate-end", children: "Acme" });
  });
});
