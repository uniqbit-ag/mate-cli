#!/usr/bin/env node
import "./ts-loader.mjs";

const { run } = await import("../../src/hooks/session-banner.ts");
process.exitCode = await run();
