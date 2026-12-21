import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ActionRuntime, type ApprovalGate, type ApprovalRequest } from "../src/action-runtime.js";
import { CommandSandboxError, type CommandInvocation, type CommandSandbox, type SandboxedCommandResult, type SandboxException } from "../src/command-sandbox.js";
import { defaultConfig } from "../src/config.js";
import { runTask } from "../src/run.js";
import { ScriptedModel } from "../src/scripted-model.js";
import type { RunEvent } from "../src/types.js";

class Approval implements ApprovalGate {
  constructor(private readonly accepted: boolean) {}

  async request(_request: ApprovalRequest): Promise<boolean> {
    return this.accepted;
  }
}

class NoCommands implements CommandSandbox {
  async run(_command: CommandInvocation, _exceptions: SandboxException[] = []): Promise<SandboxedCommandResult> {
    throw new CommandSandboxError("command_start_failed", "No command expected in this test");
  }
}

async function runtime(root: string, accepted = true): Promise<ActionRuntime> {
  return ActionRuntime.create(root, defaultConfig, new Approval(accepted), new NoCommands());
}

test("a scripted model can patch, validate evidence, and complete a run", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  await writeFile(join(root, "greeting.ts"), "export const greeting = 'hi';\n");
  const model = new ScriptedModel([
    [{
      type: "action",
      action: {
        callId: "patch",
        name: "apply_patch",
        arguments: { changes: [{ path: "greeting.ts", oldText: "'hi'", newText: "'hello'" }] },
      },
    }],
    (turn) => {
      assert.equal(turn.actionResults?.[0]?.ok, true);
      return [{
        type: "action",
        action: {
          callId: "finish",
          name: "finish",
          arguments: {
            outcome: "completed",
            summary: "Updated the greeting.",
            verification: [{ description: "Reviewed the applied patch", result: "passed" }],
          },
        },
      }];
    },
  ]);
  const events: RunEvent[] = [];
  const outcome = await runTask({
    task: "Change the greeting",
    model,
    runtime: await runtime(root),
    instructions: [],
    modelName: "scripted",
    maxTurns: 4,
    emit: (event) => {
      events.push(event);
    },
  });

  assert.equal(outcome.status, "completed");
  assert.equal(await readFile(join(root, "greeting.ts"), "utf8"), "export const greeting = 'hello';\n");
  assert.equal(events.at(-1)?.type, "run_finished");
});

test("a run sends prompt images only with its first model turn", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  const image = { data: Uint8Array.of(1, 2, 3), mediaType: "image/png" as const };
  const model = new ScriptedModel([
    (turn) => {
      assert.deepEqual(turn.images, [image]);
      return [{
        type: "action",
        action: {
          callId: "read",
          name: "read_file",
          arguments: { path: "missing.txt" },
        },
      }];
    },
    (turn) => {
      assert.equal(turn.user, undefined);
      assert.equal(turn.images, undefined);
      return [{
        type: "action",
        action: {
          callId: "finish",
          name: "finish",
          arguments: {
            outcome: "completed",
            summary: "Checked the image.",
            verification: [{ description: "Test fixture", result: "passed" }],
          },
        },
      }];
    },
  ]);

  const outcome = await runTask({
    task: "Review the screenshot",
    images: [image],
    model,
    runtime: await runtime(root),
    instructions: [],
    modelName: "scripted",
    maxTurns: 2,
  });

  assert.equal(outcome.status, "completed");
});

test("a run persists generated images, reports safe metadata, and completes without another model turn", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  const model = new ScriptedModel([(turn) => {
    assert.match(turn.system, /Image generation is enabled/);
    return [{
      type: "image_generated",
      image: { data: Uint8Array.of(1, 2, 3), mediaType: "image/png" },
    }];
  }]);
  const events: RunEvent[] = [];

  const outcome = await runTask({
    task: "Create a logo image",
    model,
    runtime: await runtime(root),
    instructions: [],
    modelName: "scripted",
    imageGenerationEnabled: true,
    maxTurns: 1,
    emit: (event) => {
      events.push(event);
    },
  });

  assert.equal(outcome.status, "completed");
  assert.equal(outcome.summary, "Generated and saved the requested image.");
  assert.deepEqual(outcome.verification, [{ description: "Generated image was saved under generated-images/.", result: "passed" }]);
  assert.equal(outcome.turns, 1);
  const generated = events.find((event) => event.type === "image_generated");
  assert.notEqual(generated, undefined);
  if (generated === undefined || generated.type !== "image_generated") throw new Error("Expected a generated-image event");
  assert.match(generated.path, /^generated-images\/froe-[0-9a-f-]+\.png$/);
  assert.equal(generated.mediaType, "image/png");
  assert.equal(generated.bytes, 3);
  assert.deepEqual(await readFile(join(root, generated.path)), Buffer.from([1, 2, 3]));
});

test("a run emits context compaction metadata from the model provider", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  const model = new ScriptedModel([[
    { type: "context_compacted", previousItems: 120, retainedItems: 3, thresholdTokens: 200_000 },
    {
      type: "action",
      action: {
        callId: "finish",
        name: "finish",
        arguments: {
          outcome: "completed",
          summary: "Finished after compacting context.",
          verification: [{ description: "Test fixture", result: "passed" }],
        },
      },
    },
  ]]);
  const events: RunEvent[] = [];

  await runTask({
    task: "Complete a long task",
    model,
    runtime: await runtime(root),
    instructions: [],
    modelName: "scripted",
    maxTurns: 1,
    emit: (event) => {
      events.push(event);
    },
  });
  const compaction = events.find((event) => event.type === "context_compacted");

  assert.deepEqual(compaction, {
    type: "context_compacted",
    previousItems: 120,
    retainedItems: 3,
    thresholdTokens: 200_000,
  });
});

test("a run tells the model about additional authorized directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  const additionalDirectory = await realpath(await mkdtemp(join(tmpdir(), "froe-run-additional-")));
  const model = new ScriptedModel([(turn) => {
    assert.ok(turn.system.includes(`- ${additionalDirectory}`));
    return [{
      type: "action",
      action: {
        callId: "finish",
        name: "finish",
        arguments: {
          outcome: "completed",
          summary: "Confirmed the authorized directory.",
          verification: [{ description: "Prompt listed the directory", result: "passed" }],
        },
      },
    }];
  }]);

  const outcome = await runTask({
    task: "Inspect the additional directory",
    model,
    runtime: await ActionRuntime.create(root, defaultConfig, new Approval(true), new NoCommands(), {}, [additionalDirectory]),
    instructions: [],
    modelName: "scripted",
    maxTurns: 1,
  });

  assert.equal(outcome.status, "completed");
});

test("the /init task is handled as a conversation slash command", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  const model = new ScriptedModel([(turn) => {
    assert.equal(turn.user, "/init");
    assert.ok(turn.system.includes("`/init`"));
    assert.match(turn.system, /do not modify it/);
    return [{
      type: "action",
      action: {
        callId: "finish",
        name: "finish",
        arguments: {
          outcome: "completed",
          summary: "Generated the starter instructions.",
          verification: [{ description: "Read AGENTS.md", result: "passed" }],
        },
      },
    }];
  }]);

  const outcome = await runTask({
    task: "/init",
    model,
    runtime: await runtime(root),
    instructions: [],
    modelName: "scripted",
    maxTurns: 1,
  });

  assert.equal(outcome.status, "completed");
});

test("a denied destructive action is returned to the model and can end blocked", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  await writeFile(join(root, "obsolete.txt"), "remove me");
  const model = new ScriptedModel([
    [{
      type: "action",
      action: {
        callId: "delete",
        name: "apply_patch",
        arguments: { changes: [{ path: "obsolete.txt", oldText: "remove me", newText: null }] },
      },
    }],
    (turn) => {
      assert.equal(turn.actionResults?.[0]?.ok, false);
      return [{
        type: "action",
        action: {
          callId: "finish",
          name: "finish",
          arguments: {
            outcome: "blocked",
            summary: "Deletion was not approved.",
            verification: [{ description: "Deletion requires approval", result: "not_run" }],
          },
        },
      }];
    },
  ]);

  const outcome = await runTask({
    task: "Delete the obsolete file",
    model,
    runtime: await runtime(root, false),
    instructions: [],
    modelName: "scripted",
    maxTurns: 4,
  });

  assert.equal(outcome.status, "blocked");
  assert.equal(await readFile(join(root, "obsolete.txt"), "utf8"), "remove me");
});

test("a completed finish cannot hide a failed verification", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  const model = new ScriptedModel([[{
    type: "action",
    action: {
      callId: "finish",
      name: "finish",
      arguments: {
        outcome: "completed",
        summary: "Claimed completion.",
        verification: [{ description: "Tests", result: "failed" }],
      },
    },
  }]]);
  const outcome = await runTask({
    task: "Do nothing",
    model,
    runtime: await runtime(root),
    instructions: [],
    modelName: "scripted",
    maxTurns: 1,
  });
  assert.equal(outcome.status, "blocked");
});

test("a run records synthetic results for all actions when finish is mixed with other actions", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  const recorded: Array<{ callId: string; name: string; ok: boolean }> = [];
  const baseModel = new ScriptedModel([[
    {
      type: "action",
      action: { callId: "call_read", name: "read_file", arguments: { path: "missing.txt" } },
    },
    {
      type: "action",
      action: {
        callId: "call_finish",
        name: "finish",
        arguments: {
          outcome: "completed",
          summary: "Done.",
          verification: [{ description: "Checked", result: "passed" }],
        },
      },
    },
  ]]);
  const model = {
    name: baseModel.name,
    turn: baseModel.turn.bind(baseModel),
    recordActionResults(results: Array<{ callId: string; name: string; ok: boolean; output: unknown }>): void {
      for (const result of results) recorded.push({ callId: result.callId, name: result.name, ok: result.ok });
      baseModel.recordActionResults(results as never);
    },
  };

  const outcome = await runTask({
    task: "Mix finish with read",
    model,
    runtime: await runtime(root),
    instructions: [],
    modelName: "scripted",
    maxTurns: 2,
  });

  assert.equal(outcome.status, "blocked");
  assert.deepEqual(recorded, [
    { callId: "call_read", name: "read_file", ok: false },
    { callId: "call_finish", name: "finish", ok: false },
  ]);
});

test("a run records synthetic results for remaining actions when cancelled mid-batch", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  await writeFile(join(root, "a.txt"), "hello\n");
  const controller = new AbortController();
  const recorded: Array<{ callId: string; name: string; ok: boolean }> = [];
  const baseModel = new ScriptedModel([[
    {
      type: "action",
      action: { callId: "call_1", name: "read_file", arguments: { path: "a.txt" } },
    },
    {
      type: "action",
      action: { callId: "call_2", name: "read_file", arguments: { path: "a.txt" } },
    },
  ]]);
  const model = {
    name: baseModel.name,
    turn: baseModel.turn.bind(baseModel),
    recordActionResults(results: Array<{ callId: string; name: string; ok: boolean; output: unknown }>): void {
      for (const result of results) recorded.push({ callId: result.callId, name: result.name, ok: result.ok });
      baseModel.recordActionResults(results as never);
    },
  };

  const outcome = await runTask({
    task: "Read twice then cancel",
    model,
    runtime: await runtime(root),
    instructions: [],
    modelName: "scripted",
    maxTurns: 2,
    signal: controller.signal,
    emit: (event) => {
      if (event.type === "action_result" && event.result.callId === "call_1") {
        controller.abort();
        throw new Error("Run cancelled");
      }
    },
  });

  assert.equal(outcome.status, "cancelled");
  assert.deepEqual(recorded, [
    { callId: "call_1", name: "read_file", ok: true },
    { callId: "call_2", name: "read_file", ok: false },
  ]);
});

test("a cancelled run does not execute remaining actions in the same batch", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  const target = join(root, "a.txt");
  await writeFile(target, "hello\n");
  const controller = new AbortController();
  const recorded: Array<{ callId: string; name: string; ok: boolean; code: unknown }> = [];
  const baseModel = new ScriptedModel([[
    {
      type: "action",
      action: { callId: "call_1", name: "read_file", arguments: { path: "a.txt" } },
    },
    {
      type: "action",
      action: {
        callId: "call_2",
        name: "apply_patch",
        arguments: { changes: [{ path: "a.txt", oldText: "hello", newText: "changed" }] },
      },
    },
  ]]);
  const model = {
    name: baseModel.name,
    turn: baseModel.turn.bind(baseModel),
    recordActionResults(results: Array<{ callId: string; name: string; ok: boolean; output: unknown }>): void {
      for (const result of results) {
        const output = result.output as { code?: unknown } | null;
        recorded.push({ callId: result.callId, name: result.name, ok: result.ok, code: output?.code });
      }
      baseModel.recordActionResults(results as never);
    },
  };

  const outcome = await runTask({
    task: "Read then patch after cancellation",
    model,
    runtime: await runtime(root),
    instructions: [],
    modelName: "scripted",
    maxTurns: 2,
    signal: controller.signal,
    emit: (event) => {
      if (event.type === "action_result" && event.result.callId === "call_1") controller.abort();
    },
  });

  assert.equal(outcome.status, "cancelled");
  assert.equal(await readFile(target, "utf8"), "hello\n");
  assert.deepEqual(recorded, [
    { callId: "call_1", name: "read_file", ok: true, code: undefined },
    { callId: "call_2", name: "apply_patch", ok: false, code: "cancelled" },
  ]);
});

test("cancellation during the final allowed turn reports cancelled instead of max turns", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  await writeFile(join(root, "a.txt"), "hello\n");
  const controller = new AbortController();
  const model = new ScriptedModel([[
    { type: "action", action: { callId: "call_1", name: "read_file", arguments: { path: "a.txt" } } },
  ]]);

  const outcome = await runTask({
    task: "Read on the last allowed turn",
    model,
    runtime: await runtime(root),
    instructions: [],
    modelName: "scripted",
    maxTurns: 1,
    signal: controller.signal,
    emit: (event) => {
      if (event.type === "action_result" && event.result.callId === "call_1") controller.abort();
    },
  });

  assert.equal(outcome.status, "cancelled");
  assert.match(outcome.summary, /cancelled/i);
});

test("cancelling an executing command returns a cancelled result and skips later actions", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  const target = join(root, "a.txt");
  await writeFile(target, "hello\n");
  const controller = new AbortController();
  const commandSandbox: CommandSandbox = {
    async run(_command: CommandInvocation): Promise<SandboxedCommandResult> {
      controller.abort();
      return { exitCode: null, signal: "SIGTERM", timedOut: false, output: "", truncated: false };
    },
  };
  const recorded: Array<{ callId: string; name: string; ok: boolean; code: unknown }> = [];
  const baseModel = new ScriptedModel([[
    {
      type: "action",
      action: { callId: "call_1", name: "run_command", arguments: { executable: "node", args: ["-e", "0"] } },
    },
    {
      type: "action",
      action: {
        callId: "call_2",
        name: "apply_patch",
        arguments: { changes: [{ path: "a.txt", oldText: "hello", newText: "changed" }] },
      },
    },
  ]]);
  const model = {
    name: baseModel.name,
    turn: baseModel.turn.bind(baseModel),
    recordActionResults(results: Array<{ callId: string; name: string; ok: boolean; output: unknown }>): void {
      for (const result of results) {
        const output = result.output as { code?: unknown } | null;
        recorded.push({ callId: result.callId, name: result.name, ok: result.ok, code: output?.code });
      }
      baseModel.recordActionResults(results as never);
    },
  };
  const instance = await ActionRuntime.create(root, defaultConfig, new Approval(true), commandSandbox);

  const outcome = await runTask({
    task: "Run then cancel",
    model,
    runtime: instance,
    instructions: [],
    modelName: "scripted",
    maxTurns: 2,
    signal: controller.signal,
  });

  assert.equal(outcome.status, "cancelled");
  assert.equal(await readFile(target, "utf8"), "hello\n");
  assert.deepEqual(recorded, [
    { callId: "call_1", name: "run_command", ok: false, code: "cancelled" },
    { callId: "call_2", name: "apply_patch", ok: false, code: "cancelled" },
  ]);
});

test("a run formats agent skills into the system prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  const model = new ScriptedModel([(turn) => {
    assert.match(turn.system, /Available agent skills:/);
    assert.match(turn.system, /- demo-skill: A helpful demo skill/);
    assert.match(turn.system, /read its `SKILL.md` using `read_file`/);
    return [{
      type: "action",
      action: {
        callId: "finish",
        name: "finish",
        arguments: {
          outcome: "completed",
          summary: "Inspected skills.",
          verification: [{ description: "Skills prompt check", result: "passed" }],
        },
      },
    }];
  }]);

  const outcome = await runTask({
    task: "Check skills",
    model,
    runtime: await runtime(root),
    instructions: [],
    skills: [
      {
        name: "demo-skill",
        description: "A helpful demo skill.",
        path: ".agents/skills/demo-skill/SKILL.md",
        directory: join(root, ".agents/skills/demo-skill"),
        scope: "workspace",
      },
    ],
    modelName: "scripted",
    maxTurns: 1,
  });

  assert.equal(outcome.status, "completed");
});

test("a run appends user-configured instructions to the system prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "froe-run-"));
  const model = new ScriptedModel([(turn) => {
    assert.match(turn.system, /The user's explicit task outranks user-configured instructions, which outrank recognized project instructions\./);
    assert.ok(turn.system.indexOf("User-configured instructions:") > turn.system.indexOf("Recognized project instructions"));
    assert.match(turn.system, /- Prefer the smallest change that satisfies the task\./);
    assert.match(turn.system, /- Run the project's validation commands before finishing\./);
    return [{
      type: "action",
      action: {
        callId: "finish",
        name: "finish",
        arguments: {
          outcome: "completed",
          summary: "Inspected the system prompt.",
          verification: [{ description: "Prompt contents check", result: "passed" }],
        },
      },
    }];
  }]);

  const outcome = await runTask({
    task: "Check the system prompt",
    model,
    runtime: await runtime(root),
    instructions: [{ scope: ".", source: "AGENTS.md", content: "Project-owned guidance." }],
    extraInstructions: [
      "Prefer the smallest change that satisfies the task.",
      "Run the project's validation commands before finishing.",
    ],
    modelName: "scripted",
    maxTurns: 1,
  });

  assert.equal(outcome.status, "completed");
});

test("an already cancelled run never starts a model turn", async (t) => {
  const model = new ScriptedModel([]);
  const turn = t.mock.method(model, "turn");
  const outcome = await runTask({
    task: "Already cancelled",
    model,
    runtime: await runtime(await mkdtemp(join(tmpdir(), "froe-run-"))),
    instructions: [],
    modelName: model.name,
    maxTurns: 1,
    signal: AbortSignal.abort(),
  });

  assert.equal(outcome.status, "cancelled");
  assert.equal(turn.mock.callCount(), 0);
});

for (const committed of [false, true]) {
  test(`cancellation after an action request ${committed ? "pairs a committed call with a cancelled result" : "leaves no results for a rolled-back turn"}`, async (t) => {
    const controller = new AbortController();
    const model = new ScriptedModel([[
      { type: "action", action: { callId: "read", name: "read_file", arguments: { path: "a.txt" } } },
      committed ? { type: "completed" } : { type: "text", text: "Still generating" },
    ]]);
    const record = t.mock.method(model, "recordActionResults");
    const instance = await runtime(await mkdtemp(join(tmpdir(), "froe-run-")));
    const execute = t.mock.method(instance, "execute");
    const outcome = await runTask({
      task: "Read once",
      model,
      runtime: instance,
      instructions: [],
      modelName: model.name,
      maxTurns: 1,
      signal: controller.signal,
      emit(event) {
        if (event.type === "action_requested") controller.abort();
      },
    });

    assert.equal(outcome.status, "cancelled");
    assert.equal(execute.mock.callCount(), 0);
    const results = record.mock.calls.flatMap((call) => call.arguments[0]);
    assert.deepEqual(results.map(({ callId, ok, output }) => ({ callId, ok, code: (output as { code: string }).code })),
      committed ? [{ callId: "read", ok: false, code: "cancelled" }] : []);
  });
}
