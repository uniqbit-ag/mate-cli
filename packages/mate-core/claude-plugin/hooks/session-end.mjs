#!/usr/bin/env node
import "./ts-loader.mjs";

const { run } = await import("../../src/hooks/session-end.ts");
process.exitCode = await run();
