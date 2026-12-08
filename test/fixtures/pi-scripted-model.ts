/**
 * Test-only pi extension: registers the model `scripted/script`, whose replies come from a script
 * instead of a service, so a real pi can run a whole agent turn offline. Never shipped.
 *
 * `MATE_SCRIPTED_MODEL` names a JSON file holding a list of replies. Each model call takes the
 * next one: `{ "tool": "bash", "input": { "command": "echo hello" } }` calls that tool, and
 * `{ "text": "done" }` answers in text. Past the end of the list the model answers "script ended".
 */
import fs from "node:fs";

import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

type Reply = { tool: string; input?: Record<string, unknown> } | { text: string };

function loadScript(): Reply[] {
  const file = process.env.MATE_SCRIPTED_MODEL;
  if (!file) return [];
  return JSON.parse(fs.readFileSync(file, "utf8")) as Reply[];
}

let calls = 0;

function scriptedStream(model: any, _context: unknown, options?: { signal?: AbortSignal }) {
  const stream = createAssistantMessageEventStream();
  const reply: Reply = loadScript()[calls] ?? { text: "script ended" };
  calls += 1;

  const output: any = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };

  queueMicrotask(() => {
    if (options?.signal?.aborted) {
      output.stopReason = "aborted";
      output.errorMessage = "Request was aborted";
      stream.push({ type: "error", reason: "aborted", error: output });
      stream.end();
      return;
    }
    stream.push({ type: "start", partial: output });
    if ("tool" in reply) {
      const toolCall = {
        type: "toolCall",
        id: `scripted-call-${calls}`,
        name: reply.tool,
        arguments: reply.input ?? {},
      };
      output.content.push(toolCall);
      stream.push({ type: "toolcall_start", contentIndex: 0, partial: output });
      stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: output });
      output.stopReason = "toolUse";
    } else {
      output.content.push({ type: "text", text: reply.text });
      stream.push({ type: "text_start", contentIndex: 0, partial: output });
      stream.push({ type: "text_delta", contentIndex: 0, delta: reply.text, partial: output });
      stream.push({ type: "text_end", contentIndex: 0, content: reply.text, partial: output });
      output.stopReason = "stop";
    }
    stream.push({ type: "done", reason: output.stopReason, message: output });
    stream.end();
  });

  return stream;
}

export default function (pi: any): void {
  pi.registerProvider("scripted", {
    name: "Scripted",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "scripted",
    api: "scripted-api",
    streamSimple: scriptedStream,
    models: [
      {
        id: "script",
        name: "Scripted",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100000,
        maxTokens: 4096,
      },
    ],
  });
}
