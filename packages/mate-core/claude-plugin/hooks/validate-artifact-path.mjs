#!/usr/bin/env node
import "./ts-loader.mjs";

const { run } = await import("../../src/hooks/validate-artifact-path.ts");
process.exitCode = await run();
