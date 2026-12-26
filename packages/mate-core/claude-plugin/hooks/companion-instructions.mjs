#!/usr/bin/env node
import "./ts-loader.mjs";

const { run } = await import("../../src/hooks/companion-instructions.ts");
process.exitCode = await run();
