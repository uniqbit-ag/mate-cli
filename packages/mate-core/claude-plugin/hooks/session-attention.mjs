#!/usr/bin/env node
import "./ts-loader.mjs";

const { runAttention } = await import("../../src/hooks/session-end.ts");
process.exitCode = await runAttention();
