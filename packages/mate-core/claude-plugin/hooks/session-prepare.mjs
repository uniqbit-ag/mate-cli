#!/usr/bin/env node
import "./ts-loader.mjs";

const { run } = await import("../../src/hooks/session-prepare.ts");
process.exitCode = await run();
