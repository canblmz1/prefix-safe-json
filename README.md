# prefix-safe-json

[![npm version](https://img.shields.io/npm/v/prefix-safe-json.svg)](https://www.npmjs.com/package/prefix-safe-json)
[![PyPI version](https://img.shields.io/pypi/v/prefix-safe-json-langchain.svg)](https://pypi.org/project/prefix-safe-json-langchain/)
[![CI](https://github.com/canblmz1/prefix-safe-json/actions/workflows/ci.yml/badge.svg)](https://github.com/canblmz1/prefix-safe-json/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/canblmz1/prefix-safe-json/badge)](https://scorecard.dev/viewer/?uri=github.com/canblmz1/prefix-safe-json)
[![License: MIT OR Apache-2.0](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue.svg)](#license)

**Don't run an LLM tool call whose arguments were cut off.**

When a model streams a tool call and the response hits its token limit or the
stream drops, the arguments arrive incomplete. A JSON repair step, or a parse
that happens to succeed, can still hand your code a value that looks usable.
With LangChain.js 1.6 (`createAgent`) and LangGraph.js against a server that
cut the stream, the agent wrote **866 of 2,120 bytes** of a file and replied
"Done."

`prefix-safe-json` checks the original argument stream, the provider's
completion signal and your schema before a tool runs. A call reaches your code
only when it is complete; anything it cannot confirm is refused.

![A write_file call cut off by max_tokens is refused; the complete call is allowed](examples/demo.gif)

## Try it without an API key

From a checkout of this repository, run with Node 22+ and npm:

```sh
node scripts/try-npm-demo.mjs typed
```

The demo installs the published npm package in a temporary directory. It uses
mock model responses and in-memory tool effects: a complete response runs the
tools; a token-limited response runs none, even when its JSON parses. No API
key, model server, or repository build is required.

[Share your result](https://github.com/canblmz1/prefix-safe-json/discussions/166)
with your SDK and version, how the stream ended, and whether the tool ran.
Want to help? [Pick a first contribution](#contributing).

[Pick another SDK demo](examples/README.md) · [Try it in your own app](docs/TRY_IN_YOUR_PROJECT.md)

If it catches a cut-off tool call in your agent, a ⭐ on
[GitHub](https://github.com/canblmz1/prefix-safe-json) helps others with the same
problem find it.

## Install

```sh
npm install prefix-safe-json            # Node 18+
pip install prefix-safe-json-langchain  # Python 3.10+, LangChain / LangGraph
```

## Quick start

### LangChain.js / LangGraph.js

Works with `ChatOpenAI` (Chat Completions and Responses, streaming or not) in
LangChain v1's `createAgent` and in LangGraph's `createReactAgent` / `ToolNode`:

```javascript
import { createAgent } from "langchain";
import { ChatOpenAI } from "@langchain/openai";
import { guardChatOpenAI } from "prefix-safe-json/langchain";

const guard = guardChatOpenAI();
const model = new ChatOpenAI({ model: "gpt-4o", streaming: true, configuration: guard.configuration });
const agent = createAgent({ model, tools: guard.guardTools([writeFile]) });
```

With `createReactAgent`, pass the same model as `llm` and the same `tools`.

Create one guard per agent run. Each tool's Zod, Standard Schema or JSON
Schema is checked automatically. Try the cutoff offline with
`pnpm run example:langchain-cutoff`.

### Python (LangChain v1 / LangGraph)

```python
from langchain.agents import create_agent
from psj_langchain import CutoffGuardMiddleware

agent = create_agent(model=llm, tools=[write_file], middleware=[CutoffGuardMiddleware()])
```

Cut-off calls are moved to `invalid_tool_calls` before any tool runs. For
`create_react_agent` hooks and the middleware extra, see the
[Python package](python/README.md).

### Vercel AI SDK (`streamText`)

The lock stops the SDK from running `write_file` itself; the guard checks each
streamed call against the same schema and hands out a one-shot decision. A
call the guard does not hand out never runs.

```javascript
import { writeFile } from "node:fs/promises";
import { streamText } from "ai";
import { z } from "zod";
import {
  createAiSdkExecutionGuard,
  createAiSdkExecutionLock,
} from "prefix-safe-json";
import { fromStandardSchema } from "prefix-safe-json/standard-schema";

const writeFileSchema = z.object({ path: z.string(), content: z.string() }).strict();

const tools = createAiSdkExecutionLock({
  write_file: {
    description: "Write a UTF-8 text file",
    inputSchema: writeFileSchema,
  },
});

const guard = createAiSdkExecutionGuard({
  validators: { write_file: fromStandardSchema(writeFileSchema) },
});

const result = streamText({ model, prompt, tools });
for await (const part of result.fullStream) {
  guard.push(part);
}

const { decisions, diagnostics } = guard.finish();
for (const decision of decisions) {
  const authority = guard.takeDecision(decision.internalId);
  if (authority) {
    const input = writeFileSchema.parse(authority.value);
    await writeFile(input.path, input.content);
  } else {
    console.warn(`skipped ${decision.name}: ${decision.action} (${decision.reason})`);
  }
}
if (decisions.length === 0 && diagnostics.length > 0) {
  console.warn("no tool call was executed:", diagnostics);
}
```

Want to keep the SDK's own `execute` callbacks? Use the experimental
[`psj-ai-sdk` companion](packages/ai-sdk/README.md).

### Other providers

Adapters for OpenAI (Chat Completions, Responses, legacy `function_call`),
Anthropic, Gemini, OpenRouter and OpenAI-compatible endpoints are included; see
[provider adapters](docs/GUIDE.md#provider-adapters) and the runnable
[examples](examples/README.md).

### Streaming UI: drop-in for `partial-json`

If you render a streamed object while it arrives, `prefix-safe-json/partial-json`
has the same API as [`partial-json`](https://www.npmjs.com/package/partial-json),
so switching is one import:

```ts
import { parse, Allow } from "prefix-safe-json/partial-json"; // was: from "partial-json"

parse('{"title": "Quarterly rep'); // { title: "Quarterly rep" }
parse('{"title": "Quarterly rep', Allow.OBJ); // {}
```

A property test runs both libraries on every prefix of generated JSON
(compact and indented) and expects the same values. The differences:

- Valid JSON is never cut short. `partial-json` 0.1.7 drops everything after
  an empty array written with a space: `[[ ],1]` gives `[[]]`
  ([partial-json-parser-js#12](https://github.com/promplate/partial-json-parser-js/issues/12)).
- Input that can never become valid JSON throws `MalformedJSON`: a missing
  colon, `[1 2]`, text after the root, duplicate keys, `NaN`. `partial-json`
  returns a value for these.
- A valid prefix never throws `MalformedJSON` (`partial-json` does for `12.`
  and `-`), and a cut-off number returns its valid part (`[12.` gives `[12]`).
- `parseWithStatus()` also tells you whether the root value is closed.

`parse()` re-reads the whole buffer each time, like `partial-json`, and is
slower than it. For streams, push each chunk instead; on a 3 KB object in
24-character chunks this was about 1.4x faster than re-parsing with
`partial-json` ([benchmark](test/bench/partial-json.bench.ts)):

```ts
import { createPartialJsonParser } from "prefix-safe-json/partial-json";

const parser = createPartialJsonParser();
for await (const chunk of stream) {
  const result = parser.push(chunk); // undefined until there is a value
  if (result) render(result.value, result.complete);
}
```

## Do you need it?

| Your situation | What to do |
| --- | --- |
| Your agent streams tool calls and runs tools with side effects | Add the guard and compare a harmless tool with and without it |
| Your SDK already refuses the cutoff you care about | Test that native behavior first; this package may add nothing |
| Your framework runs tools before you see the raw stream | Find a pre-execution hook first; checking afterwards cannot undo an effect |
| You want partial JSON for a streaming UI | Use [`prefix-safe-json/partial-json`](#streaming-ui-drop-in-for-partial-json); the execution guards still refuse incomplete values on purpose |

It does not provide authorization, sandboxing, approval flows or
prompt-injection defense. An `execute` decision only means the arguments were
complete; your application still owns permissions and the side effect.

This failure has been reproduced in several agent runtimes; see
[real-world failures](docs/REAL_WORLD_FAILURES.md).

## Documentation

- [Documentation index](docs/README.md): map of every doc in `docs/`
- [Guide](docs/GUIDE.md): every integration path, decisions, validation, compatibility and release verification
- [LangGraph runs tool calls that max_tokens cut off: how to stop it](docs/articles/langgraph-truncated-tool-calls.md)
- [Integrate into your project](docs/TRY_IN_YOUR_PROJECT.md)
- [Execution gate and decision reasons](docs/EXECUTION_GATE.md)
- [Compatibility matrix](docs/COMPATIBILITY.md)
- [Changelog](CHANGELOG.md)

## Contributing

Three places to start:

- [Treat Mistral's `model_length` finish reason as a cutoff in the Python guard](https://github.com/canblmz1/prefix-safe-json/issues/181).
- [Build a Python cutoff demo that runs without an API key](https://github.com/canblmz1/prefix-safe-json/issues/148).
- [Add a changelog for the Python package](https://github.com/canblmz1/prefix-safe-json/issues/183).

Comment on the issue to claim it. Browse the other
[good first issues](https://github.com/canblmz1/prefix-safe-json/contribute)
or see [CONTRIBUTING.md](CONTRIBUTING.md) for setup and checks.

Thanks to everyone who has contributed:
[@daocuong11](https://github.com/daocuong11),
[@Daronely](https://github.com/Daronely),
[@gihanhemachandra](https://github.com/gihanhemachandra),
[@haseemajaz](https://github.com/haseemajaz),
[@itsjobangrewal](https://github.com/itsjobangrewal),
[@lb1192176991-lab](https://github.com/lb1192176991-lab),
[@maoji-y](https://github.com/maoji-y),
[@murtapiah1980-ops](https://github.com/murtapiah1980-ops),
[@ningsiyuan1024](https://github.com/ningsiyuan1024),
[@suirindo](https://github.com/suirindo) and
[@sundaysebasidian-byte](https://github.com/sundaysebasidian-byte).

## License

Licensed under either of:

- MIT License ([LICENSE-MIT](LICENSE-MIT))
- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))

at your option (SPDX: `MIT OR Apache-2.0`). `LICENSE` is a copy of the MIT text so that GitHub and license scanners detect it.
