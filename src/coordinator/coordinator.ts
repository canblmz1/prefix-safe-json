import { IncrementalJsonParser, ParserOptions } from "../types.js";
import { createParser } from "../parser.js";
import { buildValidatorMap, type ToolInputValidator, type ToolValidationResult } from "../validation/types.js";
import { NormalizedToolStreamEvent, ProviderName, StreamEndReason } from "./protocol.js";
import {
  ToolCallStreamCoordinator,
  ToolCallCoordinatorSnapshot,
  ToolCallCoordinatorEvent,
  ToolCallCoordinatorFinalResult,
  CoordinatorPushResult,
  CoordinatorLimits,
  DEFAULT_COORDINATOR_LIMITS,
  ToolCallState,
  CoordinatorDiagnostic,
} from "./types.js";
import {
  ARGUMENT_DELTA_AFTER_END_DIAGNOSTIC_CODE,
  AUTHORITY_PROTOCOL_VIOLATION_CODES,
  DUPLICATE_TOOL_CALL_START_DIAGNOSTIC_CODE,
  NAME_DELTA_AFTER_END_DIAGNOSTIC_CODE,
  SDK_EXECUTION_OBSERVED_DIAGNOSTIC_CODE,
  SDK_EXECUTION_ERROR_DIAGNOSTIC_CODE,
  EVENT_AFTER_STREAM_END_DIAGNOSTIC_CODE,
  TERMINAL_REASON_CONFLICT_DIAGNOSTIC_CODE,
} from "./diagnostic-codes.js";

// A `provider_diagnostic` carrying either code is proof that a provider SDK's
// own tool loop already invoked this call's `execute` callback (see the two
// constants' own docs in diagnostic-codes.ts) - success and failure get
// identical treatment here, since neither proves the absence of a partial
// irreversible side effect, and this library only needs to know that
// execution authority already left its hands.
const SDK_EXECUTION_OBSERVED_CODES: ReadonlySet<string> = new Set([
  SDK_EXECUTION_OBSERVED_DIAGNOSTIC_CODE,
  SDK_EXECUTION_ERROR_DIAGNOSTIC_CODE,
]);

type RejectedPushDiagnosticCode =
  | "E_COORDINATOR_LIMIT_EVENTS"
  | typeof EVENT_AFTER_STREAM_END_DIAGNOSTIC_CODE
  | typeof TERMINAL_REASON_CONFLICT_DIAGNOSTIC_CODE;

/**
 * @internal
 * Runtime shape check for what `validator.validate()` actually returned.
 * `ToolInputValidator` is a TypeScript interface, not a runtime guarantee -
 * `result && result.valid === true/false` alone is not a safe discriminator:
 * an array is `typeof "object"` and could carry an incidental `.valid`
 * property; a function can too (`fn.valid = true` is legal JS), and
 * `typeof fn !== "object"` is what actually excludes it here. Also rejects
 * internally contradictory shapes a conforming implementation never
 * produces: `valid: true` alongside a defined `errors` field, or
 * `valid: false` with an `errors` field that is anything other than absent
 * or a `string[]` - a bare string or a non-string array would otherwise
 * reach `(result.errors ?? []).join("; ")` below, which throws on a string
 * (no `.join`) and silently stringifies non-string elements on an array.
 */
function isWellFormedValidationResult(result: unknown): result is ToolValidationResult {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return false;
  const value = result as { valid?: unknown; errors?: unknown };
  if (value.valid === true) return value.errors === undefined;
  if (value.valid === false) {
    if (value.errors === undefined) return true;
    return Array.isArray(value.errors) && value.errors.every((e) => typeof e === "string");
  }
  return false;
}

/**
 * @internal
 * Describes an arbitrary, possibly-malformed validator result for a
 * diagnostic message without ever throwing. A circular object or a value
 * containing a BigInt both make `JSON.stringify` throw - a diagnostic
 * describing *why* a result was rejected must never itself crash the
 * stream it exists to fail closed.
 */
function describeMalformedResult(value: unknown): string {
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }
  return `${typeof value} ${String(value)}`;
}

class CoordinatorCallState {
  readonly internalId: string;
  readonly provider: ProviderName;
  
  toolCallId?: string;
  toolIndex?: number;
  
  name?: string;
  nameComplete: boolean = false;
  argumentStreamClosed: boolean = false;
  
  readonly parser: IncrementalJsonParser;

  status: ToolCallState["status"] = "collecting";
  schemaValid?: boolean;

  constructor(internalId: string, provider: ProviderName, parser: IncrementalJsonParser) {
    this.internalId = internalId;
    this.provider = provider;
    this.parser = parser;
  }
}

export class DefaultToolCallStreamCoordinator implements ToolCallStreamCoordinator {
  private readonly limits: CoordinatorLimits;
  private readonly parserOptions: ParserOptions | undefined;
  private readonly toolValidators: Map<string, ToolInputValidator>;
  private calls: Map<string, CoordinatorCallState> = new Map();
  private sourceKeyToInternalId: Map<string, string> = new Map();
  private pendingProtocolDiagnostics: Map<string, CoordinatorDiagnostic[]> = new Map();
  private callCounter = 0;
  private eventQueue: ToolCallCoordinatorEvent[] = [];
  private diagnostics: CoordinatorDiagnostic[] = [];
  // Only the three coordinator-owned rejection categories can enter this
  // set. Keep it separate from provider diagnostics and never reset it on
  // drainEvents(): draining observations must not erase rejection evidence.
  private readonly rejectedPushDiagnosticCodes = new Set<RejectedPushDiagnosticCode>();
  private eventsProcessed = 0;
  private globalSequence = 0;
  private isFinished = false;
  private finishedReason?: StreamEndReason;

  /**
   * @param limits Coordinator-level limits (concurrent tool calls, tool name
   *   size, etc.) — distinct from `parserOptions`, which configures each
   *   underlying per-call IncrementalJsonParser (limits, repairs). Previously
   *   there was no way to pass the latter through at all; every parser the
   *   coordinator created was hardcoded to library defaults.
   * @param toolSchemas Optional raw JSON Schema (draft-07) per tool name,
   *   compiled internally through `prefix-safe-json/ajv`'s
   *   `createAjvValidator()`. This is the pre-0.5 option, unchanged in
   *   shape - existing callers need no code change.
   * @param validators Optional {@link ToolInputValidator} per tool name -
   *   additive, 0.5.0+. Use this to plug in Zod, TypeBox, Valibot, a
   *   Standard Schema-compliant validator, or a hand-written check, with no
   *   forced dependency on this package's own validation stack. A tool name
   *   present in both `toolSchemas` and `validators` is a construction-time
   *   error - there is no structural discrimination or silent precedence
   *   between the two; each tool's validation comes from exactly one
   *   explicit source. See `docs/VALIDATION.md`.
   *
   *   When a call for a registered tool reaches outcome "complete", its
   *   `stableValue` is validated. Structural prefix-safety (no
   *   truncated/fabricated values) and validator-reported validity are
   *   independent concerns — a value can be genuinely complete and still
   *   not match what the tool declared it needs (wrong type, missing
   *   required field the model never provided at all). Both must hold for
   *   `executable` to be true. Entries are resolved eagerly here so a
   *   malformed schema (or a misconfigured validator's constructor-time
   *   setup) fails fast at construction, not mid-stream.
   */
  constructor(
    limits?: Partial<CoordinatorLimits>,
    parserOptions?: ParserOptions,
    toolSchemas?: Record<string, object>,
    validators?: Record<string, ToolInputValidator>,
  ) {
    this.limits = { ...DEFAULT_COORDINATOR_LIMITS, ...limits };
    this.parserOptions = parserOptions;
    this.toolValidators = buildValidatorMap(toolSchemas, validators);
  }

  push(event: NormalizedToolStreamEvent): CoordinatorPushResult {
    if (this.isFinished) {
      // A second `provider_stream_end` whose reason contradicts the first
      // one already decided every call's outcome (e.g. "complete" then
      // "abort") is a genuine provider-protocol anomaly, not just a late or
      // duplicate event - it gets its own diagnostic code so a caller can
      // tell the two apart without comparing payloads themselves. Either
      // way this call's decision was already made and locked in by the
      // `isFinished` gate above: nothing here can raise execution
      // confidence after the fact, only report that the contradiction was
      // observed. Rejected/unattributed, same as any other post-finish
      // event - no open call exists left to attribute it to by the time the
      // stream has already ended.
      const isConflictingTerminalReason =
        event.type === "provider_stream_end" &&
        this.finishedReason !== undefined &&
        event.reason !== this.finishedReason;
      this.addRejectedPushDiagnostic(
        isConflictingTerminalReason
          ? {
              code: TERMINAL_REASON_CONFLICT_DIAGNOSTIC_CODE,
              severity: "fatal",
              message: `Stream already ended with reason "${this.finishedReason}"; a second, conflicting terminal reason "${(event as NormalizedToolStreamEvent & { type: "provider_stream_end" }).reason}" arrived afterward`,
            }
          : {
              code: EVENT_AFTER_STREAM_END_DIAGNOSTIC_CODE,
              severity: "error",
              message: "Event pushed after stream end",
            },
      );
      return { accepted: false };
    }

    if (this.eventsProcessed >= this.limits.maxNormalizedEvents) {
      this.addRejectedPushDiagnostic({
        code: "E_COORDINATOR_LIMIT_EVENTS",
        severity: "fatal",
        message: "Maximum normalized events exceeded",
      });
      return { accepted: false };
    }

    this.eventsProcessed++;

    switch (event.type) {
      case "tool_call_start":
        this.handleStart(event);
        break;
      case "tool_call_identity":
        this.handleIdentity(event);
        break;
      case "tool_call_name_delta":
        this.handleNameDelta(event);
        break;
      case "tool_call_arguments_delta":
        this.handleArgumentsDelta(event);
        break;
      case "tool_call_end":
        this.handleCallEnd(event);
        break;
      case "provider_diagnostic":
        this.handleProviderDiagnostic(event);
        break;
      case "provider_stream_end":
        this.handleStreamEnd(event);
        break;
    }

    return { accepted: true };
  }

  private handleStart(event: NormalizedToolStreamEvent & { type: "tool_call_start" }) {
    const sourceKey = event.callRef.sourceKey;
    
    const existingId = this.sourceKeyToInternalId.get(sourceKey);
    if (existingId !== undefined) {
      this.addDiagnostic({
        code: DUPLICATE_TOOL_CALL_START_DIAGNOSTIC_CODE,
        severity: "error",
        internalId: existingId,
        message: `Duplicate start for tool call sourceKey: ${sourceKey}`,
      });
      return;
    }

    if (this.calls.size >= this.limits.maxToolCalls) {
      this.addDiagnostic({
        code: "E_COORDINATOR_LIMIT_CALLS",
        severity: "error",
        message: "Maximum tool calls exceeded",
      });
      return;
    }

    const internalId = `call-${this.callCounter++}`;
    this.sourceKeyToInternalId.set(sourceKey, internalId);

    const parser = createParser(this.parserOptions);
    const call = new CoordinatorCallState(internalId, event.provider, parser);
    
    if (event.toolCallId !== undefined) call.toolCallId = event.toolCallId;
    if (event.toolIndex !== undefined) call.toolIndex = event.toolIndex;
    if (event.name !== undefined) call.name = event.name;

    this.calls.set(internalId, call);

    const pendingDiagnostics = this.pendingProtocolDiagnostics.get(sourceKey) ?? [];
    if (pendingDiagnostics.length > 0) {
      for (const diagnostic of pendingDiagnostics) {
        this.addDiagnostic({
          ...diagnostic,
          internalId,
          sourceKey: undefined,
        });
      }
      this.pendingProtocolDiagnostics.delete(sourceKey);
    }
    
    this.eventQueue.push({
      type: "tool_call_discovered",
      sequence: this.globalSequence++,
      internalId,
      provider: event.provider,
    });
    
    if (event.toolCallId !== undefined || event.toolIndex !== undefined) {
      this.eventQueue.push({
        type: "tool_call_identity_updated",
        sequence: this.globalSequence++,
        internalId,
        toolCallId: event.toolCallId,
        toolIndex: event.toolIndex,
      });
    }
  }

  private handleIdentity(event: NormalizedToolStreamEvent & { type: "tool_call_identity" }) {
    const internalId = this.sourceKeyToInternalId.get(event.callRef.sourceKey);
    if (!internalId) return;
    const call = this.getCall(internalId);
    if (!call) return;

    let changed = false;
    if (event.toolCallId !== undefined) {
      if (call.toolCallId !== undefined && call.toolCallId !== event.toolCallId) {
        this.addDiagnostic({
          code: "E_PROVIDER_IDENTITY_CONFLICT",
          severity: "error",
          internalId: call.internalId,
          message: `Conflicting ID: had ${call.toolCallId}, got ${event.toolCallId}`,
        });
        call.status = "invalid";
      } else if (call.toolCallId === undefined) {
        call.toolCallId = event.toolCallId;
        changed = true;
      }
    }

    if (event.toolIndex !== undefined) {
      if (call.toolIndex !== undefined && call.toolIndex !== event.toolIndex) {
        this.addDiagnostic({
          code: "E_PROVIDER_INDEX_CONFLICT",
          severity: "error",
          internalId: call.internalId,
          message: `Conflicting index: had ${call.toolIndex}, got ${event.toolIndex}`,
        });
        call.status = "invalid";
      } else if (call.toolIndex === undefined) {
        call.toolIndex = event.toolIndex;
        changed = true;
      }
    }

    if (changed) {
      this.eventQueue.push({
        type: "tool_call_identity_updated",
        sequence: this.globalSequence++,
        internalId: call.internalId,
        toolCallId: call.toolCallId,
        toolIndex: call.toolIndex,
      });
    }
  }

  private handleNameDelta(event: NormalizedToolStreamEvent & { type: "tool_call_name_delta" }) {
    const internalId = this.sourceKeyToInternalId.get(event.callRef.sourceKey);
    if (!internalId) return;
    const call = this.getCall(internalId);
    if (!call) return;

    // tool_call_end closes the name and arguments but leaves the call
    // "collecting" until the stream ends, so check those flags too.
    if (call.status !== "collecting" || call.nameComplete) {
      this.addDiagnostic({
        code: NAME_DELTA_AFTER_END_DIAGNOSTIC_CODE,
        severity: "error",
        internalId: call.internalId,
        message: "Name delta after call ended",
      });
      return;
    }

    call.name = (call.name ?? "") + event.delta;

    if (call.name.length > this.limits.maxToolNameBytes) {
      this.addDiagnostic({
        code: "E_TOOL_NAME_LIMIT",
        severity: "error",
        internalId: call.internalId,
        message: "Tool name exceeded maximum length",
      });
      call.status = "invalid";
    }

    this.eventQueue.push({
      type: "tool_name_updated",
      sequence: event.sequence,
      internalId: call.internalId,
      name: call.name,
      complete: false,
    });
  }

  private handleArgumentsDelta(event: NormalizedToolStreamEvent & { type: "tool_call_arguments_delta" }) {
    const internalId = this.sourceKeyToInternalId.get(event.callRef.sourceKey);
    if (!internalId) return;
    const call = this.getCall(internalId);
    if (!call) return;

    if (call.status !== "collecting" || call.argumentStreamClosed) {
      this.addDiagnostic({
        code: ARGUMENT_DELTA_AFTER_END_DIAGNOSTIC_CODE,
        severity: "error",
        internalId: call.internalId,
        message: "Argument delta after call ended",
      });
      return;
    }

    call.parser.push(event.delta);
    
    // Drain parser events and map them to coordinator events
    const parserEvents = call.parser.drainEvents();
    for (const pe of parserEvents) {
      this.eventQueue.push({
        type: "tool_argument_event",
        sequence: this.globalSequence++,
        internalId: call.internalId,
        event: pe,
      });
    }
  }

  private handleCallEnd(event: NormalizedToolStreamEvent & { type: "tool_call_end" }) {
    const internalId = this.sourceKeyToInternalId.get(event.callRef.sourceKey);
    if (!internalId) return;
    const call = this.getCall(internalId);
    if (!call) return;

    if (call.status !== "collecting") return;

    call.nameComplete = true;
    call.argumentStreamClosed = true;
    
    if (call.name !== undefined) {
      this.eventQueue.push({
        type: "tool_name_updated",
        sequence: this.globalSequence++,
        internalId: call.internalId,
        name: call.name,
        complete: true,
      });
    } else {
       this.addDiagnostic({
        code: "E_TOOL_NAME_MISSING",
        severity: "error",
        internalId: call.internalId,
        message: "Tool name missing at end",
      });
    }
  }

  private finishCall(call: CoordinatorCallState, reason: StreamEndReason) {
    if (call.status !== "collecting") return;
    
    // For individual call end, we pass reason to the internal parser
    const res = call.parser.finish({ reason });
    
    // Determine the mapped coordinator outcome
    let outcome: ToolCallState["status"] = "invalid";
    if (res.outcome === "valid") {
       outcome = "complete";
       if (call.name === undefined || this.hasCallConflict(call)) {
          outcome = "invalid";
       }
    } else if (res.outcome === "truncated") {
       outcome = "truncated";
    } else if (res.outcome === "salvaged") {
       outcome = "salvaged";
    }

    if (reason === "cancelled") outcome = "cancelled";

    call.status = outcome;

    // Drain remaining parser events
    const parserEvents = call.parser.drainEvents();
    for (const pe of parserEvents) {
      this.eventQueue.push({
        type: "tool_argument_event",
        sequence: this.globalSequence++,
        internalId: call.internalId,
        event: pe,
      });
    }

    // Schema validation is a separate concern from structural
    // prefix-safety: only meaningful once the value is genuinely complete,
    // and only for tools with a registered schema.
    //
    // Stryker disable next-line ConditionalExpression: `call.name !==
    // undefined` cannot observably differ from `true` here - the outcome
    // assignment above already forces outcome to "invalid" whenever
    // call.name is undefined, so reaching outcome === "complete" already
    // guarantees call.name is defined. This conjunct exists for TypeScript's
    // type narrowing (removing it is a real compile error at
    // `this.toolValidators.get(call.name)` below, verified directly), not
    // as an independently reachable runtime branch.
    if (outcome === "complete" && call.name !== undefined) {
      const validator = this.toolValidators.get(call.name);
      if (validator) {
        // A validator that throws (e.g. a Standard Schema adapter refusing
        // an async validator - see docs/VALIDATION.md) fails this one call
        // closed rather than aborting the whole stream: caught here, not
        // left to propagate out of push()/finish() and take every other
        // in-flight call down with it.
        let didThrow = false;
        let thrown: unknown;
        // Deliberately `unknown`, not `ToolValidationResult` - the interface
        // declares validate()'s return type, but a plain-JS implementation
        // (or an `as`-cast) can hand back anything at runtime, and this
        // value is trusted no further than any other external input until
        // isWellFormedValidationResult() below actually proves the shape.
        let result: unknown;
        try {
          result = validator.validate(res.stableValue);
        } catch (error) {
          didThrow = true;
          thrown = error;
        }

        if (didThrow) {
          call.schemaValid = false;
          this.addDiagnostic({
            code: "E_SCHEMA_VALIDATION_FAILED",
            severity: "error",
            internalId: call.internalId,
            message: `Validator for "${call.name}" threw instead of returning a result: ${
              thrown instanceof Error ? thrown.message : String(thrown)
            }`,
          });
        } else if (isWellFormedValidationResult(result) && result.valid === true) {
          call.schemaValid = true;
        } else if (isWellFormedValidationResult(result) && result.valid === false) {
          call.schemaValid = false;
          const errors = (result.errors ?? []).join("; ");
          this.addDiagnostic({
            code: "E_SCHEMA_VALIDATION_FAILED",
            severity: "error",
            internalId: call.internalId,
            message: `Tool call arguments for "${call.name}" do not match its schema: ${errors || "unknown validation error"}`,
          });
        } else {
          // A conforming ToolInputValidator never reaches here - validate()
          // is typed to return exactly {valid: true} or {valid: false,
          // ...}. This branch exists for every shape the type system cannot
          // prevent at runtime: undefined/null, an array, a function
          // (including one with an incidental `.valid` property), a
          // non-boolean `valid`, `valid: true` alongside a defined `errors`
          // field, or `valid: false` with `errors` that isn't absent or a
          // plain `string[]` - see isWellFormedValidationResult() above.
          // Fails closed the same as a thrown error - the alternative
          // (falling through with schemaValid left unset) would let
          // executable's `call.schemaValid !== false` check treat an
          // unproven, malformed validator result as if no validator had run
          // at all.
          call.schemaValid = false;
          this.addDiagnostic({
            code: "E_SCHEMA_VALIDATION_FAILED",
            severity: "error",
            internalId: call.internalId,
            message: `Validator for "${call.name}" returned a malformed result instead of {valid: true} or {valid: false, ...}: ${describeMalformedResult(result)}`,
          });
        }
      }
    }

    // Determine executable according to Executable Policy — structural
    // completeness AND (if a schema is registered) schema validity.
    const executable = outcome === "complete" && res.executable && call.schemaValid !== false;

    this.eventQueue.push({
      type: "tool_call_finished",
      sequence: this.globalSequence++,
      internalId: call.internalId,
      outcome,
      executable,
    });
  }
  
  private hasCallConflict(call: CoordinatorCallState): boolean {
    return this.diagnostics.some(d => d.internalId === call.internalId && (d.severity === "error" || d.severity === "fatal"));
  }

  private handleProviderDiagnostic(event: NormalizedToolStreamEvent & { type: "provider_diagnostic" }) {
    const sourceKey = event.callRef?.sourceKey;
    const internalId = sourceKey ? this.sourceKeyToInternalId.get(sourceKey) : undefined;
    const diagnostic: CoordinatorDiagnostic = {
      code: event.code,
      severity: event.severity,
      message: event.message,
      internalId,
      ...(sourceKey !== undefined && internalId === undefined ? { sourceKey } : {}),
    };
    this.addDiagnostic(diagnostic);

    if (AUTHORITY_PROTOCOL_VIOLATION_CODES.has(event.code)) {
      if (internalId === undefined && sourceKey !== undefined) {
        const pending = this.pendingProtocolDiagnostics.get(sourceKey) ?? [];
        pending.push(diagnostic);
        this.pendingProtocolDiagnostics.set(sourceKey, pending);
      }
    }

    // Mirrors handleIdentity()'s existing "mutate call.status mid-stream, not
    // only at finishCall() time" pattern for identity conflicts - this is
    // the same kind of call-scoped fact that can be known before the stream
    // ends and must not wait for it. Gated on "collecting" (first write
    // wins, matching finishCall()'s own `if (call.status !== "collecting")
    // return` guard) so this is a one-way transition: once set, no later
    // event of any kind - including a duplicate of this same diagnostic -
    // can move the call off "sdk_execution_observed". An unattributable
    // diagnostic (no callRef, e.g. a malformed provider event with no
    // correlatable ID) intentionally poisons nothing - there is no specific
    // call to hold ineligible, and guessing one would be worse than leaving
    // it to decide normally.
    if (internalId !== undefined && SDK_EXECUTION_OBSERVED_CODES.has(event.code)) {
      const call = this.calls.get(internalId);
      if (call && call.status === "collecting") {
        call.status = "sdk_execution_observed";
      }
    }
  }

  private handleStreamEnd(event: NormalizedToolStreamEvent & { type: "provider_stream_end" }) {
    this.isFinished = true;
    this.finishedReason = event.reason;

    // Close all open calls
    for (const call of this.calls.values()) {
      if (call.status === "collecting") {
        if (!call.argumentStreamClosed) {
          this.addDiagnostic({
            code: "E_STREAM_ENDED_WITH_OPEN_CALL",
            severity: "error",
            internalId: call.internalId,
            message: "Stream ended with open call",
          });
        }
        this.finishCall(call, event.reason);
      }
    }

    this.eventQueue.push({
      type: "provider_stream_finished",
      sequence: this.globalSequence++,
      reason: event.reason,
    });
  }

  private getCall(internalId: string): CoordinatorCallState | undefined {
    const call = this.calls.get(internalId);
    if (!call) {
      this.addDiagnostic({
        code: "E_TOOL_CALL_NOT_FOUND",
        severity: "error",
        internalId,
        message: `Tool call ${internalId} not found`,
      });
      return undefined;
    }
    return call;
  }

  private addRejectedPushDiagnostic(diag: CoordinatorDiagnostic & { code: RejectedPushDiagnosticCode }): void {
    // Rejected pushes do not advance eventsProcessed, so the input budget
    // cannot bound their diagnostics. Retain the first record of each of
    // these three categories, including its original message and severity.
    // Never evict evidence: takeDecision() still needs it after finish() or
    // drainEvents(). Ordinary provider/per-call diagnostics are unaffected.
    if (this.rejectedPushDiagnosticCodes.has(diag.code)) return;
    this.rejectedPushDiagnosticCodes.add(diag.code);
    this.addDiagnostic(diag);
  }

  private addDiagnostic(diag: CoordinatorDiagnostic) {
    this.diagnostics.push(diag);
    this.eventQueue.push({
      type: "coordinator_diagnostic",
      sequence: this.globalSequence++,
      diagnostic: diag,
    });
  }

  snapshot(): ToolCallCoordinatorSnapshot {
    return {
      calls: Array.from(this.calls.values()).map((c) => ({
        internalId: c.internalId,
        provider: c.provider,
        toolCallId: c.toolCallId,
        toolIndex: c.toolIndex,
        name: c.name,
        nameComplete: c.nameComplete,
        parser: c.parser.snapshot(),
        status: c.status,
        schemaValid: c.schemaValid,
      })),
      diagnostics: [...this.diagnostics],
      eventsProcessed: this.eventsProcessed,
      isFinished: this.isFinished,
    };
  }

  drainEvents(): readonly ToolCallCoordinatorEvent[] {
    const events = this.eventQueue;
    this.eventQueue = [];
    return events;
  }

  finish(meta?: { reason?: StreamEndReason; providerReason?: string }): ToolCallCoordinatorFinalResult {
    if (!this.isFinished) {
      this.handleStreamEnd({
        type: "provider_stream_end",
        sequence: this.eventsProcessed + 1,
        provider: "unknown",
        reason: meta?.reason ?? "unknown",
        providerReason: meta?.providerReason,
      });
    }
    return {
      calls: this.snapshot().calls,
    };
  }
}

export function createToolCallStreamCoordinator(
  limits?: Partial<CoordinatorLimits>,
  parserOptions?: ParserOptions,
  toolSchemas?: Record<string, object>,
  validators?: Record<string, ToolInputValidator>,
): ToolCallStreamCoordinator {
  return new DefaultToolCallStreamCoordinator(limits, parserOptions, toolSchemas, validators);
}
