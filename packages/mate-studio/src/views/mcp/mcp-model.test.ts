import { expect, test } from "bun:test";
import type { McpManagerState } from "@uniqbit/mate-core/studio";

import { headerRow, referenceText, serverForm, serverOf, withoutEntry } from "./mcp-model";

const state: McpManagerState = {
  catalog: {
    servers: { "acme-api": { command: "acme-api-mcp" }, "acme-db": { command: "acme-db-mcp" } },
    groups: { "acme-data": ["acme-api", "acme-db"] },
    enabled: { groups: ["acme-data"] },
  },
  audiences: { analyst: { disable: { servers: ["acme-db"] } }, support: {} },
};

test("deleting a server names where it is used and removes it there", () => {
  expect(referenceText(state, "servers", "acme-db")).toBe("group acme-data and audience analyst");
  const next = withoutEntry(state, "servers", "acme-db");
  expect(JSON.stringify(next)).not.toContain("acme-db");
  expect(next.catalog?.groups).toEqual({ "acme-data": ["acme-api"] });
});

test("header rows get their own ids, and a loaded server saves byte for byte", () => {
  const server = {
    url: "https://acme.test/mcp",
    headers: { Authorization: "Bearer ${ACME_KEY}", "X-Acme": "${ACME_KEY}" },
  };
  const form = serverForm("acme-docs", server);
  const rows = [...form.headers, headerRow(), headerRow()];
  expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
  expect(JSON.stringify(serverOf({ ...form, headers: rows }))).toBe(JSON.stringify(server));
});
