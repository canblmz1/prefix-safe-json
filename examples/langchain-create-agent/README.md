# LangChain v1 `createAgent` + `guardChatOpenAI()` demo

This example demonstrates the streaming tool-call cutoff bug in LangChain v1's
`createAgent` (from the `langchain` package) and its fix using
`prefix-safe-json/langchain`'s `guardChatOpenAI()`.

## The Bug

When a LangChain `createAgent` streams a tool call and the provider cuts the
stream (token limit, network drop, etc.), the agent receives a partial
`arguments` string. LangChain's parser repairs it into a valid object, the
tool executes with truncated data, and the agent believes the call succeeded.

## The Fix

`guardChatOpenAI()` wraps `ChatOpenAI` and every tool passed through
`guardTools()`. It validates the **raw provider evidence** (SSE frames) before
any tool executes. If the stream lacks a confirmed `finish_reason:
"tool_calls"` (or `"stop"`), the call is refused with a `LangChainGuardRefusal`
error and the tool never runs.

## Run

```bash
npm install
node demo.mjs
```

No API key, model server, or repository build is required. The demo starts a
local mock OpenAI-compatible server that streams a `write_file` tool call with
four modes:

| Mode | Stream shape | Expected |
|------|--------------|----------|
| `length` | `finish_reason: "length"` (token limit) | Guarded: 0 bytes; Unguarded: 866/2120 bytes |
| `drop` | Clean EOF, no `finish_reason`, no `[DONE]` | Guarded: 0 bytes |
| `complete` | `finish_reason: "tool_calls"` | Guarded: 2120/2120 bytes (full file) |

The demo runs `createAgent` twice per mode (unguarded vs. guarded) and asserts
the exact byte counts.
