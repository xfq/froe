import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ActionRuntime, type ApprovalGate, type ApprovalRequest } from "../src/action-runtime.js";
import { CommandSandboxError, type CommandInvocation, type CommandSandbox, type SandboxedCommandResult, type SandboxException } from "../src/command-sandbox.js";
import { defaultConfig, loadConfig } from "../src/config.js";
import type { WebSearch, WebSearchRequest } from "../src/tavily-web-search.js";
import type { ActionRequest, ActionResult } from "../src/types.js";

class FixedApproval implements ApprovalGate {
  readonly requests: ApprovalRequest[] = [];

  constructor(private readonly value: boolean) {}

  async request(request: ApprovalRequest): Promise<boolean> {
    this.requests.push(request);
    return this.value;
  }
}

class FallbackCommandSandbox implements CommandSandbox {
  async run(_command: CommandInvocation, _exceptions: SandboxException[] = []): Promise<SandboxedCommandResult> {
    throw new CommandSandboxError("command_start_failed", "No test command configured");
  }
}

class RecordingWebSearch implements WebSearch {
  readonly isConfigured = true;
  readonly requests: WebSearchRequest[] = [];

  async search(request: WebSearchRequest) {
    this.requests.push(request);
    return { query: request.query, results: [{ title: "Example", url: "https://example.test", content: "Result" }] };
  }
}

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "froe-test-"));
}

async function runtime(root: string, approval = true, commandSandbox: CommandSandbox = new FallbackCommandSandbox()): Promise<ActionRuntime> {
  return ActionRuntime.create(root, defaultConfig, new FixedApproval(approval), commandSandbox);
}

async function runtimeWithReadBytes(root: string, readBytes: number): Promise<ActionRuntime> {
  const config = { ...defaultConfig, limits: { ...defaultConfig.limits, readBytes } };
  return ActionRuntime.create(root, config, new FixedApproval(true), new FallbackCommandSandbox());
}

function action(name: string, arguments_: unknown): ActionRequest {
  return { callId: "call_1", name, arguments: arguments_ };
}

function output(result: ActionResult): Record<string, unknown> {
  assert.equal(result.ok, true, JSON.stringify(result.output));
  assert.equal(typeof result.output, "object");
  assert.notEqual(result.output, null);
  assert.equal(Array.isArray(result.output), false);
  return result.output as Record<string, unknown>;
}

test("one batch may change the same file more than once, in order", async () => {
  const root = await workspace();
  const target = join(root, "sample.txt");
  await writeFile(target, "first\nsecond\nthird\n");
  const result = await (await runtime(root)).execute(action("apply_patch", {
    changes: [
      { path: "sample.txt", oldText: "first\n", newText: "FIRST\n" },
      { path: "sample.txt", oldText: "third", newText: "THIRD" },
      { path: "sample.txt", oldText: "FIRST\nsecond", newText: "FIRST\nsecond-updated" },
    ],
  }));

  assert.deepEqual(output(result).changed, [{ path: "sample.txt", operation: "replaced" }]);
  assert.equal(await readFile(target, "utf8"), "FIRST\nsecond-updated\nTHIRD\n");
});

test("replacement text is inserted literally, including dollar-sign sequences", async () => {
  const root = await workspace();
  const target = join(root, "script.sh");
  const replacement = 'echo "$& $` $1 $$ ${HOME}" || echo $\'single\'';
  await writeFile(target, "placeholder\n");
  const result = await (await runtime(root)).execute(action("apply_patch", {
    changes: [{ path: "script.sh", oldText: "placeholder", newText: replacement }],
  }));

  assert.deepEqual(output(result).changed, [{ path: "script.sh", operation: "replaced" }]);
  assert.equal(await readFile(target, "utf8"), `${replacement}\n`);
});

test("patches accept empty replacement text and can create empty files", async () => {
  const root = await workspace();
  await writeFile(join(root, "partial.txt"), "keep remove keep");
  await writeFile(join(root, "cleared.txt"), "remove all");
  const result = await (await runtime(root)).execute(action("apply_patch", {
    changes: [
      { path: "empty.txt", oldText: null, newText: "" },
      { path: "partial.txt", oldText: "remove ", newText: "" },
      { path: "cleared.txt", oldText: "remove all", newText: "" },
    ],
  }));

  assert.deepEqual(output(result).changed, [
    { path: "empty.txt", operation: "created" },
    { path: "partial.txt", operation: "replaced" },
    { path: "cleared.txt", operation: "replaced" },
  ]);
  assert.equal(await readFile(join(root, "empty.txt"), "utf8"), "");
  assert.equal(await readFile(join(root, "partial.txt"), "utf8"), "keep keep");
  assert.equal(await readFile(join(root, "cleared.txt"), "utf8"), "");
});

test("an empty oldText can fill an existing or newly created empty file", async () => {
  const root = await workspace();
  await writeFile(join(root, "existing.txt"), "");
  const result = await (await runtime(root)).execute(action("apply_patch", {
    changes: [
      { path: "existing.txt", oldText: "", newText: "filled\n" },
      { path: "created.txt", oldText: null, newText: "" },
      { path: "created.txt", oldText: "", newText: "filled\n" },
    ],
  }));

  assert.deepEqual(output(result).changed, [
    { path: "existing.txt", operation: "replaced" },
    { path: "created.txt", operation: "created" },
  ]);
  assert.equal(await readFile(join(root, "existing.txt"), "utf8"), "filled\n");
  assert.equal(await readFile(join(root, "created.txt"), "utf8"), "filled\n");
});

test("an empty oldText cannot anchor a patch in non-empty text", async () => {
  const root = await workspace();
  const target = join(root, "sample.txt");
  await writeFile(target, "abc");
  const result = await (await runtime(root)).execute(action("apply_patch", {
    changes: [{ path: "sample.txt", oldText: "", newText: "inserted" }],
  }));

  assert.equal(result.ok, false);
  assert.deepEqual(result.output, {
    code: "patch_mismatch",
    message: "sample.txt oldText must occur exactly once in the file's current contents; found 4",
  });
  assert.equal(await readFile(target, "utf8"), "abc");
});

test("deleting an empty file still requires destructive approval", async () => {
  const root = await workspace();
  const target = join(root, "empty.txt");
  await writeFile(target, "");
  const approval = new FixedApproval(false);
  const instance = await ActionRuntime.create(root, defaultConfig, approval, new FallbackCommandSandbox());
  const result = await instance.execute(action("apply_patch", {
    changes: [{ path: "empty.txt", oldText: "", newText: null }],
  }));

  assert.equal(result.ok, false);
  assert.deepEqual(result.output, {
    code: "approval_denied",
    message: "Approval was denied: Deleting a workspace file requires approval.",
  });
  assert.equal(approval.requests.length, 1);
  assert.equal(approval.requests[0]?.destructive, true);
  assert.equal(await readFile(target, "utf8"), "");
});

test("UTF-8 replacement characters remain readable, searchable, and patchable with BOM and CRLF preserved", async () => {
  const root = await workspace();
  const target = join(root, "unicode.txt");
  const content = "\uFEFFbefore \uFFFD\r\nsecond\r\n";
  await writeFile(target, content);
  const instance = await runtime(root);

  const read = await instance.execute(action("read_file", { path: "unicode.txt" }));
  assert.equal(output(read).text, content);

  const search = await instance.execute(action("search", { query: "\uFFFD" }));
  assert.deepEqual(output(search).results, [{ path: "unicode.txt", line: 1, text: "\uFEFFbefore \uFFFD" }]);

  const patch = await instance.execute(action("apply_patch", {
    changes: [{ path: "unicode.txt", oldText: "before \uFFFD", newText: "after \uFFFD" }],
  }));
  assert.deepEqual(output(patch).changed, [{ path: "unicode.txt", operation: "replaced" }]);
  assert.deepEqual(await readFile(target), Buffer.from("\uFEFFafter \uFFFD\r\nsecond\r\n"));
});

test("file actions still reject malformed UTF-8 and NUL-bearing binary data", async () => {
  const root = await workspace();
  const instance = await runtime(root);
  const fixtures = [
    { name: "invalid.txt", bytes: Buffer.from([0xc3, 0x28]), code: "non_utf8" },
    { name: "truncated.txt", bytes: Buffer.from([0xe2, 0x82]), code: "non_utf8" },
    { name: "binary.txt", bytes: Buffer.from([0x61, 0x00, 0x62]), code: "binary_file" },
  ];

  for (const fixture of fixtures) {
    const target = join(root, fixture.name);
    await writeFile(target, fixture.bytes);
    const read = await instance.execute(action("read_file", { path: fixture.name }));
    assert.equal(read.ok, false);
    assert.equal((read.output as Record<string, unknown>).code, fixture.code);

    const patch = await instance.execute(action("apply_patch", {
      changes: [{ path: fixture.name, oldText: "a", newText: "changed" }],
    }));
    assert.equal(patch.ok, false);
    assert.equal((patch.output as Record<string, unknown>).code, fixture.code);
    assert.deepEqual(await readFile(target), fixture.bytes);
  }
});

test("a line longer than the read budget returns a non-empty prefix the caller can advance past", async () => {
  const root = await workspace();
  const longLine = "x".repeat(200 * 1024);
  await writeFile(join(root, "bundle.js"), `${longLine}\ntail`);
  const instance = await runtime(root);

  const value = output(await instance.execute(action("read_file", { path: "bundle.js" })));
  const text = value.text as string;
  assert.equal(value.startLine, 1);
  assert.equal(value.endLine, 1);
  assert.equal(value.lineTruncated, true);
  assert.equal(value.truncated, true);
  assert.ok(text.length > 0);
  assert.ok(Buffer.byteLength(text) <= defaultConfig.limits.readBytes);
  assert.ok(longLine.startsWith(text));

  const next = await instance.execute(action("read_file", { path: "bundle.js", startLine: 2 }));
  assert.equal(output(next).text, "tail");
});

test("a clipped line ends on a code-point boundary within the byte budget", async () => {
  const root = await workspace();
  await writeFile(join(root, "unicode.txt"), "ab中文cd\n");
  const instance = await runtimeWithReadBytes(root, 7);

  const value = output(await instance.execute(action("read_file", { path: "unicode.txt" })));
  assert.equal(value.text, "ab中");
  assert.equal(value.lineTruncated, true);
  assert.ok(Buffer.byteLength(value.text as string) <= 7);
});

test("a read budget below one code point still reports a coherent line range", async () => {
  const root = await workspace();
  await writeFile(join(root, "unicode.txt"), "中\n");
  const instance = await runtimeWithReadBytes(root, 1);

  const value = output(await instance.execute(action("read_file", { path: "unicode.txt" })));
  assert.equal(value.text, "");
  assert.equal(value.startLine, 1);
  assert.equal(value.endLine, 1);
  assert.equal(value.lineTruncated, true);
});

test("patch preflight leaves a file untouched when a later change to it does not match", async () => {
  const root = await workspace();
  const target = join(root, "sample.txt");
  await writeFile(target, "first\nsecond\n");
  const result = await (await runtime(root)).execute(action("apply_patch", {
    changes: [
      { path: "sample.txt", oldText: "first", newText: "changed" },
      { path: "sample.txt", oldText: "missing", newText: "ignored" },
    ],
  }));

  assert.equal(result.ok, false);
  assert.deepEqual(result.output, {
    code: "patch_mismatch",
    message: "sample.txt oldText must occur exactly once in the file's current contents; found 0",
  });
  assert.equal(await readFile(target, "utf8"), "first\nsecond\n");
});

test("patch paths that name one file resolve to a single change set", async () => {
  const root = await workspace();
  const result = await (await runtime(root)).execute(action("apply_patch", {
    changes: [
      { path: "notes/new.txt", oldText: null, newText: "draft\n" },
      { path: "./notes/new.txt", oldText: "draft", newText: "final" },
    ],
  }));

  assert.deepEqual(output(result).changed, [{ path: "notes/new.txt", operation: "created" }]);
  assert.equal(await readFile(join(root, "notes/new.txt"), "utf8"), "final\n");
});

test("a batch reports the net effect of create, replace, and delete changes", async () => {
  const root = await workspace();
  await writeFile(join(root, "recreated.txt"), "old\n");
  await writeFile(join(root, "removed.txt"), "value\n");
  const result = await (await runtime(root)).execute(action("apply_patch", {
    changes: [
      { path: "scratch.txt", oldText: null, newText: "temporary\n" },
      { path: "scratch.txt", oldText: "temporary\n", newText: null },
      { path: "recreated.txt", oldText: "old\n", newText: null },
      { path: "recreated.txt", oldText: null, newText: "new\n" },
      { path: "removed.txt", oldText: "value\n", newText: "value-updated\n" },
      { path: "removed.txt", oldText: "value-updated\n", newText: null },
    ],
  }));

  assert.deepEqual(output(result).changed, [
    { path: "scratch.txt", operation: "unchanged" },
    { path: "recreated.txt", operation: "replaced" },
    { path: "removed.txt", operation: "deleted" },
  ]);
  await assert.rejects(readFile(join(root, "scratch.txt"), "utf8"));
  assert.equal(await readFile(join(root, "recreated.txt"), "utf8"), "new\n");
  await assert.rejects(readFile(join(root, "removed.txt"), "utf8"));
});

test("patch mismatch is atomic across distinct files", async () => {
  const root = await workspace();
  await writeFile(join(root, "one.txt"), "one");
  await writeFile(join(root, "two.txt"), "two");
  const result = await (await runtime(root)).execute(action("apply_patch", {
    changes: [
      { path: "one.txt", oldText: "one", newText: "changed" },
      { path: "two.txt", oldText: "missing", newText: "ignored" },
    ],
  }));

  assert.equal(result.ok, false);
  assert.equal(await readFile(join(root, "one.txt"), "utf8"), "one");
  assert.equal(await readFile(join(root, "two.txt"), "utf8"), "two");
});

test("workspace escapes and symlinks are rejected", async () => {
  const root = await workspace();
  const outside = join(tmpdir(), `froe-outside-${Date.now()}.txt`);
  await writeFile(outside, "outside");
  await symlink(outside, join(root, "escape.txt"));
  const instance = await runtime(root);

  const escaped = await instance.execute(action("read_file", { path: "../outside.txt" }));
  assert.equal(escaped.ok, false);
  assert.deepEqual(escaped.output, { code: "workspace_escape", message: "Path escapes the workspace: ../outside.txt" });

  const linked = await instance.execute(action("read_file", { path: "escape.txt" }));
  assert.equal(linked.ok, false);
  assert.deepEqual(linked.output, { code: "symlink_forbidden", message: "Path contains a symbolic link: escape.txt" });
});

test("generated images are stored in a unique, workspace-confined location", async () => {
  const root = await workspace();
  const instance = await runtime(root);

  const first = await instance.saveGeneratedImage({ data: Uint8Array.of(1, 2, 3), mediaType: "image/png" });
  const second = await instance.saveGeneratedImage({ data: Uint8Array.of(4, 5), mediaType: "image/png" });

  assert.match(first.path, /^generated-images\/froe-[0-9a-f-]+\.png$/);
  assert.match(second.path, /^generated-images\/froe-[0-9a-f-]+\.png$/);
  assert.notEqual(first.path, second.path);
  assert.deepEqual(await readFile(join(root, first.path)), Buffer.from([1, 2, 3]));
  assert.deepEqual(await readFile(join(root, second.path)), Buffer.from([4, 5]));
  assert.deepEqual(first, { path: first.path, mediaType: "image/png", bytes: 3 });
});

test("generated images reject a symlinked output directory", async () => {
  const root = await workspace();
  const outside = await workspace();
  await symlink(outside, join(root, "generated-images"));

  await assert.rejects(
    async () => (await runtime(root)).saveGeneratedImage({ data: Uint8Array.of(1), mediaType: "image/png" }),
    /Path contains a symbolic link: generated-images/,
  );
});

test("additional directories allow absolute file paths and command working directories", async () => {
  const root = await workspace();
  const additionalDirectory = await realpath(await workspace());
  const outside = await workspace();
  const additionalFile = join(additionalDirectory, "shared.txt");
  await writeFile(additionalFile, "before\n");
  let receivedCommand: CommandInvocation | undefined;
  const commandSandbox: CommandSandbox = {
    async run(command): Promise<SandboxedCommandResult> {
      receivedCommand = command;
      return { exitCode: 0, signal: null, timedOut: false, output: "ok", truncated: false };
    },
  };
  const instance = await ActionRuntime.create(root, defaultConfig, new FixedApproval(true), commandSandbox, {}, [additionalDirectory]);

  assert.deepEqual(instance.additionalDirectories, [additionalDirectory]);

  const read = await instance.execute(action("read_file", { path: additionalFile }));
  assert.equal(output(read).text, "before\n");

  const patched = await instance.execute(action("apply_patch", {
    changes: [{ path: additionalFile, oldText: "before", newText: "after" }],
  }));
  assert.equal(patched.ok, true, JSON.stringify(patched.output));
  assert.equal(await readFile(additionalFile, "utf8"), "after\n");

  const command = await instance.execute(action("run_command", { executable: "custom-tool", cwd: additionalDirectory }));
  assert.equal(output(command).cwd, additionalDirectory);
  assert.equal(receivedCommand?.cwd, additionalDirectory);

  const denied = await instance.execute(action("read_file", { path: join(outside, "secret.txt") }));
  assert.deepEqual(denied.output, {
    code: "workspace_escape",
    message: `Path escapes the workspace: ${join(outside, "secret.txt")}`,
  });
});

test("search returns normalized, line-oriented matches", async () => {
  const root = await workspace();
  await writeFile(join(root, "notes.txt"), "first line\nneedle here\nlast line\n");
  const result = await (await runtime(root)).execute(action("search", { query: "needle" }));
  const value = output(result);
  assert.equal(value.query, "needle");
  assert.deepEqual(value.results, [{ path: "notes.txt", line: 2, text: "needle here" }]);
});

test("web search sends a bounded Tavily request without approval", async () => {
  const root = await workspace();
  const webSearch = new RecordingWebSearch();
  const approval = new FixedApproval(false);
  const instance = await ActionRuntime.create(root, defaultConfig, approval, new FallbackCommandSandbox(), {}, [], webSearch);
  const result = await instance.execute(action("web_search", { query: "TypeScript release notes", maxResults: 3, searchDepth: "advanced" }));

  assert.deepEqual(output(result), {
    query: "TypeScript release notes",
    results: [{ title: "Example", url: "https://example.test", content: "Result" }],
  });
  assert.deepEqual(webSearch.requests, [{ query: "TypeScript release notes", maxResults: 3, searchDepth: "advanced" }]);
  assert.deepEqual(approval.requests, []);

  const invalid = await instance.execute(action("web_search", { query: "TypeScript release notes", maxResults: 11 }));
  assert.deepEqual(invalid.output, { code: "invalid_arguments", message: "maxResults must not exceed 10" });
});

test("commands strip provider keys and pass timeout behavior through the sandbox seam", async () => {
  const root = await workspace();
  const previous = process.env.OPENAI_API_KEY;
  const previousTavily = process.env.TAVILY_API_KEY;
  process.env.OPENAI_API_KEY = "must-not-reach-child";
  process.env.TAVILY_API_KEY = "must-not-reach-child-either";
  try {
    const commandSandbox: CommandSandbox = {
      async run(command): Promise<SandboxedCommandResult> {
        if (command.args[1]?.includes("OPENAI_API_KEY")) {
          return { exitCode: 0, signal: null, timedOut: false, output: command.env.OPENAI_API_KEY ?? "missing", truncated: false };
        }
        if (command.args[1]?.includes("TAVILY_API_KEY")) {
          return { exitCode: 0, signal: null, timedOut: false, output: command.env.TAVILY_API_KEY ?? "missing", truncated: false };
        }
        return { exitCode: null, signal: "SIGTERM", timedOut: true, output: "", truncated: false };
      },
    };
    const instance = await ActionRuntime.create(root, { ...defaultConfig, commandEnv: ["TAVILY_API_KEY"] }, new FixedApproval(true), commandSandbox);
    const keyResult = await instance.execute(action("run_command", {
      executable: process.execPath,
      args: ["-e", "process.stdout.write(process.env.OPENAI_API_KEY ?? 'missing')"],
    }));
    assert.equal(output(keyResult).output, "missing");

    const tavilyKeyResult = await instance.execute(action("run_command", {
      executable: process.execPath,
      args: ["-e", "process.stdout.write(process.env.TAVILY_API_KEY ?? 'missing')"],
    }));
    assert.equal(output(tavilyKeyResult).output, "missing");

    const timeoutResult = await instance.execute(action("run_command", {
      executable: process.execPath,
      args: ["-e", "setTimeout(() => {}, 1000)"],
      timeoutMs: 25,
    }));
    assert.equal(output(timeoutResult).timedOut, true);
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
    if (previousTavily === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = previousTavily;
  }
});

test("commands hidden behind a shell are approval-gated before they run", async () => {
  const root = await workspace();
  const approval = new FixedApproval(false);
  let sandboxCalls = 0;
  const commandSandbox: CommandSandbox = {
    async run(): Promise<SandboxedCommandResult> {
      sandboxCalls += 1;
      return { exitCode: 0, signal: null, timedOut: false, output: "", truncated: false };
    },
  };
  const instance = await ActionRuntime.create(root, defaultConfig, approval, commandSandbox);

  const result = await instance.execute(action("run_command", {
    executable: "/bin/sh",
    args: ["-c", "rm -rf important-data"],
  }));

  assert.equal(result.ok, false);
  assert.equal((result.output as Record<string, unknown>).code, "approval_denied");
  assert.equal(approval.requests.length, 1);
  assert.equal(approval.requests[0]?.destructive, true);
  assert.equal(sandboxCalls, 0);
});

test("Git destructive subcommands are approval-gated after global options", async () => {
  const root = await workspace();
  const approval = new FixedApproval(false);
  let sandboxCalls = 0;
  const commandSandbox: CommandSandbox = {
    async run(): Promise<SandboxedCommandResult> {
      sandboxCalls += 1;
      return { exitCode: 0, signal: null, timedOut: false, output: "", truncated: false };
    },
  };
  const instance = await ActionRuntime.create(root, defaultConfig, approval, commandSandbox);

  const result = await instance.execute(action("run_command", {
    executable: "git",
    args: ["-C", root, "-c", "core.safecrlf=false", "reset", "--hard"],
  }));

  assert.equal(result.ok, false);
  assert.equal((result.output as Record<string, unknown>).code, "approval_denied");
  assert.equal(approval.requests.length, 1);
  assert.equal(approval.requests[0]?.destructive, true);
  assert.equal(sandboxCalls, 0);
});

test("Git read-only subcommands remain available after global options", async () => {
  const root = await workspace();
  const approval = new FixedApproval(false);
  let sandboxCalls = 0;
  const commandSandbox: CommandSandbox = {
    async run(): Promise<SandboxedCommandResult> {
      sandboxCalls += 1;
      return { exitCode: 0, signal: null, timedOut: false, output: "clean", truncated: false };
    },
  };
  const instance = await ActionRuntime.create(root, defaultConfig, approval, commandSandbox);

  const result = await instance.execute(action("run_command", {
    executable: "git",
    args: ["-C", root, "--no-pager", "status", "--short"],
  }));

  assert.equal(result.ok, true);
  assert.equal(approval.requests.length, 0);
  assert.equal(sandboxCalls, 1);
});

test("common command wrappers do not hide destructive executables", async () => {
  const root = await workspace();
  const approval = new FixedApproval(false);
  let sandboxCalls = 0;
  const commandSandbox: CommandSandbox = {
    async run(): Promise<SandboxedCommandResult> {
      sandboxCalls += 1;
      return { exitCode: 0, signal: null, timedOut: false, output: "", truncated: false };
    },
  };
  const instance = await ActionRuntime.create(root, defaultConfig, approval, commandSandbox);

  const result = await instance.execute(action("run_command", {
    executable: "env",
    args: ["-u", "IGNORED", "rm", "-rf", "important-data"],
  }));

  assert.equal(result.ok, false);
  assert.equal((result.output as Record<string, unknown>).code, "approval_denied");
  assert.equal(approval.requests.length, 1);
  assert.equal(approval.requests[0]?.destructive, true);
  assert.equal(sandboxCalls, 0);
});

test("ordinary commands run first and an OS denial requests a narrow retry exception", async () => {
  const root = await workspace();
  const deniedPath = join(root, "approved-output.txt");
  const calls: SandboxException[][] = [];
  const commandSandbox: CommandSandbox = {
    async run(_command, exceptions = []): Promise<SandboxedCommandResult> {
      calls.push(exceptions);
      if (exceptions.length === 0) {
        return {
          exitCode: 1,
          signal: null,
          timedOut: false,
          output: "Operation not permitted",
          truncated: false,
          denial: {
            violations: [{ operation: "file-write-create", target: deniedPath }],
            exceptions: [{ type: "file-write", path: deniedPath }],
            reason: `macOS blocked file-write-create ${deniedPath}.`,
            destructive: true,
          },
        };
      }
      return { exitCode: 0, signal: null, timedOut: false, output: "retried", truncated: false };
    },
  };
  const approval = new FixedApproval(true);
  const instance = await ActionRuntime.create(root, defaultConfig, approval, commandSandbox);
  const result = await instance.execute(action("run_command", { executable: "custom-tool" }));
  const value = output(result);

  assert.deepEqual(calls, [[], [{ type: "file-write", path: deniedPath }]]);
  assert.equal(approval.requests.length, 1);
  assert.equal(approval.requests[0]?.scope, "sandbox_exception");
  assert.equal(approval.requests[0]?.destructive, true);
  assert.equal(value.sandboxed, true);
  assert.deepEqual(value.sandboxExceptions, [{ type: "file-write", path: deniedPath }]);
});

test("workspace configuration cannot grant command environment access", async () => {
  const root = await workspace();
  await mkdir(join(root, ".froe"));
  await writeFile(join(root, ".froe", "config.json"), JSON.stringify({ commandEnv: ["DATABASE_URL"] }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = await workspace();
  try {
    await assert.rejects(() => loadConfig({ workspace: root }), /commandEnv is allowed only in user configuration/);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("MCP configuration is user-controlled and available to a run", async () => {
  const root = await workspace();
  const configRoot = await workspace();
  await mkdir(join(configRoot, "froe"));
  await writeFile(join(configRoot, "froe", "config.json"), JSON.stringify({
    mcpServers: { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] } },
  }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configRoot;
  try {
    const config = await loadConfig({ workspace: root });
    assert.deepEqual(config.mcpServers, {
      context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
    });
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("workspace configuration cannot start an MCP server", async () => {
  const root = await workspace();
  await mkdir(join(root, ".froe"));
  await writeFile(join(root, ".froe", "config.json"), JSON.stringify({
    mcpServers: { unsafe: { command: "untrusted-server" } },
  }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = await workspace();
  try {
    await assert.rejects(() => loadConfig({ workspace: root }), /mcpServers is allowed only in user configuration/);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("user configuration can disable context compaction", async () => {
  const root = await workspace();
  const configRoot = await workspace();
  await mkdir(join(configRoot, "froe"));
  await writeFile(join(configRoot, "froe", "config.json"), JSON.stringify({ compactThresholdTokens: null }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configRoot;
  try {
    const config = await loadConfig({ workspace: root });
    assert.equal(config.compactThresholdTokens, null);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("user configuration can customize image generation", async () => {
  const root = await workspace();
  const configRoot = await workspace();
  await mkdir(join(configRoot, "froe"));
  await writeFile(join(configRoot, "froe", "config.json"), JSON.stringify({
    imageGeneration: { enabled: true, model: "gpt-image-1.5", size: "1536x1024", quality: "high", outputFormat: "webp" },
  }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configRoot;
  try {
    const config = await loadConfig({ workspace: root });
    assert.deepEqual(config.imageGeneration, {
      enabled: true,
      model: "gpt-image-1.5",
      size: "1536x1024",
      quality: "high",
      background: "auto",
      outputFormat: "webp",
    });
    assert.equal(defaultConfig.imageGeneration.enabled, true);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("workspace configuration cannot control image generation", async () => {
  const root = await workspace();
  await mkdir(join(root, ".froe"));
  await writeFile(join(root, ".froe", "config.json"), JSON.stringify({ imageGeneration: { enabled: true } }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = await workspace();
  try {
    await assert.rejects(() => loadConfig({ workspace: root }), /imageGeneration is allowed only in user configuration/);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("automatic updates are user-controlled and enabled by default", async () => {
  const root = await workspace();
  const configRoot = await workspace();
  await mkdir(join(configRoot, "froe"));
  await writeFile(join(configRoot, "froe", "config.json"), JSON.stringify({ autoUpdate: false }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configRoot;
  try {
    const config = await loadConfig({ workspace: root });
    assert.equal(config.autoUpdate, false);
    assert.equal(defaultConfig.autoUpdate, true);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("workspace configuration cannot control automatic updates", async () => {
  const root = await workspace();
  await mkdir(join(root, ".froe"));
  await writeFile(join(root, ".froe", "config.json"), JSON.stringify({ autoUpdate: false }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = await workspace();
  try {
    await assert.rejects(() => loadConfig({ workspace: root }), /autoUpdate is allowed only in user configuration/);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("workspace configuration cannot control context compaction", async () => {
  const root = await workspace();
  await mkdir(join(root, ".froe"));
  await writeFile(join(root, ".froe", "config.json"), JSON.stringify({ compactThresholdTokens: null }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = await workspace();
  try {
    await assert.rejects(() => loadConfig({ workspace: root }), /compactThresholdTokens is allowed only in user configuration/);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("user configuration can add system-prompt instructions", async () => {
  const root = await workspace();
  const configRoot = await workspace();
  await mkdir(join(configRoot, "froe"));
  await writeFile(join(configRoot, "froe", "config.json"), JSON.stringify({
    extraInstructions: [
      "Prefer the smallest change that satisfies the task.",
      "Run the project's validation commands before finishing.",
    ],
  }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configRoot;
  try {
    const config = await loadConfig({ workspace: root });
    assert.deepEqual(config.extraInstructions, [
      "Prefer the smallest change that satisfies the task.",
      "Run the project's validation commands before finishing.",
    ]);
    assert.deepEqual(defaultConfig.extraInstructions, []);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("workspace configuration cannot add system-prompt instructions", async () => {
  const root = await workspace();
  await mkdir(join(root, ".froe"));
  await writeFile(join(root, ".froe", "config.json"), JSON.stringify({
    extraInstructions: ["A repository-controlled instruction."],
  }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = await workspace();
  try {
    await assert.rejects(() => loadConfig({ workspace: root }), /extraInstructions is allowed only in user configuration/);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("workspace configuration cannot select an API endpoint", async () => {
  const root = await workspace();
  await mkdir(join(root, ".froe"));
  await writeFile(join(root, ".froe", "config.json"), JSON.stringify({ baseURL: "https://api.example.com/v1" }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = await workspace();
  try {
    await assert.rejects(() => loadConfig({ workspace: root }), /baseURL is allowed only in user configuration/);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("actions refuse to mutate files after the run signal is aborted", async () => {
  const root = await workspace();
  const target = join(root, "sample.txt");
  await writeFile(target, "before\n");
  const controller = new AbortController();
  controller.abort();

  const result = await (await runtime(root)).execute(action("apply_patch", {
    changes: [{ path: "sample.txt", oldText: "before", newText: "after" }],
  }), controller.signal);

  assert.equal(result.ok, false);
  assert.deepEqual(result.output, { code: "cancelled", message: "Run cancelled" });
  assert.equal(await readFile(target, "utf8"), "before\n");
});

test("approval granted after cancellation cannot delete a file", async (t) => {
  const root = await workspace();
  const target = join(root, "keep.txt");
  await writeFile(target, "keep");
  const controller = new AbortController();
  const approval = new FixedApproval(true);
  const request = t.mock.method(approval, "request", async () => {
    controller.abort();
    return true;
  });
  const instance = await ActionRuntime.create(root, defaultConfig, approval, new FallbackCommandSandbox());
  const result = await instance.execute(action("apply_patch", {
    changes: [{ path: "keep.txt", oldText: "keep", newText: null }],
  }), controller.signal);

  assert.equal(request.mock.callCount(), 1);
  assert.equal(result.ok, false);
  assert.equal((result.output as { code: string }).code, "cancelled");
  assert.equal(await readFile(target, "utf8"), "keep");
});

test("cancelling in the approval hook skips the approval gate", async () => {
  const controller = new AbortController();
  const approval = new FixedApproval(true);
  const instance = await ActionRuntime.create(await workspace(), defaultConfig, approval, new FallbackCommandSandbox(), {
    onApprovalRequested: () => controller.abort(),
  });
  const result = await instance.execute(action("apply_patch", {
    changes: [{ path: "keep.txt", oldText: "keep", newText: null }],
  }), controller.signal);

  assert.equal(result.ok, false);
  assert.equal((result.output as { code: string }).code, "approval_cancelled");
  assert.deepEqual(approval.requests, []);
});

test("web search reports cancellation when the in-flight request rejects", async () => {
  const controller = new AbortController();
  const webSearch: WebSearch = {
    isConfigured: true,
    async search(request) {
      assert.equal(request.signal, controller.signal);
      controller.abort();
      throw new Error("Connection closed");
    },
  };
  const instance = await ActionRuntime.create(await workspace(), defaultConfig, new FixedApproval(true), new FallbackCommandSandbox(), {}, [], webSearch);
  const result = await instance.execute(action("web_search", { query: "needle" }), controller.signal);

  assert.equal(result.ok, false);
  assert.equal((result.output as { code: string }).code, "cancelled");
});

test("cancelling ripgrep skips the Node search fallback", async (t) => {
  const controller = new AbortController();
  const instance = await runtime(await workspace(), true, {
    async run(command) {
      assert.equal(command.signal, controller.signal);
      controller.abort();
      throw new Error("Search interrupted");
    },
  });
  const fallback = t.mock.method(instance, "searchWithNode");
  const result = await instance.execute(action("search", { query: "needle" }), controller.signal);

  assert.equal(result.ok, false);
  assert.equal((result.output as { code: string }).code, "cancelled");
  assert.equal(fallback.mock.callCount(), 0);
});
