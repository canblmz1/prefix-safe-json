import { describe, expect, it } from "vitest";
import { createParser } from "../../src/parser.js";

describe("pending token metadata", () => {
  it.each([
    { prefix: '[{}, "a', type: "string", path: "/1", suffix: '"]', complete: [{}, "a"] },
    { prefix: '{"a": 1, "k', type: "object_key", path: "", suffix: '":2}', complete: { a: 1, k: 2 } },
    { prefix: '{"outer":{"a":1,"k', type: "object_key", path: "/outer", suffix: '":2}}', complete: { outer: { a: 1, k: 2 } } },
    { prefix: '{"a":"v', type: "string", path: "/a", suffix: '"}', complete: { a: "v" } },
  ])("reports $type at $path for $prefix", ({ prefix, type, path, suffix, complete }) => {
    for (let split = 0; split <= prefix.length; split += 1) {
      const parser = createParser();
      parser.push(prefix.slice(0, split));
      parser.push(prefix.slice(split));
      expect(parser.snapshot().pending).toMatchObject([{ type, path }]);
      parser.push(suffix);
      const result = parser.finish({ reason: "complete" });
      expect(result.stableValue).toEqual(complete);
      expect(parser.snapshot().pending).toEqual([]);
    }
  });

  it("distinguishes unfinished \\u escape in object key from value string", () => {
    const parser = createParser();
    parser.push('{"k\\u00');
    expect(parser.snapshot().pending).toMatchObject([{ type: "unicode_escape", path: "", inKey: true }]);

    parser.push('41": 1, "v": "\\u00');
    expect(parser.snapshot().pending).toMatchObject([{ type: "unicode_escape", path: "/v" }]);
    expect(parser.snapshot().pending[0]?.inKey).toBeUndefined();

    parser.push('42"}');
    const result = parser.finish({ reason: "complete" });
    expect(result.stableValue).toEqual({ kA: 1, v: "B" });
    expect(parser.snapshot().pending).toEqual([]);

    const nested = createParser();
    nested.push('{"outer":{"k\\u00');
    expect(nested.snapshot().pending).toMatchObject([{ type: "unicode_escape", path: "/outer", inKey: true }]);
  });
});
