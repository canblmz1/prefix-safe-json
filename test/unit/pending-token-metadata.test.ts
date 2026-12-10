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
});
