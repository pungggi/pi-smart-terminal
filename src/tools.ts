/**
 * terminal_* tools for pi, backed by the shared SessionManager.
 *
 * Mirrors the smart-terminal-mcp tool surface, but as native pi tools:
 * full TypeBox schemas, pi dynamic tool loading instead of the
 * terminal_extra meta-tool, and the same JSON payload shapes agents
 * already know from the MCP variants.
 *
 * pi 0.99+ integration:
 *  - every tool declares `outputSchema` and returns `structuredContent`,
 *    so codemode scripts and nested ctx.executeTool() callers receive
 *    typed JSON instead of parsing text content;
 *  - all tools share the `smart-terminal` namespace (searchTools() /
 *    describeNamespace() discover them as one group);
 *  - `annotations` carry MCP-style hints (read-only observers vs the
 *    destructive terminal_stop) for permission extensions;
 *  - only the tools sessions reach for most are declared to the model up
 *    front (DIRECT_TOOLS). The rest register with a non-declared exposure
 *    (CODEMODE_TOOLS, EXTRA_TOOLS), which keeps their schemas out of every
 *    prompt while codemode scripts, tool_search, the terminal_tools loader
 *    and the `declaredTools` / `allToolsActive` settings still reach them.
 */

import type {
	AgentToolResult,
	ExtensionAPI,
	ToolAnnotations,
	ToolNamespace,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/**
 * typebox-native string-enum schema builder.
 *
 * pi-ai's StringEnum switched to @earendil-works/pi-schema types in 1.6.0,
 * which breaks typebox's Static inference inside Type.Object (affected
 * properties degrade to unknown/{}). registerTool still expects a typebox
 * TSchema, so we keep the same { type: "string", enum: [...] } wire shape
 * that pi-ai's version emits (provider-compatible, no anyOf/const).
 */
function StringEnum<T extends readonly string[]>(
	values: T,
	options?: { description?: string },
) {
	return Type.Unsafe<T[number]>({
		type: "string",
		enum: [...values],
		...(options?.description !== undefined ? { description: options.description } : {}),
	});
}

import {
	DEFAULT_EXEC_MAX_LINES,
	DEFAULT_EXEC_MAX_BYTES,
	DEFAULT_HISTORY_LIMIT,
	DEFAULT_MAX_OUTPUT_BYTES,
	DEFAULT_PAGE_SIZE,
	DEFAULT_READ_MAX_LINES,
	DEFAULT_TIMEOUT_MS,
	SUPPORTED_KEYS,
	execAndDiff,
	execWithRetry,
	paginateOutput,
	runCommand,
	summarizeCommandOutput,
} from "./core.js";
import { DEFAULT_CONFIG, mergeConfig, type SmartTerminalConfig } from "./config.js";
import { clearAgentSession, ensureManager } from "./runtime.js";
import { getResolvedShell, sessionShell } from "./shell.js";
import { assertPagedCommandIsReadOnly } from "./command-guards.js";

/**
 * Declared to the model from the start (default exposure). Sessions reach for
 * these in almost every turn, so routing them through a script or the loader
 * would cost more than their schemas do.
 */
export const DIRECT_TOOLS = ["terminal_run", "terminal_exec", "terminal_read"] as const;

/**
 * Session controls, exposure "codemode": callable from codemode scripts as
 * soon as they are registered, declared to the model only once something
 * declares them (terminal_tools loader, tool_search, `declaredTools` or
 * `allToolsActive` setting). Their schemas stay out of the prompt until a
 * session needs them.
 */
export const CODEMODE_TOOLS = [
	"terminal_start",
	"terminal_write",
	"terminal_wait",
	"terminal_stop",
	"terminal_list",
] as const;

/**
 * Extras, exposure "deferred": reached like CODEMODE_TOOLS, but the codemode
 * prompt section lists only their namespace, never their declarations.
 */
export const EXTRA_TOOLS = [
	"terminal_run_paged",
	"terminal_retry",
	"terminal_diff",
	"terminal_resize",
	"terminal_send_key",
	"terminal_get_history",
	"terminal_write_file",
	"terminal_watch",
] as const;

/** The tools `terminal_tools` can declare on demand. */
export const LOADABLE_TOOLS = [...CODEMODE_TOOLS, ...EXTRA_TOOLS] as const;

/** Every session tool. The `terminal_tools` loader is not part of the family. */
export const ALL_TOOL_NAMES = [...DIRECT_TOOLS, ...CODEMODE_TOOLS, ...EXTRA_TOOLS] as const;

/**
 * Namespace for codemode discovery: the codemode prompt section lists it in
 * one line, and `api("smart-terminal")` shows the tools.
 */
export const TERMINAL_NAMESPACE: ToolNamespace = {
	name: "smart-terminal",
	// The tools are named terminal_*: scripts looking the family up by that
	// spelling find it too.
	aliases: ["terminal"],
	// The one line the codemode prompt section shows for the whole family, so
	// it names what the undeclared tools can do.
	description:
		"Persistent PTY terminal sessions: start, write to, wait on, list and stop sessions; shell cwd, environment and background processes survive across tool calls.",
	// Kept short on purpose: codemode shows namespace instructions of up to
	// 400 characters in every api() answer, longer ones only on request.
	instructions: [
		"Persistent PTY sessions: cwd, env and background processes survive across calls.",
		"Use sessionId from terminal_start or terminal_sessions.",
		"Prefer bash/terminal_exec for shell chains; terminal_run is for direct binaries (not powershell -Command / bash -c).",
		"Read incrementally with terminal_read `since`.",
		"terminal_wait matches NEW output only.",
		"terminal_stop kills the process group.",
	].join(" "),
};

/** MCP-style hints for permission extensions. */
const ANNOTATION_READ_ONLY: ToolAnnotations = { readOnlyHint: true };
const ANNOTATION_MUTATING: ToolAnnotations = { destructiveHint: false, openWorldHint: false };
const ANNOTATION_EXEC: ToolAnnotations = { destructiveHint: false, openWorldHint: true };
const ANNOTATION_DESTRUCTIVE: ToolAnnotations = { destructiveHint: true, openWorldHint: true };

/**
 * The one SessionManager for this process (pinned shell-args session class).
 * Kept as a function so call sites read `manager()` unchanged.
 */
const manager = ensureManager;

/**
 * Model-facing content stays the JSON text (unchanged behavior); programmatic
 * callers (codemode scripts, nested ctx.executeTool) additionally receive the
 * payload as structuredContent matching the tool's outputSchema.
 */
function structured(payload: unknown, isError = false): AgentToolResult {
	const result: AgentToolResult = {
		content: [{ type: "text", text: JSON.stringify(payload) }],
		details: {},
		structuredContent: payload as never,
	};
	if (isError) result.isError = true;
	return result;
}

/**
 * smart-terminal-mcp reports overall outcome in `ok`; fall back to legacy `success.ok` if absent.
 */
function runCommandFailed(result: { ok?: boolean; success?: { ok: boolean } }): boolean {
	return typeof result.ok === "boolean" ? !result.ok : result.success ? !result.success.ok : false;
}

const num = (opts: { min: number; max?: number; description?: string }) =>
	Type.Optional(Type.Number({ ...opts }));

// --- Shared output schema fragments (mirror smart-terminal-mcp result types) ---

const execResultSchema = Type.Object({
	output: Type.String(),
	exitCode: Type.Union([Type.Number(), Type.Null()]),
	cwd: Type.Union([Type.String(), Type.Null()]),
	timedOut: Type.Boolean(),
	quietExited: Type.Optional(Type.Boolean()),
	hint: Type.Optional(Type.String()),
});

const runCommandResultSchema = Type.Object({
	ok: Type.Optional(Type.Boolean()),
	cmd: Type.String(),
	args: Type.Array(Type.String()),
	exitCode: Type.Union([Type.Number(), Type.Null()]),
	timedOut: Type.Boolean(),
	killed: Type.Boolean(),
	durationMs: Type.Number(),
	stdout: Type.Object({ raw: Type.String(), parsed: Type.Unknown() }),
	stderr: Type.Object({ raw: Type.String(), parsed: Type.Unknown() }),
	parsing: Type.Optional(Type.Union([Type.Object({ parser: Type.String() }), Type.Null()])),
	summary: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	success: Type.Optional(Type.Object({ ok: Type.Boolean(), reason: Type.String() })),
});

const sessionInfoSchema = Type.Object({
	id: Type.String(),
	name: Type.Union([Type.String(), Type.Null()]),
	cwd: Type.String(),
	alive: Type.Boolean(),
	busy: Type.Boolean(),
	shell: Type.Optional(Type.String()),
	shellType: Type.Optional(Type.String()),
	cols: Type.Optional(Type.Number()),
	rows: Type.Optional(Type.Number()),
	createdAt: Type.Optional(Type.String()),
	lastActivity: Type.Optional(Type.String()),
	idleSeconds: Type.Optional(Type.Number()),
});

export function registerTerminalTools(
	pi: ExtensionAPI,
	config: SmartTerminalConfig = DEFAULT_CONFIG,
	options: { loaderExposure?: LoaderExposure } = {},
): void {
	// --- terminal_start ---
	pi.registerTool({
		name: "terminal_start",
		label: "Terminal start",
		description:
			"Start a new interactive terminal session (auto-detects the shell, or follows the PI_TERMINAL_SHELL / defaultShell pin). Returns sessionId.",
		promptSnippet: "Start persistent interactive terminal sessions",
		namespace: TERMINAL_NAMESPACE,
		exposure: "codemode",
		annotations: ANNOTATION_MUTATING,
		outputSchema: Type.Object({
			sessionId: Type.String(),
			shell: Type.String(),
			shellType: Type.String(),
			cwd: Type.String(),
			banner: Type.String(),
		}),
		parameters: Type.Object({
			shell: Type.Optional(Type.String({ description: "Shell executable; omit to auto-detect" })),
			cols: num({ min: 20, max: 500 }),
			rows: num({ min: 5, max: 200 }),
			cwd: Type.Optional(Type.String()),
			name: Type.Optional(Type.String()),
			env: Type.Optional(Type.Record(Type.String(), Type.String())),
		}),
		async execute(_id, params) {
			// No shell argument → the process-wide pin (same decision the bash
			// override makes), so every session in this pi process agrees on one
			// shell. Resolved outside the try: an invalid pin must surface its own
			// actionable error, not the "omit the shell parameter" hint below.
			const pinnedShell = params.shell ?? sessionShell(getResolvedShell(config.defaultShell));
			try {
				const session = await manager().create({
					shell: pinnedShell,
					cols: params.cols ?? 120,
					rows: params.rows ?? 30,
					cwd: params.cwd,
					name: params.name,
					env: params.env,
				});
				const banner = await session.waitForBanner();
				return structured({
					sessionId: session.id,
					shell: session.shell,
					shellType: session.shellType,
					cwd: session.cwd,
					banner: banner || "(no banner)",
				});
			} catch (err) {
				const hint = params.shell
					? "\n\nHint: call terminal_start with NO shell parameter to auto-detect the best available shell."
					: "";
				throw new Error(`${(err as Error).message}${hint}`);
			}
		},
	});

	// --- terminal_exec ---
	pi.registerTool({
		name: "terminal_exec",
		label: "Terminal exec",
		description:
			"Run a command in a session and wait for completion (marker-based). Reports exit code and current directory. Multi-line here-strings (@'...'@) and heredocs (<<EOF) are rejected — they never survive the PTY; write the payload to a file (terminal_write_file) and pass --body-file / < file / Get-Content instead.",
		promptSnippet: "Run commands in a persistent terminal session",
		namespace: TERMINAL_NAMESPACE,
		annotations: ANNOTATION_EXEC,
		outputSchema: execResultSchema,
		parameters: Type.Object({
			sessionId: Type.String(),
			command: Type.String(),
			timeout: num({ min: 1000, max: 600000 }),
			maxLines: num({ min: 10, max: 10000 }),
			maxOutputBytes: num({ min: 1024, max: 1048576, description: "Total output byte cap (head+notice+tail when exceeded)" }),
			quietExitMs: num({ min: 500, max: 600000, description: "Exit if silent for N ms" }),
			minOutputBytes: num({ min: 0, description: "Min bytes before quiet exit" }),
		}),
		async execute(_id, params) {
			const session = manager().get(params.sessionId);
			const result = await session.exec({
				command: params.command,
				timeout: params.timeout ?? 30000,
				maxLines: params.maxLines ?? DEFAULT_EXEC_MAX_LINES,
				maxOutputBytes: params.maxOutputBytes ?? DEFAULT_EXEC_MAX_BYTES,
				quietExitMs: params.quietExitMs,
				minOutputBytes: params.minOutputBytes ?? 1,
			});
			return structured(result);
		},
	});

	// --- terminal_run ---
	pi.registerTool({
		name: "terminal_run",
		label: "Terminal run",
		description: "Run a binary directly (no PTY/session). shell=true for pipes/built-ins; uses cwd.",
		promptSnippet: "Run one-shot binaries directly with structured output",
		promptGuidelines: [
			"Use terminal_run for direct binaries (e.g. cmd: \"git\", args: [\"status\"]), not to wrap shell chains in powershell.exe -Command or bash -c: use bash (or terminal_exec when you need maxOutputBytes) for shell syntax and persistent sessions. Pass cwd instead of Set-Location/cd.",
		],
		namespace: TERMINAL_NAMESPACE,
		annotations: ANNOTATION_EXEC,
		outputSchema: runCommandResultSchema,
		parameters: Type.Object({
			cmd: Type.String(),
			args: Type.Optional(Type.Array(Type.String())),
			cwd: Type.Optional(Type.String()),
			timeout: num({ min: 1000, max: 600000 }),
			maxOutputBytes: num({ min: 1024, max: 1048576 }),
			parse: Type.Optional(Type.Boolean({ description: "Parse structured output" })),
			parseOnly: Type.Optional(Type.Boolean({ description: "Omit raw when parsed" })),
			summary: Type.Optional(Type.Boolean()),
			successExitCode: Type.Optional(Type.Union([Type.Number(), Type.Null()], { description: "null=any" })),
			successFile: Type.Optional(Type.String()),
			successFilePattern: Type.Optional(Type.String({ description: "Regex" })),
			shell: Type.Optional(Type.Boolean({ description: "Run via system shell" })),
		}),
		async execute(_id, params) {
			const result = await runCommand({
				cmd: params.cmd,
				args: params.args ?? [],
				cwd: params.cwd,
				timeout: params.timeout ?? DEFAULT_TIMEOUT_MS,
				maxOutputBytes: params.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
				parse: params.parse ?? true,
				parseOnly: params.parseOnly ?? false,
				summary: params.summary ?? false,
				successExitCode: params.successExitCode === undefined ? 0 : params.successExitCode,
				successFile: params.successFile,
				successFilePattern: params.successFilePattern,
				shell: params.shell ?? false,
			});
			// Non-zero exit / timeout / failed success-criteria: an error result
			// for the model (like pi's built-in bash), while scripts still get
			// the full structuredContent.
			return structured(result, runCommandFailed(result));
		},
	});

	// --- terminal_read ---
	pi.registerTool({
		name: "terminal_read",
		label: "Terminal read",
		description: "Read new output from a session. Pass `since` (byte position) for incremental reads.",
		promptSnippet: "Read incremental output from terminal sessions",
		namespace: TERMINAL_NAMESPACE,
		annotations: ANNOTATION_READ_ONLY,
		outputSchema: Type.Object({
			output: Type.String(),
			timedOut: Type.Boolean(),
			position: Type.Number(),
			truncated: Type.Optional(Type.Boolean()),
		}),
		parameters: Type.Object({
			sessionId: Type.String(),
			timeout: num({ min: 500, max: 300000 }),
			idleTimeout: num({ min: 100, max: 10000, description: "Must be < timeout" }),
			maxLines: num({ min: 10, max: 10000 }),
			since: num({ min: 0, description: "Byte position for incremental read" }),
		}),
		async execute(_id, params) {
			const session = manager().get(params.sessionId);
			const result = await session.read({
				timeout: params.timeout ?? 30000,
				idleTimeout: params.idleTimeout ?? 500,
				maxLines: params.maxLines ?? DEFAULT_READ_MAX_LINES,
				since: params.since,
			});
			return structured(result);
		},
	});

	// --- terminal_write ---
	pi.registerTool({
		name: "terminal_write",
		label: "Terminal write",
		description: "Write raw data to a session (prompts, REPLs). Interprets \\r \\n \\t escapes.",
		promptSnippet: "Write raw input into terminal sessions",
		namespace: TERMINAL_NAMESPACE,
		exposure: "codemode",
		annotations: ANNOTATION_EXEC,
		outputSchema: Type.Object({
			success: Type.Boolean(),
			sessionId: Type.String(),
		}),
		parameters: Type.Object({
			sessionId: Type.String(),
			data: Type.String(),
		}),
		async execute(_id, params) {
			const session = manager().get(params.sessionId);
			session.write(
				params.data.replace(/\\r/g, "\r").replace(/\\n/g, "\n").replace(/\\t/g, "\t"),
			);
			return structured({ success: true, sessionId: params.sessionId });
		},
	});

	// --- terminal_wait ---
	pi.registerTool({
		name: "terminal_wait",
		label: "Terminal wait",
		description:
			"Wait for a pattern in NEW session output (echoed input never matches). Use instead of poll loops.",
		promptSnippet: "Wait for patterns in terminal output instead of polling",
		namespace: TERMINAL_NAMESPACE,
		exposure: "codemode",
		annotations: ANNOTATION_READ_ONLY,
		outputSchema: Type.Object({
			output: Type.String(),
			matched: Type.Boolean(),
			timedOut: Type.Boolean(),
			// Present with smart-terminal-mcp >= 1.2.40; optional so older ^1.2.x installs still validate.
			position: Type.Optional(Type.Number()),
		}),
		parameters: Type.Object({
			sessionId: Type.String(),
			pattern: Type.String(),
			timeout: num({ min: 1000, max: 600000 }),
			returnMode: Type.Optional(StringEnum(["tail", "full", "match-only"] as const)),
			tailLines: num({ min: 1, max: 1000 }),
			since: Type.Optional(
				num({
					min: 0,
					description: "Char position to match after; default is the stream end at call time",
				}),
			),
		}),
		async execute(_id, params) {
			const session = manager().get(params.sessionId);
			const result = await session.waitForPattern({
				pattern: params.pattern,
				timeout: params.timeout ?? 30000,
				returnMode: params.returnMode ?? "tail",
				tailLines: params.tailLines ?? 50,
				since: params.since,
			});
			// The pattern never appeared: report failure (with the tail as data).
			return structured(result, !result.matched);
		},
	});

	// --- terminal_stop ---
	pi.registerTool({
		name: "terminal_stop",
		label: "Terminal stop",
		description: "Stop a session. Optionally return a tail snapshot and/or write a transcript to disk.",
		promptSnippet: "Stop terminal sessions, optionally snapshotting output",
		namespace: TERMINAL_NAMESPACE,
		exposure: "codemode",
		annotations: ANNOTATION_DESTRUCTIVE,
		outputSchema: Type.Object({
			success: Type.Boolean(),
			message: Type.String(),
			snapshot: Type.Optional(
				Type.Object({ text: Type.String(), lineCount: Type.Number(), totalLines: Type.Number() }),
			),
			transcript: Type.Optional(Type.Object({ path: Type.String(), bytes: Type.Number() })),
		}),
		parameters: Type.Object({
			sessionId: Type.String(),
			snapshotLines: num({ min: 0, max: 2000, description: "Return last N lines (0 = none)" }),
			transcriptPath: Type.Optional(Type.String({ description: "Write history to this path" })),
		}),
		async execute(_id, params) {
			const m = manager();
			const session = m.get(params.sessionId);
			const snapshotLines = params.snapshotLines ?? 0;

			let snapshot: { text: string; lineCount: number; totalLines: number } | null = null;
			if (snapshotLines > 0) {
				const hist = session.getHistory({ offset: 0, limit: snapshotLines, format: "text" });
				snapshot = {
					text: hist.text,
					lineCount: hist.returnedTo - hist.returnedFrom,
					totalLines: hist.totalLines,
				};
			}

			let transcript: { path: string; bytes: number } | null = null;
			if (params.transcriptPath) {
				const { writeFile, mkdir } = await import("node:fs/promises");
				const { resolve, dirname } = await import("node:path");
				const absolutePath = resolve(params.transcriptPath);
				await mkdir(dirname(absolutePath), { recursive: true });
				const full = session.getHistory({ offset: 0, limit: 10000, format: "text" });
				await writeFile(absolutePath, full.text, "utf-8");
				transcript = { path: absolutePath, bytes: Buffer.byteLength(full.text) };
			}

			m.stop(params.sessionId);
			clearAgentSession(params.sessionId);
			return structured({
				success: true,
				message: `Session ${params.sessionId} stopped.`,
				...(snapshot && { snapshot }),
				...(transcript && { transcript }),
			});
		},
	});

	// --- terminal_list ---
	pi.registerTool({
		name: "terminal_list",
		label: "Terminal list",
		description: "List active terminal sessions (id, cwd, busy, alive).",
		promptSnippet: "List active terminal sessions",
		namespace: TERMINAL_NAMESPACE,
		exposure: "codemode",
		annotations: ANNOTATION_READ_ONLY,
		outputSchema: Type.Object({
			sessions: Type.Array(sessionInfoSchema),
			count: Type.Number(),
		}),
		parameters: Type.Object({
			verbose: Type.Optional(Type.Boolean()),
		}),
		async execute(_id, params) {
			const sessions = manager().list({ verbose: params.verbose ?? true });
			return structured({ sessions, count: sessions.length });
		},
	});

	// ---- Extra tools: exposure "deferred" — never auto-declared to the model;
	// ---- callable by codemode scripts, findable by tool_search, activated by
	// ---- the terminal_tools loader or defaultTools/--tools pins. ----

	pi.registerTool({
		name: "terminal_run_paged",
		label: "Terminal run paged",
		description:
			"Run a read-only command (git branch/diff/log/ls-files/remote/rev-parse/status, tasklist, where, which) and return one page of output.",
		namespace: TERMINAL_NAMESPACE,
		annotations: ANNOTATION_READ_ONLY,
		exposure: "deferred",
		outputSchema: Type.Intersect([
			runCommandResultSchema,
			Type.Object({
				pageInfo: Type.Object({
					page: Type.Number(),
					pageSize: Type.Number(),
					totalLines: Type.Number(),
					hasNext: Type.Boolean(),
				}),
			}),
		]),
		parameters: Type.Object({
			cmd: Type.String(),
			args: Type.Optional(Type.Array(Type.String())),
			cwd: Type.Optional(Type.String()),
			timeout: num({ min: 1000, max: 600000 }),
			maxOutputBytes: num({ min: 1024, max: 1048576 }),
			page: num({ min: 0 }),
			pageSize: num({ min: 1, max: 1000 }),
			summary: Type.Optional(Type.Boolean()),
		}),
		async execute(_id, params) {
			assertPagedCommandIsReadOnly(params.cmd, params.args ?? []);
			const result = await runCommand({
				cmd: params.cmd,
				args: params.args ?? [],
				cwd: params.cwd,
				timeout: params.timeout ?? DEFAULT_TIMEOUT_MS,
				maxOutputBytes: params.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
				parse: params.summary ?? false,
			});
			const pagination = paginateOutput(result.stdout.raw, {
				page: params.page ?? 0,
				pageSize: params.pageSize ?? DEFAULT_PAGE_SIZE,
			});
			return structured(
				{
					...result,
					stdout: { raw: pagination.pageText, parsed: null },
					pageInfo: {
						page: pagination.page,
						pageSize: pagination.pageSize,
						totalLines: pagination.totalLines,
						hasNext: pagination.hasNext,
					},
				},
				runCommandFailed(result),
			);
		},
	});

	pi.registerTool({
		name: "terminal_retry",
		label: "Terminal retry",
		description: "Retry a command in a session with bounded backoff and optional success matching.",
		namespace: TERMINAL_NAMESPACE,
		annotations: ANNOTATION_EXEC,
		exposure: "deferred",
		outputSchema: Type.Intersect([
			execResultSchema,
			Type.Object({
				attempts: Type.Number(),
				retryLog: Type.Array(Type.String()),
			}),
		]),
		parameters: Type.Object({
			sessionId: Type.String(),
			command: Type.String(),
			maxRetries: num({ min: 0, max: 10 }),
			backoff: Type.Optional(StringEnum(["fixed", "exponential", "linear"] as const)),
			delayMs: num({ min: 10, max: 60000 }),
			timeout: num({ min: 1000, max: 600000 }),
			maxLines: num({ min: 10, max: 10000 }),
			successExitCode: Type.Optional(Type.Union([Type.Number(), Type.Null()], { description: "null=any" })),
			successPattern: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "Regex" })),
		}),
		async execute(_id, params) {
			const session = manager().get(params.sessionId);
			const result = await execWithRetry(session, {
				command: params.command,
				maxRetries: params.maxRetries ?? 3,
				backoff: params.backoff ?? "exponential",
				delayMs: params.delayMs ?? 1000,
				timeout: params.timeout ?? 30000,
				maxLines: params.maxLines ?? DEFAULT_EXEC_MAX_LINES,
				successExitCode: params.successExitCode === undefined ? 0 : params.successExitCode,
				successPattern: params.successPattern ?? null,
			});
			return structured(result);
		},
	});

	pi.registerTool({
		name: "terminal_diff",
		label: "Terminal diff",
		description: "Run two commands in a session and return a unified diff of their outputs.",
		namespace: TERMINAL_NAMESPACE,
		annotations: ANNOTATION_EXEC,
		exposure: "deferred",
		outputSchema: Type.Object({
			commandA: Type.String(),
			commandB: Type.String(),
			diff: Type.String(),
			changed: Type.Boolean(),
			stats: Type.Object({ added: Type.Number(), removed: Type.Number() }),
		}),
		parameters: Type.Object({
			sessionId: Type.String(),
			commandA: Type.String(),
			commandB: Type.String(),
			timeout: num({ min: 1000, max: 600000 }),
			maxLines: num({ min: 10, max: 10000 }),
			contextLines: num({ min: 0, max: 20 }),
		}),
		async execute(_id, params) {
			const session = manager().get(params.sessionId);
			const result = await execAndDiff(session, {
				commandA: params.commandA,
				commandB: params.commandB,
				timeout: params.timeout ?? 30000,
				maxLines: params.maxLines ?? DEFAULT_EXEC_MAX_LINES,
				contextLines: params.contextLines ?? 3,
			});
			return structured(result);
		},
	});

	pi.registerTool({
		name: "terminal_resize",
		label: "Terminal resize",
		description: `Resize a session's terminal dimensions.`,
		namespace: TERMINAL_NAMESPACE,
		annotations: ANNOTATION_MUTATING,
		exposure: "deferred",
		outputSchema: Type.Object({
			success: Type.Boolean(),
			cols: Type.Number(),
			rows: Type.Number(),
		}),
		parameters: Type.Object({
			sessionId: Type.String(),
			cols: Type.Number({ minimum: 20, maximum: 500 }),
			rows: Type.Number({ minimum: 5, maximum: 200 }),
		}),
		async execute(_id, params) {
			const session = manager().get(params.sessionId);
			session.resize(params.cols, params.rows);
			return structured({ success: true, cols: params.cols, rows: params.rows });
		},
	});

	pi.registerTool({
		name: "terminal_send_key",
		label: "Terminal send key",
		description: `Send a special key to a session. Supported: ${SUPPORTED_KEYS.join(", ")}.`,
		namespace: TERMINAL_NAMESPACE,
		annotations: ANNOTATION_EXEC,
		exposure: "deferred",
		outputSchema: Type.Object({
			success: Type.Boolean(),
			key: Type.String(),
		}),
		parameters: Type.Object({
			sessionId: Type.String(),
			key: Type.String(),
		}),
		async execute(_id, params) {
			const session = manager().get(params.sessionId);
			session.sendKey(params.key);
			return structured({ success: true, key: params.key });
		},
	});

	pi.registerTool({
		name: "terminal_get_history",
		label: "Terminal history",
		description: "Get past output from a session without consuming it (offset = lines from the end).",
		namespace: TERMINAL_NAMESPACE,
		annotations: ANNOTATION_READ_ONLY,
		exposure: "deferred",
		outputSchema: Type.Union([
			Type.Object({
				sessionId: Type.String(),
				lines: Type.Array(Type.String()),
				totalLines: Type.Number(),
				returnedFrom: Type.Number(),
				returnedTo: Type.Number(),
			}),
			Type.Object({
				sessionId: Type.String(),
				text: Type.String(),
				totalLines: Type.Number(),
				returnedFrom: Type.Number(),
				returnedTo: Type.Number(),
			}),
		]),
		parameters: Type.Object({
			sessionId: Type.String(),
			offset: num({ min: 0 }),
			maxLines: num({ min: 1, max: 10000 }),
			format: Type.Optional(StringEnum(["lines", "text"] as const)),
		}),
		async execute(_id, params) {
			const session = manager().get(params.sessionId);
			const result = session.getHistory({
				offset: params.offset ?? 0,
				limit: params.maxLines ?? DEFAULT_HISTORY_LIMIT,
				format: params.format ?? "lines",
			});
			return structured({ sessionId: params.sessionId, ...result });
		},
	});

	pi.registerTool({
		name: "terminal_write_file",
		label: "Terminal write file",
		description: "Write content to a file relative to a session's cwd (respects the session's drifted directory).",
		namespace: TERMINAL_NAMESPACE,
		annotations: ANNOTATION_DESTRUCTIVE,
		exposure: "deferred",
		outputSchema: Type.Object({
			success: Type.Boolean(),
			path: Type.String(),
			size: Type.Number(),
			append: Type.Boolean(),
		}),
		parameters: Type.Object({
			sessionId: Type.String(),
			path: Type.String(),
			content: Type.String(),
			encoding: Type.Optional(StringEnum(["utf-8", "ascii", "base64", "hex", "latin1"] as const)),
			append: Type.Optional(Type.Boolean()),
		}),
		async execute(_id, params) {
			const { writeFile, appendFile, mkdir } = await import("node:fs/promises");
			const { resolve, dirname } = await import("node:path");
			const session = manager().get(params.sessionId);
			const absolutePath = resolve(session.cwd, params.path);
			await mkdir(dirname(absolutePath), { recursive: true });
			const encoding = (params.encoding ?? "utf-8") as BufferEncoding;
			if (params.append ?? false) await appendFile(absolutePath, params.content, encoding);
			else await writeFile(absolutePath, params.content, encoding);
			return structured({
				success: true,
				path: absolutePath,
				size: Buffer.byteLength(params.content, encoding),
				append: params.append ?? false,
			});
		},
	});

	pi.registerTool({
		name: "terminal_watch",
		label: "Terminal watch",
		description: "Event-driven monitor: returns when a trigger pattern matches, output goes quiet, timeout, or the session exits.",
		namespace: TERMINAL_NAMESPACE,
		annotations: ANNOTATION_READ_ONLY,
		exposure: "deferred",
		outputSchema: Type.Object({
			reason: StringEnum(["trigger", "quiet", "timeout", "exit"] as const),
			triggerId: Type.Optional(Type.String()),
			matchedLine: Type.Optional(Type.String()),
			context: Type.Optional(Type.Array(Type.String())),
			position: Type.Number(),
			timedOut: Type.Boolean(),
		}),
		parameters: Type.Object({
			sessionId: Type.String(),
			triggers: Type.Array(
				Type.Object({
					id: Type.String({ description: "Trigger label, returned in response" }),
					pattern: Type.String({ description: "Regex or literal pattern" }),
					isRegex: Type.Optional(Type.Boolean()),
					cooldownMs: num({ min: 0, description: "Min ms between matches" }),
				}),
				{ minItems: 1, maxItems: 10 },
			),
			timeout: num({ min: 1000, max: 3600000 }),
			quietExitMs: num({ min: 0, description: "Exit if no output for N ms" }),
			contextLines: num({ min: 0, max: 50, description: "Context lines before match" }),
			since: num({ min: 0, description: "Match after byte position" }),
		}),
		async execute(_id, params) {
			const session = manager().get(params.sessionId);
			const result = await session.watch({
				triggers: params.triggers,
				timeout: params.timeout ?? 60000,
				quietExitMs: params.quietExitMs,
				contextLines: params.contextLines ?? 3,
				since: params.since,
			});
			// Nothing matched within the window: failure with the tail as data.
			return structured(result, result.reason === "timeout");
		},
	});

	registerToolLoader(pi, options.loaderExposure ?? "direct");
}

/**
 * Exposure of the `terminal_tools` loader: declared to the model, or
 * script-callable only.
 */
export type LoaderExposure = "direct" | "codemode";

/**
 * terminal_tools: pi-native loader (replaces the MCP terminal_extra
 * meta-tool). Declares the tools of {@link LOADABLE_TOOLS} on demand, so a
 * model without codemode still reaches the whole family through one small
 * schema. Registering it again with another exposure replaces the earlier one.
 */
export function registerToolLoader(pi: ExtensionAPI, exposure: LoaderExposure): void {
	pi.registerTool({
		name: "terminal_tools",
		label: "Terminal tools",
		description: `Load additional terminal tools on demand. Available: ${LOADABLE_TOOLS.join(", ")}.`,
		promptSnippet: "Load additional terminal tools on demand",
		promptGuidelines: [
			"Activate the other terminal tools with terminal_tools (see its description) before calling them directly.",
		],
		namespace: TERMINAL_NAMESPACE,
		exposure,
		annotations: ANNOTATION_MUTATING,
		outputSchema: Type.Union([
			Type.Object({ tools: Type.Array(Type.Object({ name: Type.String(), description: Type.String() })) }),
			Type.Object({
				activated: Type.Array(Type.String()),
				alreadyActive: Type.Array(Type.String()),
			}),
		]),
		parameters: Type.Object({
			list: Type.Optional(Type.Boolean({ description: "List loadable tools with descriptions" })),
			names: Type.Optional(Type.Array(Type.String(), { description: "Tool names to activate" })),
		}),
		async execute(_id, params) {
			if (params.list) {
				const catalog = LOADABLE_TOOLS.map((name) => {
					const tool = pi.getAllTools().find((t) => t.name === name);
					return { name, description: tool?.description ?? "" };
				});
				return structured({ tools: catalog });
			}

			const requested = params.names ?? [];
			const invalid = requested.filter((n) => !(LOADABLE_TOOLS as readonly string[]).includes(n));
			if (invalid.length > 0) {
				throw new Error(`Unknown or non-loadable tools: ${invalid.join(", ")}. Available: ${LOADABLE_TOOLS.join(", ")}`);
			}

			const active = pi.getActiveTools();
			const added = requested.filter((n) => !active.includes(n));
			if (added.length > 0) {
				pi.setActiveTools([...new Set([...active, ...added])]);
			}

			return structured({
				activated: added,
				alreadyActive: requested.filter((n) => active.includes(n)),
			});
		},
	});
}

/**
 * Initial active-set policy. Tools with a non-declared exposure are never
 * auto-declared, so by default they stay dormant (codemode scripts and
 * tool_search still reach them). Two settings declare them upfront instead,
 * because a `defaultTools` or `--tools` pin cannot: pi drops such names until
 * the tool is registered, and this extension registers its tools in
 * session_start.
 *  - `declaredTools`: the listed terminal tools.
 *  - `allToolsActive`: every loadable tool.
 *
 * Returns the `declaredTools` entries that are not terminal tools, also when
 * `allToolsActive` declares every tool: the user did set these names. A typo
 * such as `terminal_waitt` is thus reported instead of silently ignored, which
 * matters because the tool would simply stay undeclared otherwise.
 */
export function applyInitialActiveTools(
	pi: ExtensionAPI,
	config: Pick<SmartTerminalConfig, "allToolsActive" | "declaredTools">,
): string[] {
	const family = ALL_TOOL_NAMES as readonly string[];
	const isFamily = (name: string) => family.includes(name);
	const active = pi.getActiveTools();
	const wanted = (config.allToolsActive ? [...LOADABLE_TOOLS] : config.declaredTools).filter(isFamily);
	const missing = wanted.filter((name) => !active.includes(name));
	if (missing.length > 0) {
		pi.setActiveTools([...active, ...missing]);
	}
	return config.declaredTools.filter((name) => !isFamily(name));
}
