#!/usr/bin/env bun
import { runMcpCommand } from "./index";

await runMcpCommand(process.argv.slice(2));
