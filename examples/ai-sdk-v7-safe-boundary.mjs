// Exact ai@7 lifecycle proof using its official MockLanguageModelV4 boundary.

import { jsonSchema, streamText } from "ai-v7";
import { MockLanguageModelV4 } from "ai-v7/test";
import { runLifecycleProof } from "./ai-sdk-lifecycle-proof.shared.mjs";

function createModel(parts) {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
    }),
  });
}

export default await runLifecycleProof({
  exactVersion: "ai@7.0.77",
  approvalTruth: "lock removes callbacks and needsApproval backstops execute",
  streamText,
  jsonSchema,
  createModel,
  makeFinishReason: (reason) => ({ unified: reason, raw: reason }),
});
