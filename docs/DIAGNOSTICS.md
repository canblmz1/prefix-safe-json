# Stream diagnostics reference

When a streamed tool call is rejected, the diagnostic codes explain what the
library observed and what to check next. This page documents twelve
coordinator-level codes. The source of truth is
[`src/coordinator/diagnostic-codes.ts`](../src/coordinator/diagnostic-codes.ts)
and the checks under [`src/coordinator/`](../src/coordinator/); the effect on
the execution decision is defined by [`src/gate/decide.ts`](../src/gate/decide.ts).

## The codes

| Code | Triggered by (event sequence) | Effect on the execution decision |
| --- | --- | --- |
| `E_ARGUMENT_DELTA_AFTER_END` | A normalized `tool_call_arguments_delta` arrives for a call whose argument stream is already closed: after the call's own `tool_call_end`, or once the call has left `"collecting"` status. Raised by `handleArgumentsDelta()` in `src/coordinator/coordinator.ts`. | The diagnostic carries the call's `internalId` and is a member of `AUTHORITY_PROTOCOL_VIOLATION_CODES`, so `decideExecution()` rejects that call with `reason: "protocol_violation"` — it never reaches the positive `execute` branch. |
| `E_NAME_DELTA_AFTER_END` | A normalized `tool_call_name_delta` arrives after the call's name is closed: after its `tool_call_end` (which sets `nameComplete`), or once the call has left `"collecting"` status. Raised by `handleNameDelta()` in `src/coordinator/coordinator.ts`. | Same as above: per-call `internalId`, authority-disqualified, `decideExecution()` rejects the call with `reason: "protocol_violation"`. |
| `E_DUPLICATE_MESSAGE_TERMINAL` | An Anthropic stream emits a second `message_delta` that carries a `stop_reason` after a terminal reason was already recorded (and the stream has not finished). Raised by the Anthropic adapter in `src/providers/anthropic.ts`. | The diagnostic is emitted without a `callRef`, so the coordinator records it stream-wide: every call in the stream is rejected with `reason: "protocol_violation"`. |
| `E_DUPLICATE_TOOL_CALL_START` | The coordinator observes a second `tool_call_start` for the same source identity (the same `sourceKey`). Raised by `handleStart()` in `src/coordinator/coordinator.ts`; the duplicate start does not create a new call. | The diagnostic carries the existing call's `internalId`, so that call is rejected with `reason: "protocol_violation"`. |

| `E_CHOICE_INDEX_INVALID` | An OpenAI-compatible chunk carries a choice whose `index` is missing, non-integer, or negative, so the choice (and any tool call in it) has no trustworthy identity. Raised by `push()` in `src/providers/openai-compatible.ts`; the same code covers a legacy `function_call` choice in `src/providers/openai.ts` and a Gemini candidate with a function call in `src/providers/gemini.ts`. | The diagnostic is emitted without a `callRef`, so the coordinator records it stream-wide: every call in the stream is rejected with `reason: "protocol_violation"`, rather than guessing the choice was index 0. |
| `E_CHOICE_INDEX_DUPLICATE` | One provider event repeats the same explicit choice `index` (a Gemini candidate `index` likewise), so two choices claim the same identity. Raised by `push()` in `src/providers/openai-compatible.ts`, with the legacy and Gemini variants in `src/providers/openai.ts` and `src/providers/gemini.ts`. | Where the duplicated choice carries tool calls with a valid tool index, one diagnostic is emitted per call with a `callRef` (`choice:<index>/tool-index:<toolIndex>`), and each of those calls is rejected with `reason: "protocol_violation"`. With no tool call to attribute it to, it is emitted without a `callRef` and rejects every call in the stream. |
| `E_DUPLICATE_TOOL_CALL_ID` | The same tool-call ID is reused by different provider coordinates inside one identity scope: different tool indexes in one OpenAI-compatible choice, different content blocks in one Anthropic message, or different output items in an OpenAI Responses stream. Raised via `ToolCallIdTracker.observe()` from `push()` in `src/providers/openai-compatible.ts`, `src/providers/anthropic.ts`, and `src/providers/openai.ts`. | One diagnostic is emitted per affected call, each carrying that call's `callRef`, so every call that shared the ID is rejected with `reason: "protocol_violation"`; unrelated calls are not affected. |
| `E_PROVIDER_EVENT_IDENTITY_AMBIGUOUS` | A single AI SDK part carries both `id` and `toolCallId`, and the two values are unequal, so which call the part belongs to cannot be inferred. Raised by `resolveIdentity()` in `src/providers/ai-sdk.ts`, which then drops the part's identity instead of preferring either field. | The diagnostic is emitted without a `callRef`, so it is stream-wide: with attribution itself ambiguous, every call in the stream is rejected with `reason: "protocol_violation"`. |
| `E_TOOL_ARGUMENTS_BEFORE_START` | An AI SDK `tool-input-delta` part arrives for a call whose required `tool-input-start` part was never seen (the `tool-input:<id>` source key is not in `startedCallKeys`). Raised by `push()` in `src/providers/ai-sdk.ts`. | The diagnostic carries the call's `callRef` (`tool-input:<id>`) and is a member of `AUTHORITY_PROTOCOL_VIOLATION_CODES`, so `decideExecution()` rejects that call with `reason: "protocol_violation"`. It is per call, not stream-wide: the coordinator had an identity to attach it to, so only that call is disqualified. |
| `E_TOOL_END_BEFORE_START` | An AI SDK `tool-input-end` part arrives before the call's required `tool-input-start` part was ever seen. Raised by `push()` in `src/providers/ai-sdk.ts`. | Same as above: per-call `callRef` (`tool-input:<id>`), authority-disqualified, `decideExecution()` rejects the call with `reason: "protocol_violation"`. |
| `E_TOOL_ARGUMENTS_AFTER_END` | An AI SDK `tool-input-delta` arrives after the call's own `tool-input-end` part (the source key is already in `endedCallKeys`). Raised by `push()` in `src/providers/ai-sdk.ts`. The same code is raised by the Gemini adapter in `src/providers/gemini.ts` when tool-call evidence for a candidate arrives after that candidate's own `finishReason`. | Per call: the diagnostic carries the affected call's `callRef`, and that call is rejected with `reason: "protocol_violation"`. In the Gemini variant, every already-tracked call under the late candidate gets one diagnostic with its own `callRef`; if no call was ever tracked for that candidate, a forensic record is emitted against the never-resolvable `candidate:<index>` source key, which disqualifies nothing because there is nothing to disqualify. |
| `E_DUPLICATE_TOOL_END` | The AI SDK adapter emits a second `tool-input-end` part for the same call (the source key is already in `endedCallKeys`). Raised by `push()` in `src/providers/ai-sdk.ts`. The same code is raised by the Gemini adapter in `src/providers/gemini.ts` when a candidate carries a second `finishReason` after it already terminated. | Per call: the diagnostic carries the affected call's `callRef`, and that call is rejected with `reason: "protocol_violation"`. As with the Gemini variant of `E_TOOL_ARGUMENTS_AFTER_END` above, a late second termination with no call ever tracked under the candidate is recorded forensically against `candidate:<index>` and disqualifies nothing. |

## Why the decision is `protocol_violation`

All twelve codes are members of `AUTHORITY_PROTOCOL_VIOLATION_CODES` in
`src/coordinator/diagnostic-codes.ts` — the set of "diagnostics that
permanently disqualify their affected authority scope". In
`src/gate/decide.ts`, `decideExecution()` checks that set before the
status-specific handling: if either the call's own coordinator diagnostics
or the stream-wide (global) diagnostics contain one of these codes, the
call fails closed as a `NonExecutableDecision` with
`reason: "protocol_violation"`. A protocol violation is never retried or
repaired; a later, well-formed continuation of the same stream cannot
re-qualify the affected call.

## Follow-up

Later pull requests will cover the remaining coordinator and provider
codes (including the stream-scoped post-terminal codes and the SDK
execution-observed pair), and add a completeness check once this reference
covers the full registry. The AI SDK ordering codes
(`E_TOOL_ARGUMENTS_BEFORE_START`, `E_TOOL_END_BEFORE_START`,
`E_TOOL_ARGUMENTS_AFTER_END`, `E_DUPLICATE_TOOL_END`) are no longer
pending: they are documented above.
