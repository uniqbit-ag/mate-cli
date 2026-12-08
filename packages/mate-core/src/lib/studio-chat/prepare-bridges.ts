import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { CHAT_HARNESSES, CHAT_MODELS, type ChatHarness } from "./agent";
import { loadAdapter, loadHarness } from "./harness-chat-agent";
import { createHostSandbox } from "./host-sandbox";

export async function prepareChatBridges(destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  const { createHarnessSandboxTemplate } = await import("@ai-sdk/harness/agent");
  const workDir = await mkdtemp(path.join(os.tmpdir(), "mate-chat-bridges-"));
  try {
    const sandbox = await createHostSandbox({ workDir, bootstrapCache: destination });
    try {
      for (const harness of CHAT_HARNESSES) {
        const adapter = (await loadAdapter(harness))({
          port: sandbox.port,
          model: CHAT_MODELS[harness][0]!.id,
        });
        const template = await createHarnessSandboxTemplate({ harnesses: [adapter as never] });
        await template?.prepare({ session: sandbox.restricted() });
        await PRUNE[harness]?.(path.join(destination, harness));
      }
    } finally {
      await sandbox.stop();
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export async function checkChatBridges(directory: string): Promise<void> {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "mate-chat-bridges-"));
  try {
    for (const harness of CHAT_HARNESSES) {
      const sandbox = await createHostSandbox({ workDir, prebuiltBridges: directory });
      try {
        const modules = await loadHarness(harness);
        const agent = modules.createAgent({ port: sandbox.port, instructions: "", skills: [] });
        const signal = new AbortController().signal;
        const session = await agent.createSession({ sandboxSession: sandbox, abortSignal: signal });
        await session.stop();
      } finally {
        await sandbox.stop();
      }
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

const PRUNE: Partial<Record<ChatHarness, (bridge: string) => Promise<void>>> = {
  "claude-code": async (bridge) => {
    const scope = path.join(bridge, "node_modules", "@anthropic-ai");
    const keep = `claude-agent-sdk-${process.platform}-${process.arch}`;
    const native = /^claude-(?:code|agent-sdk)-/;
    for (const name of await readdir(scope)) {
      if (native.test(name) && name !== keep) {
        await rm(path.join(scope, name), { recursive: true, force: true });
      }
    }
    // The bootstrap's version check runs `.bin/claude`; it now names the SDK's binary.
    const bin = path.join(bridge, "node_modules", ".bin", "claude");
    await rm(bin, { force: true });
    await symlink(path.join("..", "@anthropic-ai", keep, "claude"), bin);
  },
};

if (import.meta.main) {
  const [first, second] = process.argv.slice(2);
  const check = first === "--check";
  const directory = check ? second : first;
  if (!directory) {
    console.error("usage: bun prepare-bridges.ts [--check] <directory>");
    process.exit(2);
  }
  if (check) {
    await checkChatBridges(path.resolve(directory));
    console.log(`the chat bridges in ${directory} start without installing`);
  } else {
    await prepareChatBridges(path.resolve(directory));
    console.log(`prepared the chat bridges in ${directory}`);
  }
}
