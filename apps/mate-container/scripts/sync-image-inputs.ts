#!/usr/bin/env bun
/**
 *   bun scripts/sync-image-inputs.ts <version> [workspace-root]
 */
import { sync } from "./image-pins";

if (import.meta.main) {
  process.exit(await sync(process.argv.slice(2)));
}
