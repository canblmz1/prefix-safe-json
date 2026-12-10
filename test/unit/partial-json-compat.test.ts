import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as reference from "partial-json";
import {
  ALL,
  ARR,
  Allow,
  BOOL,
  MalformedJSON,
  NULL,
  NUM,
  OBJ,
  PartialJSON,
  STR,
  createPartialJsonParser,
  parse,
  parseJSON,
  parseWithStatus,
} from "../../src/partial-json.js";

const MASKS = [ALL, STR | OBJ, ARR | OBJ, ARR, OBJ | NUM, STR | ARR | NULL | BOOL, 0];

function prefixes(text: string): string[] {
  const out: string[] = [];
  for (let i = 1; i <= text.length; i++) out.push(text.slice(0, i));
  return out;
}

function endsInsideString(prefix: string): boolean {
  let inString = false;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i];
    if (inString && ch === "\\") i++;
    else if (ch === '"') inString = !inString;
  }
  return inString;
}

// Prefixes where partial-json is known to be wrong, so it cannot serve as
// the oracle: a number cut after `.`, `e`, `E`, `+` or `-` (partial-json
// drops the whole enclosing value or throws MalformedJSON), and a string cut
// right after the first half of an escaped surrogate pair (partial-json
// returns a lone surrogate), or one cut after whitespace inside a string
// (partial-json trims the whole input first, so it drops that whitespace).
function referenceIsReliable(prefix: string): boolean {
  const insideString = endsInsideString(prefix);
  if (!insideString && /[-+.eE]$/.test(prefix)) return false;
  if (insideString && /\s$/.test(prefix)) return false;
  if (/\\u[dD][89abAB][0-9a-fA-F]{2}$/.test(prefix)) return false;
  return !isHighSurrogate(prefix.charCodeAt(prefix.length - 1));
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error };
  }
}

const documents = fc
  .jsonValue({ maxDepth: 4 })
  .map((value) => JSON.stringify(value))
  .filter((text) => !text.includes('"__proto__"'));

describe("prefix-safe-json/partial-json", () => {
  it("exports the same Allow flags as partial-json", () => {
    expect({ ...Allow }).toEqual({ ...reference.Allow });
  });

  it("matches partial-json on every prefix of generated JSON, for every Allow mask", () => {
    fc.assert(
      fc.property(documents, (text) => {
        for (const prefix of prefixes(text)) {
          if (!referenceIsReliable(prefix)) continue;
          for (const mask of MASKS) {
            const expected = run(() => reference.parse(prefix, mask));
            const actual = run(() => parse(prefix, mask));
            if (expected.ok) {
              expect(actual, `${JSON.stringify(prefix)} mask=${mask}`).toEqual(expected);
            } else if (!actual.ok) {
              expect(actual.error).toBeInstanceOf(PartialJSON);
            }
          }
        }
      }),
      { numRuns: 80 },
    );
  }, 60_000);

  it("matches partial-json on prefixes of indented JSON", () => {
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 3 }), (value) => {
        const text = JSON.stringify(value, null, 2);
        if (text.includes('"__proto__"')) return;
        for (const prefix of prefixes(text)) {
          if (!referenceIsReliable(prefix) || !prefix.trim()) continue;
          expect(run(() => parse(prefix)), JSON.stringify(prefix)).toEqual(
            run(() => reference.parse(prefix)),
          );
        }
      }),
      { numRuns: 80 },
    );
  }, 60_000);

  it("never reports a valid prefix as malformed, and parses complete documents like JSON.parse", () => {
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 4 }), (value) => {
        const text = JSON.stringify(value);
        for (const prefix of prefixes(text)) {
          for (const mask of [ALL, 0]) {
            const outcome = run(() => parse(prefix, mask));
            if (!outcome.ok) expect(outcome.error).toBeInstanceOf(PartialJSON);
          }
        }
        const full = parseWithStatus(text);
        expect(full.value).toEqual(JSON.parse(text));
        const isBareNumberOrLiteral = typeof value === "number" || typeof value === "boolean" || value === null;
        expect(full.complete).toBe(!isBareNumberOrLiteral);
      }),
      { numRuns: 150 },
    );
  }, 60_000);

  it("returns the longest valid prefix of a partial number", () => {
    expect(parse("[12.")).toEqual([12]);
    expect(parse('{"key": 1.')).toEqual({ key: 1 });
    expect(parse("[1.5e+")).toEqual([1.5]);
    expect(parse("[-0.")).toEqual([-0]);
    expect(parse("12.")).toBe(12);
    expect(parse("[-")).toEqual([]);
    expect(() => parse("-")).toThrow(PartialJSON);
    expect(() => parse("12.", 0)).toThrow(PartialJSON);
    expect(parse("12", 0)).toBe(12);
    expect(parse("[12", ARR)).toEqual([]);
  });

  it("decodes partial strings, including ones cut inside an escape", () => {
    const B = "\\";
    expect(parse(`["a${B}nb`)).toEqual(["a\nb"]);
    expect(parse(`["a${B}`)).toEqual(["a"]);
    expect(parse(`["a${B}u00`)).toEqual(["a"]);
    expect(parse(`["a${B}u00e9b${B}u0`)).toEqual(["aéb"]);
    expect(parse(`["x${B}ud83d`)).toEqual(["x"]);
    expect(parse(`["x${B}ud83d${B}ude`)).toEqual(["x"]);
    expect(parse(`["x${B}ud83d${B}ude00`)).toEqual(["x\u{1f600}"]);
    expect(parse(`{"é": "ü${B}u00`)).toEqual({ "é": "ü" });
    expect(parse(`{"k${B}u00`)).toEqual({});
    expect(parse(`{"a": {}, "k${B}u00`)).toEqual({ a: {} });
    expect(parse(`[{}, "a`)).toEqual([{}, "a"]);
    expect(parse(`[{}, "a${B}u00`)).toEqual([{}, "a"]);
    expect(() => parse(`["a${B}u00`, ARR | NUM)).not.toThrow();
    expect(parse(`["a${B}u00`, ARR)).toEqual([]);
    expect(() => parse(`"a${B}u00`, OBJ)).toThrow(PartialJSON);
  });

  it("keeps surrogate pairs that straddle the internal chunk boundary", () => {
    const filler = "a".repeat(4093);
    const text = `["${filler}\u{1f600}tail"]`;
    expect(text.charCodeAt(4095)).toBeGreaterThanOrEqual(0xd800);
    expect(parse(text)).toEqual([`${filler}\u{1f600}tail`]);
  });

  it("parses documents with more events than the default event queue", () => {
    const value = Array.from({ length: 30_000 }, (_, i) => i);
    const text = JSON.stringify(value);
    expect(parse(text)).toEqual(value);
    expect(parse(text.slice(0, -1))).toEqual(value);
  });

  it("completes partial literals only when allowed", () => {
    expect(parse("[tr")).toEqual([true]);
    expect(parse("[f")).toEqual([false]);
    expect(parse("[nu")).toEqual([null]);
    expect(parse("[nu", ARR | BOOL)).toEqual([]);
    expect(parse("[tr", ARR | NULL)).toEqual([]);
    expect(parse("true", 0)).toBe(true);
    expect(() => parse("tr", 0)).toThrow(PartialJSON);
  });

  it("keeps __proto__ as an own key, as JSON.parse does", () => {
    for (const text of ['{"__proto__": {"x": 1}}', '{"__proto__": {"x": 1', '{"a": [{"__proto__": "p']) {
      const value = parse(text) as Record<string, unknown>;
      expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    }
    const value = parse('{"__proto__": {"x": 1}}') as Record<string, unknown>;
    expect(Object.keys(value)).toEqual(["__proto__"]);
    expect(value).toEqual(JSON.parse('{"__proto__": {"x": 1}}'));
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it("rejects input that partial-json silently accepts", () => {
    const accepted = ['{"a" 1}', "[1 2]", '{"a": 1} trailing', '{"a": 1, "a": 2}', "[NaN]", "[Infinity", "wrong", "{'a': 1}", '["a	b"]'];
    for (const text of accepted) {
      expect(() => parse(text), text).toThrow(MalformedJSON);
    }
    expect(() => reference.parse('{"a" 1}')).not.toThrow();
    expect(() => reference.parse("[1 2]")).not.toThrow();
  });

  // Reported in promplate/partial-json-parser-js#12 and still present in
  // partial-json 0.1.7: everything after an empty array written with a space
  // is dropped, from complete and valid JSON, without an error.
  it("keeps the members after an empty array written with whitespace", () => {
    const documents = [
      "[[ ],1]",
      '{"a":[ ],"b":1}',
      '[{"id":1,"arr":["hello"]},{"id":2,"arr":[ ],"more":"yaya"},{"id":3,"arr":["!"]}]',
      '{"a":[\n  ],"b":{ },"c":[ 1 ]}',
    ];
    for (const text of documents) {
      expect(parse(text), text).toEqual(JSON.parse(text));
      expect(parseWithStatus(text).complete).toBe(true);
    }
    expect(reference.parse("[[ ],1]")).toEqual([[]]);
  });

  it("rejects the malformed number from the same report instead of truncating", () => {
    expect(() => parse('{"v": [1.5, 2, .05, 7]}')).toThrow(MalformedJSON);
    expect(reference.parse('{"v": [1.5, 2, .05, 7]}')).toEqual({ v: [1.5, 2] });
  });

  it("reports the diagnostic code on MalformedJSON", () => {
    const error = run(() => parse('{"a": 1, "a": 2}'));
    expect(error.ok).toBe(false);
    if (!error.ok) {
      expect(error.error).toBeInstanceOf(MalformedJSON);
      expect((error.error as MalformedJSON).code).toBe("E_DUPLICATE_KEY");
    }
  });

  it("applies resource limits", () => {
    expect(() => parse("[[[[1]]]]", ALL, { limits: { maxDepth: 2 } })).toThrow(MalformedJSON);
    expect(parse("[[1]]", ALL, { limits: { maxDepth: 2 } })).toEqual([[1]]);
  });

  it("reports completion", () => {
    expect(parseWithStatus('{"a": [1, 2')).toEqual({ value: { a: [1, 2] }, complete: false });
    expect(parseWithStatus('{"a": [1, 2]}')).toEqual({ value: { a: [1, 2] }, complete: true });
    expect(parseWithStatus('"abc"').complete).toBe(true);
    expect(parseWithStatus("12").complete).toBe(false);
  });

  it("gives the same result incrementally as parse() on the buffer so far", () => {
    fc.assert(
      fc.property(
        fc.jsonValue({ maxDepth: 4, stringUnit: "binary" }).map((value) => JSON.stringify(value, null, 1)),
        fc.array(fc.integer({ min: 1, max: 9 }), { minLength: 1, maxLength: 20 }),
        fc.constantFrom(ALL, ARR | OBJ, STR | OBJ | ARR, 0),
        (text, sizes, mask) => {
          const parser = createPartialJsonParser(mask);
          let start = 0;
          for (let i = 0; start < text.length; i++) {
            const end = Math.min(text.length, start + (sizes[i % sizes.length] as number));
            const pushed = parser.push(text.slice(start, end));
            start = end;
            const buffer = text.slice(0, end);
            // The incremental parser holds back a trailing high surrogate.
            const visible = isHighSurrogate(buffer.charCodeAt(buffer.length - 1)) ? buffer.slice(0, -1) : buffer;
            const expected: Outcome = visible.trim() ? run(() => parseWithStatus(visible, mask)) : { ok: false, error: new PartialJSON() };
            expect(pushed).toEqual(expected.ok ? expected.value : undefined);
          }
        },
      ),
      { numRuns: 150 },
    );
  }, 60_000);

  it("keeps a surrogate pair split across two pushes", () => {
    const parser = createPartialJsonParser();
    expect(parser.push('["\ud83d')).toEqual({ value: [""], complete: false });
    expect(parser.push('\ude00!"]')).toEqual({ value: ["\u{1f600}!"], complete: true });
  });

  it("keeps failing after malformed input", () => {
    const parser = createPartialJsonParser();
    expect(parser.push("[1,")).toEqual({ value: [1], complete: false });
    expect(() => parser.push("]")).toThrow(MalformedJSON);
    expect(() => parser.push("2]")).toThrow(MalformedJSON);
    expect(() => parser.push(1 as unknown as string)).toThrow(TypeError);
  });

  it("returns undefined until there is a value to show", () => {
    const parser = createPartialJsonParser(ARR);
    expect(parser.push("  ")).toBeUndefined();
    expect(parser.push('{"a"')).toBeUndefined();
    expect(parser.push(': 1}')).toEqual({ value: { a: 1 }, complete: true });
  });

  it("validates its input like partial-json", () => {
    expect(() => parse(42 as unknown as string)).toThrow(TypeError);
    expect(() => parse("   ")).toThrow(PartialJSON);
    expect(parseJSON).toBe(parse);
  });
});
