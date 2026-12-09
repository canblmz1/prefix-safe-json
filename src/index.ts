// ---------------------------------------------------------------------------
// Public API — prefix-safe-json
//
// Every exported function/class carries its own `@public (Stable)` or
// `@public (Experimental)` classification directly above its own
// declaration - never one comment shared across multiple export
// statements, since a JSDoc/TSDoc comment attaches only to the single
// declaration immediately following it, not to every statement a reader's
// eye groups it with visually. Type-only exports grouped under a
// `// <Section> API` comment inherit the classification of the
// function/class they are declared alongside in that same section, unless
// individually annotated otherwise.
// ---------------------------------------------------------------------------

/**
 * @public (Stable)
 * Creates a new Incremental JSON Parser instance.
 */
export { createParser } from "./parser.js";

export type {
  // Core interface
  IncrementalJsonParser,
  ParserOptions,

  // Results
  PushResult,
  ParserSnapshot,
  FinalResult,

  // Events
  ParserEvent,
  ValueCommittedEvent,
  ContainerClosedEvent,
  RepairAppliedEvent,
  DiagnosticEvent,
  DocumentCompleteEvent,
  StreamFinishedEvent,

  // Types
  JsonValue,
  JsonObject,
  JsonArray,
  SyntaxStatus,
  StreamEndReason,
  PendingToken,
  RepairAction,
  Diagnostic,
  ParserLimits,
} from "./types.js";

/** @public (Stable) Default resource limits applied when none are supplied to `createParser()`. */
export { DEFAULT_LIMITS } from "./limits.js";
/** @public (Stable) Machine-readable parser diagnostic codes (see `Diagnostic.code`). */
export { DiagnosticCode } from "./diagnostics/codes.js";

// Coordinator API
/**
 * @public (Stable)
 * Creates a stream coordinator for mapping overlapping multi-tool streams.
 */
export { createToolCallStreamCoordinator } from "./coordinator/coordinator.js";
export type {
  ToolCallStreamCoordinator,
  ToolCallState,
  JsonSchemaLike,
  CoordinatorLimits,
  CoordinatorDiagnostic,
} from "./coordinator/types.js";
export type { NormalizedToolStreamEvent, ProviderName } from "./coordinator/protocol.js";

/**
 * @public (Experimental)
 * The validation boundary the `validators` registration option (additive,
 * 0.5.0+, alongside the pre-existing `toolSchemas`/`schemas` raw-JSON-Schema
 * option) accepts one entry of. Implement this against whichever validator
 * your project already uses - Zod, TypeBox, Valibot, a hand-written check,
 * anything - with no forced dependency on this package's own validation
 * stack. Marked Experimental pending real external usage; see
 * `docs/VALIDATION.md`.
 */
export type { ToolInputValidator, ToolValidationResult } from "./validation/types.js";
/**
 * @public (Stable)
 * Diagnostic code a custom `ProviderStreamAdapter` can emit (as a
 * stream-wide `provider_diagnostic`, no `callRef`) to signal a
 * content-safety/policy termination - the gate matches on this exact code
 * to report `reason: "content_filtered"`. See docs/EXECUTION_GATE.md.
 */
export { CONTENT_FILTERED_DIAGNOSTIC_CODE } from "./coordinator/diagnostic-codes.js";

// Execution Safety Gate API
/**
 * @public (Stable)
 * Fail-closed execution-decision layer built on top of the coordinator.
 * Answers one question per tool call: is it safe to execute right now?
 * See docs/EXECUTION_GATE.md.
 */
export { createToolCallExecutionGate } from "./gate/gate.js";
export type {
  ToolCallExecutionGate,
  ToolCallExecutionGateFinalResult,
  ExecutionDecision,
  ExecuteDecision,
  NonExecutableDecision,
  ExecutionAction,
  ExecutionReason,
  DecisionEvidence,
} from "./gate/types.js";

// High-level execution guards
/**
 * @public (Stable)
 * Drop-in fail-closed execution guard for the Vercel AI SDK's `fullStream`.
 * Composes `AiSdkStreamAdapter` and `createToolCallExecutionGate()` - see
 * `docs/EXECUTION_GATE.md#high-level-guards`.
 */
export { createAiSdkExecutionGuard } from "./guard/ai-sdk.js";
export type { ExecutionGuard, AiSdkExecutionGuard, ExecutionGuardOptions } from "./guard/types.js";

/**
 * @public (Experimental)
 * Removes every AI SDK-invoked callback field capable of running caller code
 * before this library's gate reaches a decision - `execute`,
 * `onInputStart`, `onInputDelta`, and `onInputAvailable` (verified directly
 * against `ai@5`/`ai@6`/`ai@7`'s own real source that all three fire
 * unconditionally, with zero reference to `needsApproval` or approval
 * status - `needsApproval: true` alone does not stop them). Also forces
 * `needsApproval: true`, which still closes the `execute` gap on `ai@6`+ via
 * the SDK's own approval mechanism. Also rejects two other classes of
 * pre-decision caller code this library cannot neutralize by stripping
 * fields: a function-valued `description` (`ai@7`+ invokes it during tool
 * preparation, before the model call begins), and any provider tool shape
 * whose real execution location cannot be verified from the object alone -
 * `isProviderExecuted: true`, `ai@6`'s discriminator-less `{ type:
 * "provider" }`, and `ai@5`'s discriminator-less `{ type: "provider-defined"
 * }` are all rejected; `ai@7`'s `{ type: "provider", isProviderExecuted:
 * false }` (verified to have no `execute` field at all, so the SDK can never
 * auto-run it) is accepted. Real execution stays exactly where it already
 * was: driven manually from one-shot `guard.takeDecision()`. See the function's
 * own doc comment for the exact, precisely-scoped guarantee, its real
 * limits, and the explicit non-sandbox threat-model boundary around
 * caller-provided schema/validation code, and
 * `docs/EXECUTION_GATE.md#execution-ownership-tool-resulttool-error-as-evidence`.
 */
export { createAiSdkExecutionLock } from "./guard/ai-sdk-execution-lock.js";
export type { LockedAiSdkTool, LockedAiSdkTools } from "./guard/ai-sdk-execution-lock.js";

// Provider API
/**
 * @public (Experimental)
 * The contract every provider adapter above implements. Classified
 * Experimental alongside them, not Stable: writing a custom adapter against
 * this interface is exactly as exposed to upstream wire-shape churn as the
 * adapters that already implement it.
 */
export type { ProviderStreamAdapter } from "./providers/adapter.js";

// Provider adapters for various LLM network shapes. Each is independently
// classified below - see docs/COMPATIBILITY.md for what "verified" means
// per adapter (a specific tested SDK version vs. a documented wire shape).
// All six may change if the upstream API/SDK shape they target changes.

/**
 * @public (Experimental)
 * OpenAI Chat Completions (legacy `function_call`) and Responses API
 * streaming tool-call shape.
 */
export { OpenAIStreamAdapter } from "./providers/openai.js";

/**
 * @public (Experimental)
 * Generic OpenAI-compatible `choices[].delta.tool_calls[]` streaming
 * shape, shared by OpenAI's current API and most compatible endpoints.
 * Requires an explicit non-negative integer `choice.index` for identity.
 */
export { OpenAICompatibleStreamAdapter } from "./providers/openai-compatible.js";

/**
 * @public (Experimental)
 * Anthropic Messages API streaming tool-call shape
 * (`content_block_delta` / `input_json_delta`).
 */
export { AnthropicStreamAdapter } from "./providers/anthropic.js";

/**
 * @public (Experimental)
 * Gemini's structured `functionCall` shape. Unlike the other adapters,
 * Gemini delivers function-call arguments as an already-parsed object, not
 * incremental raw JSON text - see docs/COMPATIBILITY.md for what that
 * means for this adapter's inspection-only, non-executable projection.
 */
export { GeminiStreamAdapter } from "./providers/gemini.js";

/**
 * @public (Experimental)
 * OpenRouter's streaming tool-call shape (a thin extension of the
 * OpenAI-compatible shape above).
 */
export { OpenRouterStreamAdapter } from "./providers/openrouter.js";

/**
 * @public (Experimental)
 * Vercel AI SDK's `fullStream` tool-call part shape
 * (`tool-input-start`/`-delta`/`-end`, `tool-call`, `tool-result`,
 * `tool-error`, `finish`, `error`, `abort`). Verified against `ai@5.0.244`,
 * `ai@6.0.264`, `ai@7.0.77` - see docs/COMPATIBILITY.md. Prefer
 * `createAiSdkExecutionGuard()` (Stable, above) for the common case; use
 * this directly only if you need the adapter instance itself.
 */
export { AiSdkStreamAdapter } from "./providers/ai-sdk.js";
