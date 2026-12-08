import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { transcriptModels } from "./step-models";

const at = (time: string) => `2026-01-02T${time}.000Z`;
const prompt = (time: string) => ({
  type: "user",
  isSidechain: false,
  timestamp: at(time),
  message: { role: "user", content: "acme" },
});
const assistant = (time: string, model: string, isSidechain = false) => ({
  type: "assistant",
  isSidechain,
  timestamp: at(time),
  message: { role: "assistant", model, content: [] },
});

/** The fields of a Claude Code transcript the reader depends on, as checked on 2026-12-08. */
const TRANSCRIPT = [
  prompt("10:00:00"),
  assistant("10:00:01", "acme-model-b"),
  prompt("10:01:00"),
  assistant("10:01:01", "acme-model-a"),
  assistant("10:01:02", "acme-model-c", true),
  // An entry the runtime made itself, such as an API error.
  assistant("10:01:03", "<synthetic>"),
  prompt("10:02:00"),
  assistant("10:02:01", "acme-model-b"),
  {
    type: "user",
    isSidechain: false,
    timestamp: at("10:02:02"),
    message: { role: "user", content: [{ type: "tool_result", content: "acme" }] },
  },
  { ...prompt("10:02:03"), isMeta: true },
  assistant("10:02:04", "acme-model-a"),
];

let root: string;
let file: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "acme-step-models-"));
  file = path.join(root, "transcript.jsonl");
  await fs.writeFile(file, TRANSCRIPT.map((entry) => JSON.stringify(entry)).join("\n"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

test("from a start: each model once in first-seen order, without earlier entries, subagents and runtime entries", async () => {
  expect(await transcriptModels(file, at("10:01:00"))).toEqual(["acme-model-a", "acme-model-b"]);
});

test("without a start: the turn after the last prompt, past its tool results and added text", async () => {
  expect(await transcriptModels(file)).toEqual(["acme-model-b", "acme-model-a"]);
});

test("a file that cannot be read gives no model", async () => {
  expect(await transcriptModels(path.join(root, "missing.jsonl"), at("10:01:00"))).toEqual([]);
});
