import { expect, test } from "bun:test";

import { createRedactor, REDACTED, redactDeep } from "./redact";

const TOKEN = "acme-fake-token-0002";

test("without secrets the text is unchanged", () => {
  expect(createRedactor([])("acme")).toBe("acme");
  expect(createRedactor(["", ""])("acme")).toBe("acme");
});

test("a longer secret is replaced whole before a shorter one inside it", () => {
  expect(createRedactor(["acme", "acme-long"])("x acme-long y")).toBe(`x ${REDACTED} y`);
});

test("every string inside a message is redacted", () => {
  const redact = createRedactor([TOKEN]);
  expect(
    redactDeep(
      { id: 1, result: { content: [{ type: "text", text: `token ${TOKEN}` }], isError: true } },
      redact,
    ),
  ).toEqual({
    id: 1,
    result: { content: [{ type: "text", text: `token ${REDACTED}` }], isError: true },
  });
});
