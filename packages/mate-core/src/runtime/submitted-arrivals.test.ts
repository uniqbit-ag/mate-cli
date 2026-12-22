import { describe, expect, test } from "bun:test";

import { contentDigest } from "./submitted-arrivals";

describe("contentDigest", () => {
  test("counts a text file the same with CRLF and LF line endings", () => {
    const lf = contentDigest([["tasks.md", Buffer.from("- [ ] 1.1 Größe\n")]]);
    expect(contentDigest([["tasks.md", Buffer.from("- [ ] 1.1 Größe\r\n")]])).toBe(lf);
    expect(contentDigest([["tasks.md", "- [ ] 1.1 Größe\r\n"]])).toBe(lf);
  });

  test("tells binary files apart by every byte, as Git does", () => {
    const binary = (text: string) => contentDigest([["acme.png", Buffer.from(text)]]);
    expect(binary("\0a\r\n")).not.toBe(binary("\0a\n"));
  });
});
