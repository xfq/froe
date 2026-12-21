import { access, lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { CommandSandboxError, type CommandSandbox, type SandboxException, type SandboxedCommandResult } from "./command-sandbox.js";
import { TavilyWebSearch, TavilyWebSearchError, type WebSearch } from "./tavily-web-search.js";
import type { ActionName, ActionRequest, ActionResult, ApprovalRequest, FroeConfig, GeneratedImage, GeneratedImageMediaType, JsonValue, ToolDefinition } from "./types.js";

export type { ApprovalRequest } from "./types.js";

const ignoredDirectories = new Set([".git", "node_modules", "dist", ".froe"]);
const destructiveExecutables = new Set(["rm", "rmdir", "unlink", "shred", "mkfs", "dd", "sudo", "doas", "su"]);
const shellExecutables = new Set(["sh", "bash", "dash", "zsh", "ksh", "mksh", "fish", "csh", "tcsh", "nu"]);
const gitGlobalOptionsWithValue = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const gitGlobalFlags = new Set([
  "-p", "-P", "--paginate", "--no-pager", "--no-replace-objects", "--no-optional-locks",
  "--no-lazy-fetch", "--no-advice", "--bare", "--literal-pathspecs", "--glob-pathspecs",
  "--noglob-pathspecs", "--icase-pathspecs", "--exec-path", "--version", "--help", "-h",
]);
const baseEnvironmentNames = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "SHELL"];
const maximumSandboxRetries = 3;

export const toolDefinitions: ToolDefinition[] = [
  {
    name: "list_files",
    description: "List immediate non-symlink entries in an authorized directory.",
    parameters: objectSchema({
      path: optionalString("Workspace-relative directory or an absolute path in an additional authorized directory; defaults to the workspace root."),
      maxEntries: optionalInteger("Maximum entries to return."),
    }),
  },
  {
    name: "read_file",
    description: "Read a UTF-8 text file by line range from an authorized directory. A line longer than the byte limit is returned as a prefix and reported with lineTruncated. Read a file before patching it.",
    parameters: objectSchema({
      path: requiredString("Workspace-relative file path or an absolute path in an additional authorized directory."),
      startLine: optionalInteger("First one-based line, defaults to 1."),
      endLine: optionalInteger("Last one-based line, defaults to the configured maximum."),
    }, ["path"]),
  },
  {
    name: "search",
    description: "Perform a literal, case-sensitive text search over UTF-8 files in an authorized directory.",
    parameters: objectSchema({
      query: requiredString("Literal text to find."),
      path: optionalString("Workspace-relative file or directory, or an absolute path in an additional authorized directory; defaults to the workspace root."),
      maxResults: optionalInteger("Maximum matches to return."),
    }, ["query"]),
  },
  {
    name: "web_search",
    description: "Search the live web with Tavily. This requires TAVILY_API_KEY in Froe's environment and may consume Tavily API credits. Returns titled source URLs and excerpts.",
    parameters: objectSchema({
      query: requiredString("Web search query to send to Tavily."),
      maxResults: optionalBoundedInteger("Maximum sources to return, from 1 to 10."),
      searchDepth: optionalEnum("Search depth; advanced may use more Tavily credits.", ["basic", "advanced"]),
    }, ["query"]),
  },
  {
    name: "apply_patch",
    description: "Apply an all-or-nothing batch of precise text replacements in authorized directories. Each oldText must occur exactly once in the file's current contents; changes apply in order, so one batch may change the same file more than once and a later oldText may match text an earlier change introduced. Empty strings are valid text; an empty oldText matches only an empty file. Use null oldText to create a file and null newText to delete a file.",
    parameters: objectSchema({
      changes: {
        type: "array",
        minItems: 1,
        items: objectSchema({
          path: requiredString("Workspace-relative text file path or an absolute path in an additional authorized directory."),
          oldText: { type: ["string", "null"] },
          newText: { type: ["string", "null"] },
        }, ["path", "oldText", "newText"]),
      },
    }, ["changes"]),
  },
  {
    name: "run_command",
    description: "Run one executable with an argument array, never through an implicit shell. Shell executables and known destructive commands require user approval before running. On macOS, commands automatically run without network access and may write only to authorized directories and the temporary directory; an OS-denied capability requires user approval before a narrow retry.",
    parameters: objectSchema({
      executable: requiredString("Program to execute."),
      args: { type: "array", items: { type: "string" } },
      cwd: optionalString("Workspace-relative working directory or an absolute path in an additional authorized directory."),
      timeoutMs: optionalInteger("Timeout in milliseconds."),
    }, ["executable"]),
  },
  {
    name: "finish",
    description: "Explicitly end the run. completed needs a truthful change summary and validation evidence; blocked needs the concrete blocker.",
    parameters: objectSchema({
      outcome: { type: "string", enum: ["completed", "blocked"] },
      summary: requiredString("Concise outcome summary."),
      verification: {
        type: "array",
        items: objectSchema({
          description: requiredString("Check or reason."),
          result: { type: "string", enum: ["passed", "not_run", "failed"] },
        }, ["description", "result"]),
      },
    }, ["outcome", "summary", "verification"]),
  },
];

export interface ApprovalGate {
  request(request: ApprovalRequest, signal?: AbortSignal): Promise<boolean>;
}

export interface ActionRuntimeHooks {
  onApprovalRequested?(request: ApprovalRequest): void | Promise<void>;
}

interface PatchChange {
  path: string;
  oldText: string | null;
  newText: string | null;
}

interface StagedFile {
  /** The path text the model used when this file first appeared in the batch. */
  display: string;
  /** Canonical absolute path used for every filesystem operation. */
  path: string;
  original: string | null;
  content: string | null;
  mode?: number;
}

interface CommandAction {
  executable: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
}

export class ActionRuntime {
  readonly #workspace: string;
  readonly #additionalDirectories: string[];
  readonly #config: FroeConfig;
  readonly #approval: ApprovalGate;
  readonly #commandSandbox: CommandSandbox;
  readonly #webSearch: WebSearch;
  readonly #hooks: ActionRuntimeHooks;

  private constructor(workspace: string, additionalDirectories: string[], config: FroeConfig, approval: ApprovalGate, commandSandbox: CommandSandbox, webSearch: WebSearch, hooks: ActionRuntimeHooks) {
    this.#workspace = workspace;
    this.#additionalDirectories = additionalDirectories;
    this.#config = config;
    this.#approval = approval;
    this.#commandSandbox = commandSandbox;
    this.#webSearch = webSearch;
    this.#hooks = hooks;
  }

  static async create(
    workspace: string,
    config: FroeConfig,
    approval: ApprovalGate,
    commandSandbox: CommandSandbox,
    hooks: ActionRuntimeHooks = {},
    additionalDirectories: string[] = [],
    webSearch: WebSearch = new TavilyWebSearch(),
  ): Promise<ActionRuntime> {
    const root = await realpath(workspace);
    const rootStat = await stat(root);
    if (!rootStat.isDirectory()) throw new Error(`Workspace is not a directory: ${workspace}`);
    const additionalRoots = await Promise.all(additionalDirectories.map(async (path) => {
      const resolved = await realpath(path);
      const details = await stat(resolved);
      if (!details.isDirectory()) throw new Error(`Additional directory is not a directory: ${path}`);
      return resolved;
    }));
    return new ActionRuntime(root, [...new Set(additionalRoots)], config, approval, commandSandbox, webSearch, hooks);
  }

  get workspace(): string {
    return this.#workspace;
  }

  get additionalDirectories(): readonly string[] {
    return this.#additionalDirectories;
  }

  /**
   * Persists a provider-generated image at a predictable, non-overwriting
   * Workspace location. This is deliberately not model-addressable: the
   * user-controlled image-generation settings authorize the result, while Froe
   * chooses the destination to preserve filesystem confinement.
   */
  async saveGeneratedImage(image: GeneratedImage): Promise<{ path: string; mediaType: GeneratedImageMediaType; bytes: number }> {
    const directoryInput = "generated-images";
    const directory = await this.resolveCandidate(directoryInput);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const verifiedDirectory = await this.resolveExisting(directoryInput);
    if (!(await stat(verifiedDirectory)).isDirectory()) throw new ActionError("not_directory", `${directoryInput} is not a directory`);
    const extension = generatedImageExtension(image.mediaType);
    const path = await this.resolveCandidate(join(directoryInput, `froe-${randomUUID()}.${extension}`));
    await writeFile(path, image.data, { flag: "wx", mode: 0o600 });
    return { path: this.toRelative(path), mediaType: image.mediaType, bytes: image.data.byteLength };
  }

  async execute(request: ActionRequest, signal?: AbortSignal): Promise<ActionResult> {
    try {
      throwIfActionCancelled(signal);
      switch (request.name) {
        case "list_files":
          return success(request, await this.listFiles(parseListArgs(request.arguments), signal));
        case "read_file":
          return success(request, await this.readFile(parseReadArgs(request.arguments), signal));
        case "search":
          return success(request, await this.search(parseSearchArgs(request.arguments), signal));
        case "web_search":
          return success(request, await this.webSearch(parseWebSearchArgs(request.arguments), signal));
        case "apply_patch": {
          const changes = parsePatchArgs(request.arguments);
          await this.#requireApprovalIfNeeded(request, changes.some((change) => change.newText === null), changes.some((change) => change.newText === null) ? "Deleting a workspace file requires approval." : undefined, true, "policy", signal);
          return success(request, await this.applyPatch(changes, signal));
        }
        case "run_command": {
          const command = parseCommandArgs(request.arguments, this.#config.limits.commandTimeoutMs);
          const risk = commandRisk(command);
          await this.#requireApprovalIfNeeded(request, risk.requiresApproval, risk.reason, risk.destructive, "policy", signal);
          return success(request, await this.runCommand(command, request, signal));
        }
        case "finish":
          return success(request, parseFinishArgs(request.arguments));
        default:
          return failure(request, "unknown_action", `Unknown action: ${request.name}`);
      }
    } catch (error) {
      const code = error instanceof ActionError || error instanceof CommandSandboxError ? error.code : "action_failed";
      return failure(request, code, error instanceof Error ? error.message : String(error));
    }
  }

  async #requireApprovalIfNeeded(
    request: ActionRequest,
    required: boolean,
    reason?: string,
    destructive = false,
    scope: ApprovalRequest["scope"] = "policy",
    signal?: AbortSignal,
  ): Promise<void> {
    if (!required) return;
    const approvalRequest: ApprovalRequest = { id: randomUUID(), action: request, reason: reason ?? "This action requires approval.", destructive, scope };
    await this.#hooks.onApprovalRequested?.(approvalRequest);
    if (signal?.aborted) throw new ActionError("approval_cancelled", "Approval was cancelled with the run.");
    if (!await this.#approval.request(approvalRequest, signal)) {
      throw new ActionError("approval_denied", `Approval was denied: ${approvalRequest.reason}`);
    }
  }

  async listFiles(args: { path: string; maxEntries: number }, signal?: AbortSignal): Promise<JsonValue> {
    throwIfActionCancelled(signal);
    const directory = await this.resolveExisting(args.path);
    const directoryStat = await stat(directory);
    if (!directoryStat.isDirectory()) throw new ActionError("not_directory", `${args.path} is not a directory`);
    const entries = await readdir(directory, { withFileTypes: true });
    const visible = entries
      .filter((entry) => !entry.isSymbolicLink())
      .filter((entry) => !ignoredDirectories.has(entry.name))
      .sort((left, right) => left.name.localeCompare(right.name));
    const shown = visible.slice(0, args.maxEntries);
    return {
      path: this.toRelative(directory),
      entries: shown.map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other" })),
      truncated: visible.length > shown.length,
    };
  }

  async readFile(args: { path: string; startLine: number; endLine?: number }, signal?: AbortSignal): Promise<JsonValue> {
    throwIfActionCancelled(signal);
    const path = await this.resolveExisting(args.path);
    const fileStat = await stat(path);
    if (!fileStat.isFile()) throw new ActionError("not_file", `${args.path} is not a file`);
    const content = await this.readText(path);
    const lines = content.text.split(/\r?\n/);
    const startLine = Math.min(args.startLine, Math.max(1, lines.length));
    const requestedEnd = args.endLine ?? startLine + this.#config.limits.readLines - 1;
    let endLine = Math.min(requestedEnd, startLine + this.#config.limits.readLines - 1, lines.length);
    let selected = lines.slice(startLine - 1, endLine);
    let text = selected.join(content.newline);
    let truncated = endLine < lines.length;
    let lineTruncated = false;
    if (Buffer.byteLength(text) > this.#config.limits.readBytes) {
      const clipped: string[] = [];
      let size = 0;
      for (const line of selected) {
        const separatorBytes = clipped.length === 0 ? 0 : Buffer.byteLength(content.newline);
        const lineBytes = Buffer.byteLength(line);
        if (size + separatorBytes + lineBytes > this.#config.limits.readBytes) {
          // A single line larger than the byte budget is returned as a UTF-8
          // prefix, so the caller still receives the start of the range
          // instead of an empty window it cannot advance past.
          if (clipped.length === 0) {
            clipped.push(utf8Prefix(line, this.#config.limits.readBytes));
            lineTruncated = true;
          }
          break;
        }
        clipped.push(line);
        size += separatorBytes + lineBytes;
      }
      selected = clipped;
      text = selected.join(content.newline);
      endLine = Math.max(startLine, startLine + selected.length - 1);
      truncated = true;
    }
    return {
      path: this.toRelative(path),
      startLine,
      endLine,
      totalLines: lines.length,
      text,
      truncated,
      ...(lineTruncated ? { lineTruncated: true } : {}),
    };
  }

  async search(args: { query: string; path: string; maxResults: number }, signal?: AbortSignal): Promise<JsonValue> {
    throwIfActionCancelled(signal);
    const target = await this.resolveExisting(args.path);
    const ripgrepResult = await this.searchWithRipgrep(args, target, signal);
    if (ripgrepResult !== undefined) return ripgrepResult;
    throwIfActionCancelled(signal);
    return this.searchWithNode(args, target, signal);
  }

  async webSearch(args: { query: string; maxResults: number; searchDepth: "basic" | "advanced" }, signal?: AbortSignal): Promise<JsonValue> {
    throwIfActionCancelled(signal);
    if (!this.#webSearch.isConfigured) throw new ActionError("web_search_unavailable", "TAVILY_API_KEY is required to use web_search.");
    try {
      return await this.#webSearch.search({ ...args, ...(signal === undefined ? {} : { signal }) });
    } catch (error) {
      if (signal?.aborted) throw new ActionError("cancelled", "Run cancelled");
      if (error instanceof TavilyWebSearchError) throw new ActionError(error.code, error.message);
      throw error;
    }
  }

  async searchWithNode(args: { query: string; path: string; maxResults: number }, target: string, signal?: AbortSignal): Promise<JsonValue> {
    const results: JsonValue[] = [];
    let skippedBinary = 0;
    const visit = async (path: string): Promise<void> => {
      throwIfActionCancelled(signal);
      if (results.length >= args.maxResults) return;
      const itemStat = await lstat(path);
      if (itemStat.isSymbolicLink()) return;
      if (itemStat.isDirectory()) {
        const entries = await readdir(path, { withFileTypes: true });
        for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
          throwIfActionCancelled(signal);
          if (ignoredDirectories.has(entry.name) || entry.isSymbolicLink()) continue;
          await visit(join(path, entry.name));
          if (results.length >= args.maxResults) break;
        }
        return;
      }
      if (!itemStat.isFile() || itemStat.size > 2 * 1024 * 1024) return;
      let text: string;
      try {
        text = (await this.readText(path)).text;
      } catch (error) {
        if (error instanceof ActionError && error.code === "binary_file") skippedBinary += 1;
        return;
      }
      for (const [index, line] of text.split(/\r?\n/).entries()) {
        if (!line.includes(args.query)) continue;
        results.push({ path: this.toRelative(path), line: index + 1, text: line.slice(0, 500) });
        if (results.length >= args.maxResults) break;
      }
    };
    await visit(target);
    return { query: args.query, results, truncated: results.length >= args.maxResults, skippedBinary };
  }

  async searchWithRipgrep(args: { query: string; path: string; maxResults: number }, target: string, signal?: AbortSignal): Promise<JsonValue | undefined> {
    throwIfActionCancelled(signal);
    let result: SandboxedCommandResult;
    try {
      result = await this.#commandSandbox.run({
        executable: "rg",
        args: [
          "--json",
          "--fixed-strings",
          "--line-number",
          "--hidden",
          "--glob", "!.git/**",
          "--glob", "!node_modules/**",
          "--glob", "!dist/**",
          "--glob", "!.froe/**",
          "--",
          args.query,
          target,
        ],
        cwd: this.#workspace,
        env: this.commandEnvironment(),
        timeoutMs: this.#config.limits.commandTimeoutMs,
        maxOutputBytes: Math.max(this.#config.limits.readBytes * 4, 128 * 1024),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch {
      if (signal?.aborted) throw new ActionError("cancelled", "Run cancelled");
      return undefined;
    }
    throwIfActionCancelled(signal);
    if (result.denial !== undefined || result.timedOut || (result.exitCode !== 0 && result.exitCode !== 1 && result.exitCode !== null)) return undefined;
    const results: JsonValue[] = [];
    for (const line of result.output.split("\n")) {
      if (!line) continue;
      try {
        const event = JSON.parse(line) as { type?: string; data?: { path?: { text?: string }; lines?: { text?: string }; line_number?: number } };
        if (event.type !== "match" || event.data?.path?.text === undefined || event.data.lines?.text === undefined || event.data.line_number === undefined) continue;
        const path = resolve(event.data.path.text);
        this.assertInside(path, event.data.path.text);
        results.push({
          path: this.toRelative(path),
          line: event.data.line_number,
          text: event.data.lines.text.replace(/\r?\n$/, "").slice(0, 500),
        });
        if (results.length >= args.maxResults) break;
      } catch {
        return undefined;
      }
    }
    return { query: args.query, results, truncated: results.length >= args.maxResults, skippedBinary: 0 };
  }

  async applyPatch(changes: PatchChange[], signal?: AbortSignal): Promise<JsonValue> {
    throwIfActionCancelled(signal);
    const staged = new Map<string, StagedFile>();
    for (const change of changes) {
      throwIfActionCancelled(signal);
      const candidate = await this.resolveCandidate(change.path);
      const exists = await this.pathExists(change.path);
      const key = exists ? await this.resolveExisting(change.path) : candidate;
      let file = staged.get(key);
      if (file === undefined) {
        if (!exists) {
          if (change.oldText !== null) throw new ActionError("file_missing", `${change.path} does not exist`);
          file = { display: change.path, path: key, original: null, content: null };
        } else {
          const fileStat = await stat(key);
          if (!fileStat.isFile()) throw new ActionError("not_file", `${change.path} is not a file`);
          const existing = await this.readText(key);
          file = { display: change.path, path: key, original: existing.text, content: existing.text, mode: fileStat.mode };
        }
        staged.set(key, file);
      }
      file.content = applyChangeToContent(file.content, change);
    }

    const changed = [...staged.values()].filter((file) => file.content !== file.original);
    const temporaryPaths = new Map<string, string>();
    const applied: StagedFile[] = [];
    try {
      throwIfActionCancelled(signal);
      for (const item of changed) {
        if (item.content === null) continue;
        await mkdir(dirname(item.path), { recursive: true });
        const temporary = join(dirname(item.path), `.${basename(item.path)}.${randomUUID()}.froe-tmp`);
        temporaryPaths.set(item.path, temporary);
        await writeFile(temporary, item.content, item.mode === undefined ? undefined : { mode: item.mode });
      }
      for (const item of changed) {
        throwIfActionCancelled(signal);
        if (item.content === null) {
          await unlink(item.path);
          applied.push(item);
          continue;
        }
        const temporary = temporaryPaths.get(item.path);
        if (temporary === undefined) throw new Error("Internal patch staging error");
        await rename(temporary, item.path);
        temporaryPaths.delete(item.path);
        applied.push(item);
      }
    } catch (error) {
      for (const item of [...applied].reverse()) {
        try {
          if (item.original === null) await unlink(item.path);
          else await writeFile(item.path, item.original, item.mode === undefined ? undefined : { mode: item.mode });
        } catch {
          // Preserve the original error; this best-effort rollback is recorded by the caller's failed action result.
        }
      }
      throw error;
    } finally {
      await Promise.all([...temporaryPaths.values()].map(async (path) => unlink(path).catch(() => undefined)));
    }
    return { changed: [...staged.values()].map((file) => ({ path: file.display, operation: patchOperation(file) })) };
  }

  async runCommand(command: CommandAction, request: ActionRequest, signal?: AbortSignal): Promise<JsonValue> {
    throwIfActionCancelled(signal);
    const cwd = await this.resolveExisting(command.cwd);
    const cwdStat = await stat(cwd);
    if (!cwdStat.isDirectory()) throw new ActionError("not_directory", `${command.cwd} is not a directory`);
    const invocation = {
      executable: command.executable,
      args: command.args,
      cwd,
      env: this.commandEnvironment(),
      timeoutMs: command.timeoutMs,
      maxOutputBytes: this.#config.limits.commandOutputBytes,
      ...(signal === undefined ? {} : { signal }),
    };
    const exceptions: SandboxException[] = [];
    throwIfActionCancelled(signal);
    let result = await this.#commandSandbox.run(invocation);
    throwIfActionCancelled(signal);
    for (let retry = 0; result.denial !== undefined && retry < maximumSandboxRetries; retry += 1) {
      throwIfActionCancelled(signal);
      const additions = newSandboxExceptions(exceptions, result.denial.exceptions);
      if (additions.length === 0) throw new ActionError("command_sandbox_blocked", `${result.denial.reason} Froe could not construct a narrow retry exception.`);
      const retryReason = `${result.denial.reason} Approve ${describeSandboxExceptions(additions)} and rerun the command once? The previous attempt may already have changed files inside the workspace.`;
      await this.#requireApprovalIfNeeded(request, true, retryReason, result.denial.destructive, "sandbox_exception", signal);
      throwIfActionCancelled(signal);
      exceptions.push(...additions);
      result = await this.#commandSandbox.run(invocation, exceptions);
      throwIfActionCancelled(signal);
    }
    if (result.denial !== undefined) {
      throw new ActionError("command_sandbox_blocked", `${result.denial.reason} The command remained blocked after ${maximumSandboxRetries} narrow retries.`);
    }
    return {
      executable: command.executable,
      args: command.args,
      cwd: this.toRelative(cwd),
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      output: result.output,
      truncated: result.truncated,
      sandboxed: true,
      sandboxExceptions: exceptions.map(sandboxExceptionOutput),
    };
  }

  async resolveExisting(input: string): Promise<string> {
    const path = await this.resolveCandidate(input);
    try {
      await access(path);
    } catch {
      throw new ActionError("path_missing", `${input} does not exist`);
    }
    const item = await lstat(path);
    if (item.isSymbolicLink()) throw new ActionError("symlink_forbidden", `${input} is a symbolic link`);
    const resolved = await realpath(path);
    this.assertInside(resolved, input);
    return resolved;
  }

  async resolveCandidate(input: string): Promise<string> {
    if (!input) throw new ActionError("invalid_path", "Paths must be non-empty and workspace-relative, or absolute within an additional authorized directory");
    const normalized = isAbsolute(input) ? resolve(input) : resolve(this.#workspace, input);
    this.assertInside(normalized, input);
    const root = this.authorizedRoot(normalized);
    if (root === undefined) throw new ActionError("workspace_escape", `Path escapes the workspace: ${input}`);
    const suffix = relative(root, normalized).split(sep).filter(Boolean);
    let current = root;
    for (const part of suffix) {
      current = join(current, part);
      try {
        const item = await lstat(current);
        if (item.isSymbolicLink()) throw new ActionError("symlink_forbidden", `Path contains a symbolic link: ${input}`);
      } catch (error) {
        if (error instanceof ActionError) throw error;
        break;
      }
    }
    return normalized;
  }

  async pathExists(input: string): Promise<boolean> {
    try {
      await access(await this.resolveCandidate(input));
      return true;
    } catch (error) {
      if (error instanceof ActionError) throw error;
      return false;
    }
  }

  async readText(path: string): Promise<{ text: string; newline: "\n" | "\r\n" }> {
    const buffer = await readFile(path);
    if (buffer.includes(0)) throw new ActionError("binary_file", `${this.toRelative(path)} appears to be binary`);
    if (!isUtf8(buffer)) throw new ActionError("non_utf8", `${this.toRelative(path)} is not valid UTF-8 text`);
    const text = buffer.toString("utf8");
    return { text, newline: text.includes("\r\n") ? "\r\n" : "\n" };
  }

  commandEnvironment(): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {};
    for (const name of [...baseEnvironmentNames, ...this.#config.commandEnv]) {
      const value = process.env[name];
      if (value !== undefined && name !== "OPENAI_API_KEY" && name !== "TAVILY_API_KEY") environment[name] = value;
    }
    return environment;
  }

  toRelative(path: string): string {
    if (this.isInside(this.#workspace, path)) return relative(this.#workspace, path) || ".";
    return path;
  }

  assertInside(path: string, original: string): void {
    if (this.authorizedRoot(path) !== undefined) return;
    throw new ActionError("workspace_escape", `Path escapes the workspace: ${original}`);
  }

  authorizedRoot(path: string): string | undefined {
    return [this.#workspace, ...this.#additionalDirectories].find((root) => this.isInside(root, path));
  }

  isInside(parent: string, child: string): boolean {
    const value = relative(parent, child);
    return value === "" || (!value.startsWith(`..${sep}`) && value !== ".." && !isAbsolute(value));
  }
}

class ActionError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function throwIfActionCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ActionError("cancelled", "Run cancelled");
}

function success(request: ActionRequest, output: JsonValue): ActionResult {
  return { callId: request.callId, name: request.name, ok: true, output };
}

function failure(request: ActionRequest, code: string, message: string): ActionResult {
  return { callId: request.callId, name: request.name, ok: false, output: { code, message } };
}

function parseListArgs(value: unknown): { path: string; maxEntries: number } {
  const object = argumentObject(value);
  return { path: optionalStringValue(object.path, "path") ?? ".", maxEntries: optionalPositiveInteger(object.maxEntries, "maxEntries") ?? 200 };
}

function parseReadArgs(value: unknown): { path: string; startLine: number; endLine?: number } {
  const object = argumentObject(value);
  const endLine = optionalPositiveInteger(object.endLine, "endLine");
  const startLine = optionalPositiveInteger(object.startLine, "startLine") ?? 1;
  if (endLine !== undefined && endLine < startLine) throw new ActionError("invalid_arguments", "endLine must not precede startLine");
  return { path: requiredStringValue(object.path, "path"), startLine, ...(endLine === undefined ? {} : { endLine }) };
}

function parseSearchArgs(value: unknown): { query: string; path: string; maxResults: number } {
  const object = argumentObject(value);
  return {
    query: requiredStringValue(object.query, "query"),
    path: optionalStringValue(object.path, "path") ?? ".",
    maxResults: optionalPositiveInteger(object.maxResults, "maxResults") ?? 200,
  };
}

function parseWebSearchArgs(value: unknown): { query: string; maxResults: number; searchDepth: "basic" | "advanced" } {
  const object = argumentObject(value);
  const searchDepth = object.searchDepth;
  if (searchDepth !== undefined && searchDepth !== "basic" && searchDepth !== "advanced") {
    throw new ActionError("invalid_arguments", "searchDepth must be basic or advanced");
  }
  return {
    query: requiredStringValue(object.query, "query"),
    maxResults: optionalBoundedPositiveInteger(object.maxResults, "maxResults", 10) ?? 5,
    searchDepth: searchDepth ?? "basic",
  };
}

function parsePatchArgs(value: unknown): PatchChange[] {
  const object = argumentObject(value);
  if (!Array.isArray(object.changes) || object.changes.length === 0) throw new ActionError("invalid_arguments", "changes must be a non-empty array");
  return object.changes.map((item, index) => {
    const change = argumentObject(item);
    const oldText = nullableStringValue(change.oldText, `changes[${index}].oldText`);
    const newText = nullableStringValue(change.newText, `changes[${index}].newText`);
    if (oldText === null && newText === null) throw new ActionError("invalid_arguments", `changes[${index}] cannot have both texts null`);
    return { path: requiredStringValue(change.path, `changes[${index}].path`), oldText, newText };
  });
}

function parseCommandArgs(value: unknown, defaultTimeout: number): CommandAction {
  const object = argumentObject(value);
  const rawArgs = object.args;
  if (rawArgs !== undefined && (!Array.isArray(rawArgs) || rawArgs.some((arg) => typeof arg !== "string"))) {
    throw new ActionError("invalid_arguments", "args must be an array of strings");
  }
  return {
    executable: requiredStringValue(object.executable, "executable"),
    args: rawArgs === undefined ? [] : [...rawArgs] as string[],
    cwd: optionalStringValue(object.cwd, "cwd") ?? ".",
    timeoutMs: optionalPositiveInteger(object.timeoutMs, "timeoutMs") ?? defaultTimeout,
  };
}

function parseFinishArgs(value: unknown): JsonValue {
  const object = argumentObject(value);
  const outcome = requiredStringValue(object.outcome, "outcome");
  if (outcome !== "completed" && outcome !== "blocked") throw new ActionError("invalid_arguments", "outcome must be completed or blocked");
  if (!Array.isArray(object.verification)) throw new ActionError("invalid_arguments", "verification must be an array");
  const verification = object.verification.map((item, index) => {
    const entry = argumentObject(item);
    const result = requiredStringValue(entry.result, `verification[${index}].result`);
    if (result !== "passed" && result !== "not_run" && result !== "failed") throw new ActionError("invalid_arguments", "verification result is invalid");
    return { description: requiredStringValue(entry.description, `verification[${index}].description`), result };
  });
  return { outcome, summary: requiredStringValue(object.summary, "summary"), verification };
}

function commandRisk(command: CommandAction): { requiresApproval: boolean; destructive: boolean; reason?: string } {
  return commandRiskFor(command.executable, command.args, 0);
}

function commandRiskFor(
  executablePath: string,
  args: string[],
  wrapperDepth: number,
): { requiresApproval: boolean; destructive: boolean; reason?: string } {
  const executable = basename(executablePath).toLowerCase().replace(/\.exe$/, "");
  if (wrapperDepth > 8) return destructiveCommandRisk("Nested command wrappers require review.");
  if (destructiveExecutables.has(executable)) return destructiveCommandRisk(`${executable} is potentially destructive.`);
  if (shellExecutables.has(executable)) {
    return destructiveCommandRisk(`Running ${executable} can hide destructive commands.`);
  }
  if (executable === "env") {
    const nested = commandFromEnv(args);
    if (nested.kind === "uncertain") return destructiveCommandRisk("The env invocation obscures which command will run.");
    if (nested.kind === "command") return commandRiskFor(nested.executable, nested.args, wrapperDepth + 1);
  }
  if (executable === "busybox" && args[0] !== undefined) {
    return commandRiskFor(args[0], args.slice(1), wrapperDepth + 1);
  }
  if (executable === "git") {
    const subcommand = gitSubcommand(args);
    if (subcommand.kind === "uncertain") {
      return destructiveCommandRisk("Git global options make the subcommand unclear.");
    }
    if (subcommand.kind === "command" && ["reset", "clean", "restore", "checkout"].includes(subcommand.name)) {
      return destructiveCommandRisk(`git ${subcommand.name} can discard workspace changes.`);
    }
  }
  return { requiresApproval: false, destructive: false };
}

type NestedCommand =
  | { kind: "none" }
  | { kind: "command"; executable: string; args: string[] }
  | { kind: "uncertain" };

function commandFromEnv(args: string[]): NestedCommand {
  let index = 0;
  while (index < args.length) {
    const argument = args[index];
    if (argument === undefined) return { kind: "none" };
    if (argument === "--") {
      const executable = args[index + 1];
      return executable === undefined
        ? { kind: "none" }
        : { kind: "command", executable, args: args.slice(index + 2) };
    }
    if (argument === "-i" || argument === "--ignore-environment" || argument === "-0") {
      index += 1;
      continue;
    }
    if (argument === "-u" || argument === "--unset" || argument === "-C" || argument === "--chdir") {
      if (args[index + 1] === undefined) return { kind: "uncertain" };
      index += 2;
      continue;
    }
    if (argument.startsWith("--unset=") || argument.startsWith("--chdir=")) {
      index += 1;
      continue;
    }
    if (argument === "-S" || argument === "--split-string" || (argument.startsWith("-") && argument !== "-")) {
      return { kind: "uncertain" };
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argument)) {
      index += 1;
      continue;
    }
    return { kind: "command", executable: argument, args: args.slice(index + 1) };
  }
  return { kind: "none" };
}

type GitSubcommand =
  | { kind: "none" }
  | { kind: "command"; name: string }
  | { kind: "uncertain" };

function gitSubcommand(args: string[]): GitSubcommand {
  let index = 0;
  while (index < args.length) {
    const argument = args[index];
    if (argument === undefined) return { kind: "none" };
    if (gitGlobalOptionsWithValue.has(argument)) {
      if (args[index + 1] === undefined) return { kind: "uncertain" };
      index += 2;
      continue;
    }
    if (["--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"].some((option) => argument.startsWith(`${option}=`))) {
      index += 1;
      continue;
    }
    if ((argument.startsWith("-C") || argument.startsWith("-c")) && argument.length > 2) {
      index += 1;
      continue;
    }
    if (gitGlobalFlags.has(argument)) {
      index += 1;
      continue;
    }
    if (argument.startsWith("-")) return { kind: "uncertain" };
    return { kind: "command", name: argument };
  }
  return { kind: "none" };
}

function destructiveCommandRisk(reason: string): { requiresApproval: true; destructive: true; reason: string } {
  return { requiresApproval: true, destructive: true, reason };
}

function newSandboxExceptions(current: SandboxException[], proposed: SandboxException[]): SandboxException[] {
  const existing = new Set(current.map(sandboxExceptionKey));
  return proposed.filter((exception) => !existing.has(sandboxExceptionKey(exception)));
}

function sandboxExceptionKey(exception: SandboxException): string {
  return exception.type === "file-write" ? `file-write\0${exception.path}` : `network\0${exception.operation}\0${exception.target}`;
}

function describeSandboxExceptions(exceptions: SandboxException[]): string {
  return exceptions.map((exception) => exception.type === "file-write"
    ? `write access to exactly ${exception.path}`
    : `${exception.operation} access to ${exception.target}`).join(" and ");
}

function sandboxExceptionOutput(exception: SandboxException): JsonValue {
  return exception.type === "file-write"
    ? { type: exception.type, path: exception.path }
    : { type: exception.type, operation: exception.operation, target: exception.target };
}

function generatedImageExtension(mediaType: GeneratedImageMediaType): "jpeg" | "png" | "webp" {
  if (mediaType === "image/jpeg") return "jpeg";
  if (mediaType === "image/webp") return "webp";
  return "png";
}

function countOccurrences(text: string, needle: string): number {
  if (needle === "") return text.length + 1;
  let count = 0;
  let index = 0;
  while (true) {
    const found = text.indexOf(needle, index);
    if (found === -1) return count;
    count += 1;
    index = found + needle.length;
  }
}

/** Returns the longest prefix of `text` that fits in `maxBytes` without splitting a UTF-8 code point. */
function utf8Prefix(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += character.length;
  }
  return text.slice(0, end);
}

/** Applies one patch change to a file's current contents, which may already include earlier changes in the same batch. */
function applyChangeToContent(content: string | null, change: PatchChange): string | null {
  if (change.oldText === null) {
    if (change.newText === null) throw new ActionError("invalid_patch", `${change.path} cannot have both oldText and newText as null`);
    if (content !== null) throw new ActionError("file_exists", `${change.path} already exists`);
    return change.newText;
  }
  if (content === null) throw new ActionError("file_missing", `${change.path} does not exist`);
  const occurrences = countOccurrences(content, change.oldText);
  if (occurrences !== 1) throw new ActionError("patch_mismatch", `${change.path} oldText must occur exactly once in the file's current contents; found ${occurrences}`);
  if (change.newText === null) {
    if (content !== change.oldText) throw new ActionError("delete_requires_full_match", `Deleting ${change.path} requires oldText to equal the file's current contents`);
    return null;
  }
  // A function replacement keeps dollar-sign sequences literal; a string
  // replacement would expand `$&`, `` $` ``, `$'`, `$1`, and `$$`.
  const replacement = change.newText;
  return content.replace(change.oldText, () => replacement);
}

/** Describes the net effect of every change a batch requested for one file. */
function patchOperation(file: StagedFile): string {
  if (file.content === file.original) return "unchanged";
  if (file.original === null) return "created";
  return file.content === null ? "deleted" : "replaced";
}

function argumentObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ActionError("invalid_arguments", "Action arguments must be an object");
  return value as Record<string, unknown>;
}

function requiredStringValue(value: unknown, name: string): string {
  if (typeof value !== "string" || !value) throw new ActionError("invalid_arguments", `${name} must be a non-empty string`);
  return value;
}

function optionalStringValue(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredStringValue(value, name);
}

function nullableStringValue(value: unknown, name: string): string | null {
  if (value === null || typeof value === "string") return value;
  throw new ActionError("invalid_arguments", `${name} must be a string or null`);
}

function optionalPositiveInteger(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new ActionError("invalid_arguments", `${name} must be a positive integer`);
  return value;
}

function optionalBoundedPositiveInteger(value: unknown, name: string, maximum: number): number | undefined {
  const number = optionalPositiveInteger(value, name);
  if (number !== undefined && number > maximum) throw new ActionError("invalid_arguments", `${name} must not exceed ${maximum}`);
  return number;
}

function objectSchema(properties: Record<string, JsonValue>, required: string[] = []): { [key: string]: JsonValue } {
  return { type: "object", additionalProperties: false, properties, ...(required.length === 0 ? {} : { required }) };
}

function requiredString(description: string): { [key: string]: JsonValue } {
  return { type: "string", description };
}

function optionalString(description: string): { [key: string]: JsonValue } {
  return { type: "string", description };
}

function optionalInteger(description: string): { [key: string]: JsonValue } {
  return { type: "integer", minimum: 1, description };
}

function optionalBoundedInteger(description: string): { [key: string]: JsonValue } {
  return { type: "integer", minimum: 1, maximum: 10, description };
}

function optionalEnum(description: string, values: string[]): { [key: string]: JsonValue } {
  return { type: "string", enum: values, description };
}
