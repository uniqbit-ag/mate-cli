import { describe, expect, it } from "bun:test";

import {
  canonicalHref,
  parseStudioSearch,
  stringifyStudioSearch,
  validateSpecsSearch,
  validateStudioSearch,
} from "./search";

describe("validateStudioSearch", () => {
  it("reads the canonical mode", () => {
    expect(validateStudioSearch({ studioMode: "analysis" })).toEqual({ studioMode: "analysis" });
    expect(validateStudioSearch({ studioMode: "engineering" })).toEqual({
      studioMode: "engineering",
    });
  });

  it("reads a legacy role only without a canonical mode", () => {
    expect(validateStudioSearch({ role: "business-analyst" })).toEqual({ studioMode: "analysis" });
    expect(validateStudioSearch({ role: "product-engineer" })).toEqual({
      studioMode: "engineering",
    });
    expect(validateStudioSearch({ studioMode: "analysis", role: "product-engineer" })).toEqual({
      studioMode: "analysis",
    });
  });

  it("never revives a legacy role behind an unknown canonical mode", () => {
    for (const studioMode of ["bogus", "", 3, "read"]) {
      expect(validateStudioSearch({ studioMode, role: "business-analyst" })).toEqual({});
    }
    expect(validateStudioSearch({ role: "bogus" })).toEqual({});
    expect(validateStudioSearch({ role: "constructor" })).toEqual({});
  });

  it("keeps a valid companion and drops a malformed one", () => {
    expect(validateStudioSearch({ companion: "0123456789" })).toEqual({ companion: "0123456789" });
    expect(validateStudioSearch({ companion: "../acme" })).toEqual({});
  });

  it("keeps the friction filters and order it knows", () => {
    expect(
      validateStudioSearch({
        frictionState: "handled",
        frictionType: "skill",
        frictionKind: "bug",
        frictionSort: "recent",
      }),
    ).toEqual({
      frictionState: "handled",
      frictionType: "skill",
      frictionKind: "bug",
      frictionSort: "recent",
    });
  });

  it("drops each friction value naming no option, so its control shows the default", () => {
    for (const [key, value] of [
      ["frictionState", "closed"],
      ["frictionType", "acme"],
      ["frictionKind", "blocker"],
      ["frictionSort", "oldest"],
      ["frictionState", 1],
    ] as const) {
      expect(validateStudioSearch({ [key]: value })).toEqual({});
    }
  });
});

describe("canonicalHref", () => {
  it("leaves an address naming the effective mode alone", () => {
    expect(
      canonicalHref("/", "?companion=0123456789&studioMode=analysis", "dashboard", "analysis"),
    ).toBeNull();
    expect(
      canonicalHref(
        "/vault",
        "?studioMode=engineering&path=a.md&mode=edit",
        "vault",
        "engineering",
      ),
    ).toBeNull();
  });

  it("names the effective mode where the address names none", () => {
    expect(canonicalHref("/specs", "?companion=0123456789", "specs", "engineering")).toBe(
      "/specs?companion=0123456789&studioMode=engineering",
    );
    expect(canonicalHref("/", "", "dashboard", "analysis")).toBe("/?studioMode=analysis");
  });

  it("replaces a legacy role and keeps Vault's read/edit mode and target", () => {
    expect(
      canonicalHref("/vault", "?role=business-analyst&path=a.md&mode=edit", "vault", "analysis"),
    ).toBe("/vault?path=a.md&mode=edit&studioMode=analysis");
  });

  it("replaces a mode the profile disables with the effective one", () => {
    expect(canonicalHref("/specs", "?studioMode=engineering", "specs", "analysis")).toBe(
      "/specs?studioMode=analysis",
    );
  });

  it("sends a view the effective mode is not offered to its Overview", () => {
    for (const [path, view] of [
      ["/workflow", "workflow"],
      ["/skills", "skills"],
      ["/work", "work"],
    ] as const) {
      expect(
        canonicalHref(
          path,
          "?companion=0123456789&studioMode=engineering&outcome=x",
          view,
          "analysis",
        ),
      ).toBe("/?companion=0123456789&studioMode=analysis");
      expect(canonicalHref(path, "?studioMode=analysis", view, "analysis")).toBe(
        "/?studioMode=analysis",
      );
    }
  });

  it("keeps Chat in Analysis with chat enabled, and sends it to the Overview otherwise", () => {
    const query = "?companion=0123456789&studioMode=analysis";
    expect(canonicalHref("/chat", query, "chat", "analysis", { chat: true })).toBeNull();
    expect(canonicalHref("/chat", query, "chat", "analysis")).toBe(`/${query}`);
    expect(
      canonicalHref(
        "/chat",
        "?companion=0123456789&studioMode=engineering",
        "chat",
        "engineering",
        {
          chat: true,
        },
      ),
    ).toBe("/?companion=0123456789&studioMode=engineering");
  });
});

describe("validateSpecsSearch", () => {
  it("keeps search and filters as text", () => {
    expect(validateSpecsSearch({ q: "login", repo: "acme/shop", area: "packages/web" })).toEqual({
      q: "login",
      repo: "acme/shop",
      area: "packages/web",
    });
  });

  it("drops blank and structured values", () => {
    expect(validateSpecsSearch({ q: "  ", repo: { a: 1 }, area: ["web"] })).toEqual({});
  });
});

describe("parseStudioSearch", () => {
  it("reads an address that quotes a value, as Studio wrote them before", () => {
    expect(parseStudioSearch("?companion=%22647426e241%22&dir=%222026%22")).toEqual({
      companion: "647426e241",
      dir: "2026",
    });
  });

  it("reads back what stringifyStudioSearch writes, unquoted", () => {
    const text = stringifyStudioSearch({ companion: "647426e241", frictionDays: 30, q: undefined });
    expect(text).toBe("?companion=647426e241&frictionDays=30");
    expect(parseStudioSearch(text)).toEqual({ companion: "647426e241", frictionDays: "30" });
  });

  it("keeps the quotes of a value that starts with one", () => {
    const search = { q: '"exact phrase"', dir: '"\\u0041"' };
    expect(parseStudioSearch(stringifyStudioSearch(search))).toEqual(search);
  });

  it("writes an object or array as JSON, not as [object Object]", () => {
    const text = stringifyStudioSearch({ filter: { repo: "acme" }, ids: ["a", "b"] });
    expect(parseStudioSearch(text)).toEqual({ filter: '{"repo":"acme"}', ids: '["a","b"]' });
  });
});
