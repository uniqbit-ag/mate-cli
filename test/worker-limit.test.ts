import { describe, expect, test } from "bun:test";

import { maxWorkers, workerOverride } from "./worker-limit";

describe("maxWorkers", () => {
  test("keeps the default when TEST_WORKERS is unset", () => {
    expect(maxWorkers({})).toBe(8);
  });
  test("uses TEST_WORKERS when it is a positive integer", () => {
    expect(maxWorkers({ TEST_WORKERS: "2" })).toBe(2);
  });
  test("ignores empty, zero, negative and non-numeric values", () => {
    for (const value of ["", "0", "-1", "abc", "2.5"]) {
      expect(maxWorkers({ TEST_WORKERS: value })).toBe(8);
    }
  });
});

describe("workerOverride", () => {
  test("is undefined unless TEST_WORKERS is a positive integer", () => {
    expect(workerOverride({})).toBeUndefined();
    expect(workerOverride({ TEST_WORKERS: "abc" })).toBeUndefined();
    expect(workerOverride({ TEST_WORKERS: "8" })).toBe(8);
  });
});
