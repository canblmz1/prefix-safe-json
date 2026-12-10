import { bench, describe } from "vitest";
import { parse as referenceParse } from "partial-json";
import { createParser } from "../../src/parser.js";
import { createPartialJsonParser, parse as compatParse } from "../../src/partial-json.js";

// The pattern partial-json is used for: re-parse the whole buffer received
// so far on every chunk to render the current state of a streamed object.
const toolArguments = JSON.stringify({
  title: "Quarterly report",
  sections: Array.from({ length: 12 }, (_, i) => ({
    heading: `Section ${i + 1}`,
    body: "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(3),
    figures: [i, i * 2.5, -i],
    draft: i % 2 === 0,
  })),
});
const CHUNK = 24;
const buffers: string[] = [];
for (let end = CHUNK; end < toolArguments.length + CHUNK; end += CHUNK) {
  buffers.push(toolArguments.slice(0, end));
}

describe(`Re-parse the buffer on every chunk (${toolArguments.length} chars, ${buffers.length} chunks)`, () => {
  bench("partial-json parse()", () => {
    for (const buffer of buffers) referenceParse(buffer);
  });

  bench("prefix-safe-json/partial-json parse()", () => {
    for (const buffer of buffers) compatParse(buffer);
  });
});

describe(`Push each chunk to an incremental parser (${buffers.length} chunks)`, () => {
  bench("prefix-safe-json/partial-json createPartialJsonParser()", () => {
    const parser = createPartialJsonParser();
    for (let start = 0; start < toolArguments.length; start += CHUNK) {
      parser.push(toolArguments.slice(start, start + CHUNK));
    }
  });

  bench("prefix-safe-json createParser() + snapshot()", () => {
    const parser = createParser();
    for (let start = 0; start < toolArguments.length; start += CHUNK) {
      parser.push(toolArguments.slice(start, start + CHUNK));
      parser.drainEvents();
      parser.snapshot();
    }
  });
});
