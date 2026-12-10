// ---------------------------------------------------------------------------
// prefix-safe-json/partial-json
//
// A drop-in for the `partial-json` package's API (`parse`, `Allow`,
// `PartialJSON`, `MalformedJSON`), backed by this package's strict
// incremental parser. The `Allow` flags mean the same thing as in
// `partial-json`: which kinds of value may be returned while still
// incomplete. Differences, all deliberate:
//
// - Input must be a prefix of strict JSON. Malformed input that
//   `partial-json` silently accepts (a missing colon, `[1 2]`, trailing
//   text after the root, duplicate object keys, NaN/Infinity) throws
//   `MalformedJSON` here.
// - A valid prefix never throws `MalformedJSON`. `partial-json` does for
//   some of them (`12.`, `-` at the root).
// - A partial number is returned as its longest valid prefix (`12.` -> 12,
//   `1.5e+` -> 1.5) instead of being dropped.
// - `parseWithStatus()` also reports whether the root value is closed.
// ---------------------------------------------------------------------------

import { createParser } from "./parser.js";
import { appendPointer } from "./grammar/pointer.js";
import type { IncrementalJsonParser, JsonValue, ParserLimits, PendingToken } from "./types.js";

/** Allow partial strings: `"hello wor` -> `"hello wor"`. */
export const STR = 0b000000001;
/** Allow partial numbers: `123.` -> `123`. */
export const NUM = 0b000000010;
/** Allow partial arrays: `[1, 2,` -> `[1, 2]`. */
export const ARR = 0b000000100;
/** Allow partial objects: `{"a": 1, "b":` -> `{"a": 1}`. */
export const OBJ = 0b000001000;
/** Allow `nu` -> `null`. */
export const NULL = 0b000010000;
/** Allow `tr` -> `true` and `fa` -> `false`. */
export const BOOL = 0b000100000;
/** Accepted for compatibility; strict JSON has no NaN. */
export const NAN = 0b001000000;
/** Accepted for compatibility; strict JSON has no Infinity. */
export const INFINITY = 0b010000000;
/** Accepted for compatibility; strict JSON has no -Infinity. */
export const _INFINITY = 0b100000000;
export const INF = INFINITY | _INFINITY;
export const SPECIAL = NULL | BOOL | INF | NAN;
export const ATOM = STR | NUM | SPECIAL;
export const COLLECTION = ARR | OBJ;
export const ALL = ATOM | COLLECTION;

/**
 * @public (Experimental)
 * Bit flags selecting which kinds of value may be returned while incomplete.
 * Same values as `partial-json`'s `Allow`.
 */
export const Allow = {
  STR,
  NUM,
  ARR,
  OBJ,
  NULL,
  BOOL,
  NAN,
  INFINITY,
  _INFINITY,
  INF,
  SPECIAL,
  ATOM,
  COLLECTION,
  ALL,
} as const;

/**
 * @public (Experimental)
 * Thrown when the input is a valid prefix but a value it would need is not
 * allowed to be partial.
 */
export class PartialJSON extends Error {
  override name = "PartialJSON";
}

/**
 * @public (Experimental)
 * Thrown when the input is not a prefix of any valid JSON document, or a
 * resource limit was exceeded. `code` is the parser's diagnostic code.
 */
export class MalformedJSON extends Error {
  override name = "MalformedJSON";
  readonly code: string;
  readonly byteOffset: number;

  constructor(message: string, code: string, byteOffset: number) {
    super(message);
    this.code = code;
    this.byteOffset = byteOffset;
  }
}

/** Options for `parse()` / `parseWithStatus()` beyond the `allow` flags. */
export interface PartialJsonOptions {
  /** Parser resource limits; see `ParserLimits`. */
  limits?: Partial<Omit<ParserLimits, "maxQueuedEvents">>;
}

/** Result of `parseWithStatus()`. */
export interface PartialJsonResult {
  /** The value, as `parse()` would return it. */
  value: JsonValue;
  /** True once the root value is closed: no later input can change it. */
  complete: boolean;
}

/**
 * @public (Experimental)
 * Incremental form of `parse()`: feed chunks as they arrive instead of
 * re-parsing the whole buffer each time.
 */
export interface PartialJsonParser {
  /**
   * Feed the next chunk and get the value so far, or `undefined` if the
   * input does not yet hold a value `allow` lets through.
   *
   * @throws {MalformedJSON} the input can never become valid JSON. Every
   * later call throws the same error.
   */
  push(chunk: string): PartialJsonResult | undefined;
}

// Large chunks are fed to the core parser in slices and its events drained
// after each one, so its event queue never needs to hold more than one
// slice's worth (at most one event per byte).
const SLICE_CHARS = 4096;
const LITERALS: Readonly<Record<string, true | false | null>> = {
  true: true,
  false: false,
  null: null,
};
const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/**
 * What the unfinished token at the end of the input is: a value, an object
 * key, or (after a comma) whichever of the two its container expects next.
 */
type PendingRole = "value" | "key" | "after_comma";

interface PendingInfo {
  readonly token: PendingToken;
  readonly role: PendingRole;
  /** UTF-16 index of the token's first character in the input. */
  readonly start: number;
}

interface ParseState {
  readonly text: string;
  readonly allow: number;
  readonly closed: ReadonlySet<string>;
  readonly pending: PendingInfo | undefined;
}

/**
 * @public (Experimental)
 * Parse a possibly incomplete JSON document. Drop-in for `partial-json`'s
 * `parse(jsonString, allowPartial)`.
 *
 * @throws {PartialJSON} the input is incomplete in a way `allow` forbids.
 * @throws {MalformedJSON} the input can never become valid JSON.
 */
export function parse(
  jsonString: string,
  allow: number = ALL,
  options: PartialJsonOptions = {},
): JsonValue {
  return parseWithStatus(jsonString, allow, options).value;
}

/** @public (Experimental) Alias of `parse`, as in `partial-json`. */
export const parseJSON = parse;

/**
 * @public (Experimental)
 * Like `parse()`, and also reports whether the root value is closed.
 */
export function parseWithStatus(
  jsonString: string,
  allow: number = ALL,
  options: PartialJsonOptions = {},
): PartialJsonResult {
  if (typeof jsonString !== "string") {
    throw new TypeError(`expecting str, got ${typeof jsonString}`);
  }
  if (!jsonString.trim()) {
    throw new PartialJSON("Unexpected end of input: the input is empty");
  }
  const stream = new PartialStream(allow, options);
  stream.feed(jsonString);
  return stream.result();
}

/**
 * @public (Experimental)
 * Create an incremental parser with the same `allow` semantics as `parse()`.
 */
export function createPartialJsonParser(
  allow: number = ALL,
  options: PartialJsonOptions = {},
): PartialJsonParser {
  const stream = new PartialStream(allow, options);
  return {
    push(chunk: string): PartialJsonResult | undefined {
      if (typeof chunk !== "string") {
        throw new TypeError(`expecting str, got ${typeof chunk}`);
      }
      stream.feed(chunk);
      try {
        return stream.result();
      } catch (e) {
        if (e instanceof PartialJSON) return undefined;
        throw e;
      }
    },
  };
}

class PartialStream {
  private readonly parser: IncrementalJsonParser;
  private readonly closed = new Set<string>();
  private text = "";
  private held = "";
  private complete = false;
  private failure: MalformedJSON | undefined;

  constructor(
    private readonly allow: number,
    options: PartialJsonOptions,
  ) {
    this.parser = createParser({
      limits: { ...options.limits, maxQueuedEvents: SLICE_CHARS + 1 },
      repairs: { rawControlCharacters: "reject", trailingData: "reject" },
    });
  }

  feed(chunk: string): void {
    if (this.failure) throw this.failure;
    let input = this.held + chunk;
    // Hold back a high surrogate until its low half arrives, so a pair is
    // never split across two pushes to the core parser.
    this.held = isHighSurrogate(input.charCodeAt(input.length - 1)) ? input.slice(-1) : "";
    if (this.held) input = input.slice(0, -1);
    try {
      for (let start = 0; start < input.length; ) {
        let end = Math.min(start + SLICE_CHARS, input.length);
        if (isHighSurrogate(input.charCodeAt(end - 1))) end++;
        this.pushSlice(input.slice(start, end));
        start = end;
      }
    } catch (e) {
      if (e instanceof MalformedJSON) this.failure = e;
      throw e;
    }
  }

  private pushSlice(slice: string): void {
    const result = this.parser.push(slice);
    this.text += slice;
    for (const event of this.parser.drainEvents()) {
      if (event.type === "container_closed") this.closed.add(event.path);
      else if (event.type === "diagnostic") throwIfMalformed(event.diagnostic);
    }
    if (result.syntax === "invalid") {
      throw new MalformedJSON("Invalid JSON", "E_INVALID", this.parser.snapshot().consumedBytes);
    }
    this.complete = result.syntax === "root_complete";
  }

  result(): PartialJsonResult {
    const snapshot = this.parser.snapshot();
    const token = snapshot.pending[0];
    const state: ParseState = {
      text: this.text,
      allow: this.allow,
      closed: this.closed,
      pending: token && describePending(this.text, snapshot.receivedBytes, token),
    };
    if (snapshot.stableValue !== undefined) {
      return { value: resolve(state, "", snapshot.stableValue), complete: this.complete };
    }
    if (state.pending) {
      return { value: pendingValue(state, state.pending, true), complete: false };
    }
    throw new PartialJSON("Unexpected end of input");
  }
}

function throwIfMalformed(diagnostic: {
  severity: string;
  code: string;
  message: string;
  byteOffset: number;
}): void {
  if (diagnostic.severity === "error" || diagnostic.severity === "fatal") {
    throw new MalformedJSON(
      `${diagnostic.message} (${diagnostic.code}) at byte ${diagnostic.byteOffset}`,
      diagnostic.code,
      diagnostic.byteOffset,
    );
  }
}

// The snapshot's pending token cannot be trusted to say whether a string is
// an object key: its type stays "object_key" for a value string right after
// an empty object, a key's \u escape is typed "unicode_escape", and a key's
// path is the previous member's path. The character before the token in the
// source decides it instead.
function describePending(text: string, totalBytes: number, token: PendingToken): PendingInfo {
  const start = charIndexOfByte(text, totalBytes, token.byteOffset);
  if (token.type === "number" || token.type === "literal") {
    return { token, role: "value", start };
  }
  let i = start - 1;
  while (i >= 0 && isJsonWhitespace(text.charCodeAt(i))) i--;
  const before = text[i];
  const role: PendingRole = before === "{" ? "key" : before === "," ? "after_comma" : "value";
  return { token, role, start };
}

function resolve(state: ParseState, pointer: string, value: JsonValue): JsonValue {
  if (value === null || typeof value !== "object") return value;
  const isArray = Array.isArray(value);
  const partialAllowed = (state.allow & (isArray ? ARR : OBJ)) !== 0;
  const isOpen = !state.closed.has(pointer);

  // The unfinished token, if any, belongs to the innermost open container.
  const owned = isOpen && state.pending !== undefined && !hasOpenChild(state, pointer, value) ? state.pending : undefined;
  const pendingHere =
    owned && (owned.role === "value" || (owned.role === "after_comma" && isArray)) ? owned : undefined;

  if (isArray) {
    const out: JsonValue[] = [];
    for (let i = 0; i < value.length; i++) {
      try {
        out.push(resolve(state, appendPointer(pointer, i), value[i] as JsonValue));
      } catch (e) {
        if (e instanceof PartialJSON && partialAllowed) return out;
        throw e;
      }
    }
    if (pendingHere) {
      try {
        out.push(pendingValue(state, pendingHere, false));
      } catch (e) {
        if (e instanceof PartialJSON && partialAllowed) return out;
        throw e;
      }
    }
    if (isOpen && !partialAllowed) throw new PartialJSON(`Expected ']' at ${pointer || "root"}`);
    return out;
  }

  const out: Record<string, JsonValue> = {};
  for (const key of Object.keys(value)) {
    try {
      setOwn(out, key, resolve(state, appendPointer(pointer, key), value[key] as JsonValue));
    } catch (e) {
      if (e instanceof PartialJSON && partialAllowed) return out;
      throw e;
    }
  }
  if (pendingHere) {
    try {
      setOwn(out, lastPointerToken(pendingHere.token.path), pendingValue(state, pendingHere, false));
    } catch (e) {
      if (e instanceof PartialJSON && partialAllowed) return out;
      throw e;
    }
  }
  if (isOpen && !partialAllowed) throw new PartialJSON(`Expected '}' at ${pointer || "root"}`);
  return out;
}

function hasOpenChild(state: ParseState, pointer: string, value: JsonValue[] | { [key: string]: JsonValue }): boolean {
  const keys: (string | number)[] = Array.isArray(value) ? value.map((_, i) => i) : Object.keys(value);
  return keys.some((key) => {
    const child = (value as Record<string | number, JsonValue>)[key];
    return child !== null && typeof child === "object" && !state.closed.has(appendPointer(pointer, key));
  });
}

function pendingValue(state: ParseState, pending: PendingInfo, atRoot: boolean): JsonValue {
  const token = pending.token;
  switch (token.type) {
    case "string":
    case "object_key":
      if (state.allow & STR) return token.buffered;
      throw new PartialJSON("Unterminated string literal");
    case "unicode_escape":
    case "surrogate":
      if (state.allow & STR) return partialStringFrom(state.text, pending.start);
      throw new PartialJSON("Unterminated string literal");
    case "number":
      return partialNumber(token.buffered, (state.allow & NUM) !== 0, atRoot);
    case "literal":
      return partialLiteral(token.buffered, state.allow);
  }
}

// A complete-looking number at the root is returned even without NUM, as
// `partial-json` does: there is no enclosing value to wait for.
function partialNumber(buffered: string, allowed: boolean, atRoot: boolean): number {
  if (NUMBER_RE.test(buffered) && (allowed || atRoot)) return Number(buffered);
  if (!allowed) throw new PartialJSON("Unterminated number literal");
  for (let end = buffered.length - 1; end > 0; end--) {
    const prefix = buffered.slice(0, end);
    if (NUMBER_RE.test(prefix)) return Number(prefix);
  }
  throw new PartialJSON("Unterminated number literal");
}

function partialLiteral(buffered: string, allow: number): true | false | null {
  const exact = LITERALS[buffered];
  if (exact !== undefined) return exact;
  if ("null".startsWith(buffered) && allow & NULL) return null;
  if ("true".startsWith(buffered) && allow & BOOL) return true;
  if ("false".startsWith(buffered) && allow & BOOL) return false;
  throw new PartialJSON(`Unterminated literal '${buffered}'`);
}

// The parser keeps only the escape digits while it waits for the rest of a
// \u escape, so the text decoded so far is rebuilt from the source: the
// string from its opening quote, minus the unfinished escape.
function partialStringFrom(text: string, quoteIndex: number): string {
  const raw = text.slice(quoteIndex);
  const decoded = JSON.parse(`${raw.slice(0, raw.lastIndexOf("\\"))}"`) as string;
  // A high surrogate still waiting for its low half is not a character yet.
  return isHighSurrogate(decoded.charCodeAt(decoded.length - 1)) ? decoded.slice(0, -1) : decoded;
}

// The pending token is at the end of the input, so walk back from the end
// instead of counting UTF-8 bytes from the start on every push.
function charIndexOfByte(text: string, totalBytes: number, byteOffset: number): number {
  let bytes = totalBytes;
  let i = text.length;
  while (bytes > byteOffset && i > 0) {
    const code = text.charCodeAt(i - 1);
    if (code >= 0xdc00 && code <= 0xdfff && i > 1 && isHighSurrogate(text.charCodeAt(i - 2))) {
      bytes -= 4;
      i -= 2;
    } else {
      bytes -= code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
      i -= 1;
    }
  }
  return i;
}

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

// Plain assignment of "__proto__" would replace the object's prototype
// instead of adding the key; JSON.parse adds it as an own property.
function setOwn(target: Record<string, JsonValue>, key: string, value: JsonValue): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function lastPointerToken(pointer: string): string {
  return pointer
    .slice(pointer.lastIndexOf("/") + 1)
    .replace(/~1/g, "/")
    .replace(/~0/g, "~");
}
