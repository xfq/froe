import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { once } from "node:events";
import { OpenAIProvider } from "../src/openai-provider.js";
import { defaultConfig } from "../src/config.js";
import type { ModelEvent, ModelTurn } from "../src/types.js";
import type { ResponseInputItem } from "openai/resources/responses/responses";

test("the OpenAI adapter sends stateless function-call turns to a local server", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    const secondTurn = requests.length === 2;
    const payload = secondTurn
      ? responseWithMessage("done")
      : responseWithFunctionCall("finish", "call_finish", JSON.stringify({
        outcome: "blocked",
        summary: "No changes needed.",
        verification: [{ description: "Inspected the workspace", result: "passed" }],
      }));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const provider = new OpenAIProvider(defaultConfig, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });
    const tools = [{ name: "finish" as const, description: "Finish", parameters: { type: "object" } }];

    const first = await collect(provider.turn({ system: "test system", user: "inspect", tools }));
    assert.deepEqual(first[0], {
      type: "action",
      action: {
        callId: "call_finish",
        name: "finish",
        arguments: {
          outcome: "blocked",
          summary: "No changes needed.",
          verification: [{ description: "Inspected the workspace", result: "passed" }],
        },
      },
    });

    provider.recordActionResults([{ callId: "call_finish", name: "finish", ok: true, output: { outcome: "blocked" } }]);
    provider.selectModel("gpt-5.6-sol");
    const second = await collect(provider.turn({
      system: "test system",
      user: "Please check one more thing",
      tools,
    }));
    assert.deepEqual(second[0], { type: "text", text: "done" });
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.store, false);
    assert.equal(requests[0]?.parallel_tool_calls, false);
    assert.equal(requests[0]?.model, defaultConfig.model);
    assert.equal(requests[1]?.model, "gpt-5.6-sol");
    const history = requests[1]?.input;
    assert.equal(Array.isArray(history), true);
    const items = history as unknown[];
    assert.deepEqual(items[0], { role: "user", content: "inspect" });
    assert.equal((items[1] as Record<string, unknown>).type, "function_call");
    assert.equal((items[1] as Record<string, unknown>).call_id, "call_finish");
    assert.equal((items[2] as Record<string, unknown>).type, "function_call_output");
    assert.equal((items[2] as Record<string, unknown>).call_id, "call_finish");
    assert.equal((items[2] as Record<string, unknown>).output, JSON.stringify({ ok: true, output: { outcome: "blocked" } }));
    assert.deepEqual(items[3], { role: "user", content: "Please check one more thing" });
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter bounds continuation history after server-side compaction", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    const payload = requests.length === 1
      ? responseWithFunctionCall("finish", "first-finish", "{}")
      : requests.length === 2
        ? responseWithCompactionAndFunctionCall("finish", "second-finish", "{}")
        : responseWithMessage("done");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const provider = new OpenAIProvider(defaultConfig, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });
    const tools = [{ name: "finish" as const, description: "Finish", parameters: { type: "object" } }];

    await collect(provider.turn({ system: "test system", user: "first task", tools }));
    provider.recordActionResults([{ callId: "first-finish", name: "finish", ok: true, output: { outcome: "blocked" } }]);
    await collect(provider.turn({ system: "test system", user: "second task", tools }));
    provider.recordActionResults([{ callId: "second-finish", name: "finish", ok: true, output: { outcome: "blocked" } }]);
    await collect(provider.turn({ system: "test system", user: "third task", tools }));

    assert.deepEqual(requests[0]?.context_management, [{ type: "compaction", compact_threshold: 200_000 }]);
    assert.deepEqual(requests[2]?.input, [
      { type: "compaction", id: "cmp_1", encrypted_content: "opaque-state" },
      { type: "function_call", id: "fc_2", call_id: "second-finish", name: "finish", arguments: "{}", status: "completed" },
      { type: "function_call_output", call_id: "second-finish", output: JSON.stringify({ ok: true, output: { outcome: "blocked" } }) },
      { role: "user", content: "third task" },
    ]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter reports server-side compaction without exposing opaque state", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseWithCompactionAndFunctionCall("finish", "finish", "{}")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const provider = new OpenAIProvider(defaultConfig, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });

    const events = await collect(provider.turn({
      system: "test system",
      user: "inspect",
      tools: [{ name: "finish", description: "Finish", parameters: { type: "object" } }],
    }));
    const compaction = events.find((event) => event.type === "context_compacted");

    assert.deepEqual(compaction, {
      type: "context_compacted",
      previousItems: 1,
      retainedItems: 2,
      thresholdTokens: 200_000,
    });
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter uses the configured compaction threshold", async () => {
  let received: Record<string, unknown> | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    received = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseWithMessage("done")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const config = { ...defaultConfig, compactThresholdTokens: 40_000 };
    const provider = new OpenAIProvider(config, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });

    await collect(provider.turn({ system: "test system", user: "inspect", tools: [] }));

    assert.deepEqual(received?.context_management, [{ type: "compaction", compact_threshold: 40_000 }]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter can disable server-side compaction", async () => {
  let received: Record<string, unknown> | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    received = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseWithMessage("done")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const config = { ...defaultConfig, compactThresholdTokens: null };
    const provider = new OpenAIProvider(config, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });

    await collect(provider.turn({ system: "test system", user: "inspect", tools: [] }));

    assert.equal(received?.context_management, undefined);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter reads OPENAI_BASE_URL", async () => {
  const server = createServer((request, response) => {
    assert.equal(request.url, "/v1/responses");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseWithMessage("done")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const previous = process.env.OPENAI_BASE_URL;
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
    const provider = new OpenAIProvider(defaultConfig, { apiKey: "test-key" });
    const events = await collect(provider.turn({ system: "test system", user: "inspect", tools: [] }));
    assert.deepEqual(events[0], { type: "text", text: "done" });
  } finally {
    if (previous === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previous;
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter sends each attached image as input_image content", async () => {
  let received: Record<string, unknown> | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    received = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseWithMessage("done")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const provider = new OpenAIProvider(defaultConfig, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });

    await collect(provider.turn({
      system: "test system",
      user: "Inspect these screenshots",
      images: [
        { data: Uint8Array.of(1, 2, 3), mediaType: "image/png" },
        { data: Uint8Array.of(4, 5, 6), mediaType: "image/jpeg" },
      ],
      tools: [],
    }));

    const input = received?.input;
    assert.equal(Array.isArray(input), true);
    assert.deepEqual((input as Array<Record<string, unknown>>)[0], {
      role: "user",
      content: [
        { type: "input_text", text: "Inspect these screenshots" },
        { type: "input_image", detail: "auto", image_url: "data:image/png;base64,AQID" },
        { type: "input_image", detail: "auto", image_url: "data:image/jpeg;base64,BAUG" },
      ],
    });
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter enables the Responses image-generation tool and decodes its result", async () => {
  let received: Record<string, unknown> | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    received = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseWithImageGenerationCall("AQID")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const provider = new OpenAIProvider({
      ...defaultConfig,
      imageGeneration: { ...defaultConfig.imageGeneration, enabled: true, model: "gpt-image-1.5", size: "1536x1024", quality: "high", outputFormat: "webp" },
    }, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });

    const events = await collect(provider.turn({ system: "test system", user: "Create an image", tools: [] }));

    assert.deepEqual(received?.tools, [{
      type: "image_generation",
      model: "gpt-image-1.5",
      size: "1536x1024",
      quality: "high",
      background: "auto",
      output_format: "webp",
    }]);
    assert.deepEqual(events.find((event) => event.type === "image_generated"), {
      type: "image_generated",
      image: { data: Uint8Array.of(1, 2, 3), mediaType: "image/webp" },
    });
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter does not replay image-generation calls when Responses are not stored", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    requests.push(payload);
    const imageCall = Array.isArray(payload.input)
      ? payload.input.find((item): item is Record<string, unknown> => item !== null && typeof item === "object" && (item as Record<string, unknown>).type === "image_generation_call")
      : undefined;
    if (imageCall !== undefined) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({
        error: {
          message: `Item with id '${String(imageCall.id)}' not found. Items are not persisted when store is set to false. Try again with store set to true, or remove this item from your input.`,
        },
      }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(requests.length === 1
      ? responseWithImageGenerationCall("AQID", "ig_0e4cb28c9d68a685016a9cb00d9b4487d2b5271dc63ea716a8")
      : responseWithMessage("done")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const provider = new OpenAIProvider(defaultConfig, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });

    await collect(provider.turn({ system: "test system", user: "Create an image", tools: [] }));
    const events = await collect(provider.turn({ system: "test system", tools: [] }));

    assert.deepEqual(events[0], { type: "text", text: "done" });
    assert.equal(requests.length, 2);
    assert.equal((requests[1]?.input as Array<Record<string, unknown>>).some((item) => item.type === "image_generation_call"), false);

    const resumed = new OpenAIProvider(defaultConfig, {
      apiKey: "test-key",
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      history: [{
        type: "image_generation_call",
        id: "ig_0e4cb28c9d68a685016a9cb00d9b4487d2b5271dc63ea716a8",
        result: "AQID",
        status: "completed",
      }] as unknown as ResponseInputItem[],
    });
    await collect(resumed.turn({ system: "test system", user: "Continue", tools: [] }));

    assert.equal(requests.length, 3);
    assert.equal((requests[2]?.input as Array<Record<string, unknown>>).some((item) => item.type === "image_generation_call"), false);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter ignores unsolicited generated-image output when the tool is disabled", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseWithImageGenerationCall("AQID")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const provider = new OpenAIProvider({
      ...defaultConfig,
      imageGeneration: { ...defaultConfig.imageGeneration, enabled: false },
    }, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });

    const events = await collect(provider.turn({ system: "test system", user: "Inspect", tools: [] }));

    assert.equal(events.some((event) => event.type === "image_generated"), false);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter retries without image generation after a model rejects that tool", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    if (requests.length === 1) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({
        error: {
          message: "The image_generation tool is not supported by model legacy-model.",
          type: "invalid_request_error",
          code: "unsupported_tool",
        },
      }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseWithMessage("done")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const provider = new OpenAIProvider({ ...defaultConfig, model: "legacy-model" }, {
      apiKey: "test-key",
      baseURL: `http://127.0.0.1:${address.port}/v1`,
    });

    const events = await collect(provider.turn({ system: "test system", user: "Inspect", tools: [] }));

    assert.deepEqual(events[0], { type: "text", text: "done" });
    assert.equal(provider.imageGenerationAvailable(), false);
    assert.deepEqual((requests[0]?.tools as Array<Record<string, unknown>>)[0]?.type, "image_generation");
    assert.deepEqual(requests[1]?.tools, []);
    assert.match(requests[1]?.instructions as string, /Image generation is unavailable/);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter resumes from persisted continuation items", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseWithMessage("done")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const restored = [
      { role: "user", content: "Earlier task" },
      { type: "function_call_output", call_id: "earlier", output: JSON.stringify({ ok: true, output: { outcome: "blocked" } }) },
    ] as unknown as ResponseInputItem[];
    const provider = new OpenAIProvider(defaultConfig, {
      apiKey: "test-key",
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      history: restored,
    });

    await collect(provider.turn({ system: "test system", user: "Continue", tools: [] }));

    assert.deepEqual(requests[0]?.input, [...restored, { role: "user", content: "Continue" }]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("exported continuation history is JSON-safe and omits attached images", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    const payload = requests.length === 1
      ? responseWithFunctionCall("finish", "call_finish", "{}")
      : responseWithMessage("done");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const baseURL = `http://127.0.0.1:${address.port}/v1`;
    const provider = new OpenAIProvider(defaultConfig, { apiKey: "test-key", baseURL });
    await collect(provider.turn({
      system: "test system",
      user: "Inspect these screenshots",
      images: [{ data: Uint8Array.of(1, 2, 3), mediaType: "image/png" }],
      tools: [{ name: "finish", description: "Finish", parameters: { type: "object" } }],
    }));
    provider.recordActionResults([{ callId: "call_finish", name: "finish", ok: true, output: { outcome: "blocked" } }]);

    const exported = provider.exportHistory();
    const serialized = JSON.stringify(exported);
    assert.deepEqual(JSON.parse(serialized), exported);
    assert.doesNotMatch(serialized, /input_image|AQID/);
    assert.deepEqual(exported[0], { role: "user", content: [{ type: "input_text", text: "Inspect these screenshots" }] });
    assert.equal((exported[1] as Record<string, unknown>).type, "function_call");
    assert.equal((exported[2] as Record<string, unknown>).type, "function_call_output");

    const resumed = new OpenAIProvider(defaultConfig, {
      apiKey: "test-key",
      baseURL,
      history: exported as unknown as ResponseInputItem[],
    });
    await collect(resumed.turn({ system: "test system", user: "Continue", tools: [] }));
    assert.deepEqual(requests[1]?.input, [...exported, { role: "user", content: "Continue" }]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("exported continuation history omits generated-image calls", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseWithImageGenerationCall("AQID")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const provider = new OpenAIProvider({
      ...defaultConfig,
      imageGeneration: { ...defaultConfig.imageGeneration, enabled: true },
    }, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });

    await collect(provider.turn({ system: "test system", user: "Create an image", tools: [] }));

    const exported = provider.exportHistory();
    const serialized = JSON.stringify(exported);
    assert.doesNotMatch(serialized, /AQID/);
    assert.equal(exported.some((item) => (item as Record<string, unknown>).type === "image_generation_call"), false);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter rolls back continuation history when a request fails", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    if (requests.length === 1) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Bad request" } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseWithMessage("recovered")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const provider = new OpenAIProvider(defaultConfig, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });

    await assert.rejects(() => collect(provider.turn({ system: "test system", user: "failed turn", tools: [] })));
    assert.deepEqual(provider.exportHistory(), []);

    const events = await collect(provider.turn({ system: "test system", user: "next turn", tools: [] }));
    assert.deepEqual(events[0], { type: "text", text: "recovered" });
    assert.deepEqual(requests[1]?.input, [{ role: "user", content: "next turn" }]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the OpenAI adapter rolls back continuation history when event consumption aborts early", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseWithFunctionCall("read_file", "call_read", JSON.stringify({ path: "a.txt" }))));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const provider = new OpenAIProvider(defaultConfig, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });

    for await (const event of provider.turn({
      system: "test system",
      user: "abort mid-stream",
      tools: [{ name: "read_file", description: "Read", parameters: { type: "object" } }],
    })) {
      if (event.type === "action") break;
    }

    assert.deepEqual(provider.exportHistory(), []);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("resetContinuation drops the in-memory continuation history", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    const payload = requests.length === 1
      ? responseWithFunctionCall("finish", "call_finish", "{}")
      : responseWithMessage("done");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP server address");
    const provider = new OpenAIProvider(defaultConfig, { apiKey: "test-key", baseURL: `http://127.0.0.1:${address.port}/v1` });
    await collect(provider.turn({ system: "test system", user: "First task", tools: [] }));
    provider.recordActionResults([{ callId: "call_finish", name: "finish", ok: true, output: { outcome: "blocked" } }]);
    provider.resetContinuation();

    await collect(provider.turn({ system: "test system", user: "Fresh task", tools: [] }));

    assert.deepEqual(requests[1]?.input, [{ role: "user", content: "Fresh task" }]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

async function collect(events: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const collected: ModelEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

function responseWithFunctionCall(name: string, callId: string, arguments_: string): object {
  return {
    id: "resp_1",
    object: "response",
    created_at: 0,
    status: "completed",
    output: [{ type: "function_call", id: "fc_1", call_id: callId, name, arguments: arguments_, status: "completed" }],
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
  };
}

function responseWithCompactionAndFunctionCall(name: string, callId: string, arguments_: string): object {
  return {
    id: "resp_compacted",
    object: "response",
    created_at: 0,
    status: "completed",
    output: [
      { type: "compaction", id: "cmp_1", encrypted_content: "opaque-state" },
      { type: "function_call", id: "fc_2", call_id: callId, name, arguments: arguments_, status: "completed" },
    ],
    usage: { input_tokens: 200_001, output_tokens: 2, total_tokens: 200_003 },
  };
}

function responseWithMessage(text: string): object {
  return {
    id: "resp_2",
    object: "response",
    created_at: 0,
    status: "completed",
    output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }],
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
  };
}

function responseWithImageGenerationCall(result: string, id = "img_1"): object {
  return {
    id: "resp_image",
    object: "response",
    created_at: 0,
    status: "completed",
    output: [{ type: "image_generation_call", id, result, status: "completed", action: "generate", size: "1122x1402" }],
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
  };
}
