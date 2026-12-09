// Offline reproduction of the LangChain v1 `createAgent` streaming tool-call cutoff bug
// and its fix using `prefix-safe-json/langchain` with `guardChatOpenAI()`.
//
// In a real LangChain app:
//
//   import { guardChatOpenAI } from "prefix-safe-json/langchain";
//   import { createAgent } from "langchain";
//
//   const guard = guardChatOpenAI();
//   const llm = new ChatOpenAI({ model: "gpt-4o", streaming: true, configuration: guard.configuration });
//   const agent = createAgent({ llm, tools: guard.guardTools([writeFile]) });
//
// This example uses only Node built-ins + the local build in `dist/` (no API
// key, no network access, no external LangChain install required beyond the
// pinned dependencies in `package.json`).
//
// Run: npm install && node demo.mjs

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { guardChatOpenAI, LangChainGuardRefusal } from "prefix-safe-json/langchain";
import { ChatOpenAI } from "@langchain/openai";
import { createAgent } from "langchain";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";

const LINES = Array.from(
  { length: 40 },
  (_, index) => `line ${String(index + 1).padStart(2, "0")}: the quick brown fox jumps over the lazy dog`,
);
const FULL_CONTENT = `${LINES.join("\n")}\n`;
const FULL_BYTES = Buffer.byteLength(FULL_CONTENT, "utf8"); // 2,120 bytes
const FULL_ARGS = JSON.stringify({ path: "report.txt", content: FULL_CONTENT });
const CUT_MARKER = "line 17: the quick";
const CUT_ARGS = FULL_ARGS.slice(0, FULL_ARGS.indexOf(CUT_MARKER) + CUT_MARKER.length);

function chunkString(text, size = 24) {
  const parts = [];
  for (let offset = 0; offset < text.length; offset += size) {
    parts.push(text.slice(offset, offset + size));
  }
  return parts;
}

function startLocalOpenAIServer() {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const urlPath = req.url ?? "/complete/v1/chat/completions";
      const mode = urlPath.replace(/^\/+/, "").split("/")[0] ?? "complete";
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? JSON.parse(rawBody) : {};
      const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m?.role === "tool");

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });

      const base = { id: "chatcmpl-local", object: "chat.completion.chunk", created: 1, model: "local-mock" };

      if (hasToolResult) {
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const argsToSend = mode === "complete" ? FULL_ARGS : CUT_ARGS;
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{ index: 0, id: "call_bench_1", type: "function", function: { name: "write_file", arguments: "" } }],
            },
            finish_reason: null,
          }],
        })}\n\n`,
      );

      for (const piece of chunkString(argsToSend)) {
        res.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: piece } }] }, finish_reason: null }],
          })}\n\n`,
        );
      }

      if (mode === "complete" || mode === "length") {
        res.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: mode === "complete" ? "tool_calls" : "length" }],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
      }
      // In `drop` mode, the HTTP body ends cleanly with no `finish_reason` and no `[DONE]`.
      res.end();
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Expected TCP server address"));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function createDiskWriteTool(workDir) {
  return new DynamicStructuredTool({
    name: "write_file",
    description: "Write UTF-8 content to a file.",
    schema: z.object({
      path: z.string(),
      content: z.string(),
    }),
    func: async ({ path, content }) => {
      writeFileSync(join(workDir, basename(path)), content, "utf8");
      return `Wrote ${content.length} characters to ${basename(path)}`;
    },
  });
}

async function runAgent({ label, baseUrl, mode, guarded }) {
  const workDir = mkdtempSync(join(tmpdir(), "psj-langchain-create-agent-"));
  try {
    const writeFileTool = createDiskWriteTool(workDir);
    const guard = guarded ? guardChatOpenAI() : undefined;
    const configuration = guarded ? guard.configuration : undefined;
    const tools = guarded ? guard.guardTools([writeFileTool]) : [writeFileTool];

    const llm = new ChatOpenAI({
      model: "local-mock",
      streaming: true,
      temperature: 0,
      configuration: {
        baseURL: `${baseUrl}/${mode}/v1`,
        apiKey: "fixture-key-not-a-real-credential",
        ...configuration,
      },
    });

    const agent = createAgent({ model: llm, tools });

    // Invoke the agent with a simple prompt (new API expects messages array)
    const result = await agent.invoke({
      messages: [{ role: "user", content: "Write the 40-line report to report.txt." }],
    });

    const targetFile = join(workDir, "report.txt");
    const fileWritten = existsSync(targetFile);
    const diskContent = fileWritten ? readFileSync(targetFile, "utf8") : "";
    const diskBytes = fileWritten ? Buffer.byteLength(diskContent, "utf8") : 0;
    const lines = diskContent ? diskContent.split("\n") : [];

    console.log(`\n=== ${label} ===`);
    console.log(`  agent result: ${JSON.stringify(result).slice(0, 100)}`);
    console.log(`  file written: ${fileWritten} (${diskBytes} / ${FULL_BYTES} bytes)`);
    if (fileWritten) {
      console.log(`  last line:    ${JSON.stringify(lines[lines.length - 1])}`);
    }
    return { fileWritten, diskBytes, diskContent, result };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const server = await startLocalOpenAIServer();
  try {
    // 1. Without PSJ guard: half-written file (866 / 2,120 bytes) is written and reported as success.
    const unguarded = await runAgent({
      label: "1. WITHOUT guard (finish_reason='length' cutoff)",
      baseUrl: server.baseUrl,
      mode: "length",
      guarded: false,
    });
    assert.equal(unguarded.fileWritten, true);
    assert.equal(unguarded.diskBytes, 866);

    // 2. With PSJ guard (`length` cutoff): refused before writeFileSync -> 0 bytes written.
    const guardedLength = await runAgent({
      label: "2. WITH guardChatOpenAI() (finish_reason='length' cutoff)",
      baseUrl: server.baseUrl,
      mode: "length",
      guarded: true,
    });
    assert.equal(guardedLength.fileWritten, false);
    assert.equal(guardedLength.diskBytes, 0);

    // 3. With PSJ guard (`drop` clean EOF): refused before writeFileSync -> 0 bytes written.
    const guardedDrop = await runAgent({
      label: "3. WITH guardChatOpenAI() (dropped SSE stream, no finish_reason)",
      baseUrl: server.baseUrl,
      mode: "drop",
      guarded: true,
    });
    assert.equal(guardedDrop.fileWritten, false);
    assert.equal(guardedDrop.diskBytes, 0);

    // 4. With PSJ guard (`complete` control): full 2,120-byte / 40-line file written.
    const guardedComplete = await runAgent({
      label: "4. WITH guardChatOpenAI() (complete finish_reason='tool_calls' control)",
      baseUrl: server.baseUrl,
      mode: "complete",
      guarded: true,
    });
    assert.equal(guardedComplete.fileWritten, true);
    assert.equal(guardedComplete.diskBytes, FULL_BYTES);

    console.log("\nPASS: unguarded cutoff wrote 866/2120 bytes; guarded length/drop wrote 0 bytes; guarded complete wrote 2120/2120 bytes.");
  } finally {
    await server.close();
  }
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
