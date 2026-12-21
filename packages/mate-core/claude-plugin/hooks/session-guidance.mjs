#!/usr/bin/env node
import "./ts-loader.mjs";

const { run } = await import("../../src/hooks/session-guidance.ts");
process.exitCode = await run();
