/**
 * PTY-backed BashOperations for pi's bash tool.
 *
 * Implements the pluggable execution backend contract from
 * @earendil-works/pi-coding-agent so the built-in bash tool keeps its
 * native rendering, truncation and timeout semantics — while every
 * command runs in ONE persistent PTY session (shared with the
 * terminal_* tools and, if enabled, user `!` commands).
 *
 * Error-message protocol expected by pi's bash tool:
 *   - throw Error("aborted")           → "Command aborted"
 *   - throw Error("timeout:<seconds>") → "Command timed out after <s> seconds"
 */

import { spawn } from "node:child_process";
import { win32 } from "node:path";

import type { BashOperations } from "@earendil-works/pi-coding-agent";

import { DEFAULT_MAX_OUTPUT_BYTES, killProcessTree, runCommand } from "./core.js";
import { getOrCreateAgentSession } from "./runtime.js";
import {
	assertSupportedInShell,
	getResolvedShell,
	isWslLauncher,
	sessionShell,
	shellDialect,
	type ResolvedShell,
} from "./shell.js";
import type { SmartTerminalConfig } from "./config.js";

/** Max lines requested from session.exec; pi's accumulator truncates further. */
const EXEC_MAX_LINES = 10000;

/**
 * PSReadLine mishandles fast multi-line writes: each newline acts as Enter,
 * the paste lands out of order and the closing quote never balances — the
 * shell wedges at a `>>` continuation prompt forever. Base64 keeps the
 * payload byte-exact on a single line.
 */
export function toPowershellSingleLine(command: string): string {
	const b64 = Buffer.from(command, "utf8").toString("base64");
	return `iex ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))`;
}

/** True when a command needs the powershell single-line treatment. */
export function needsSingleLine(command: string, shellType: string | undefined): boolean {
	return (shellType === "powershell" || shellType === "cmd") && /[\r\n]/.test(command);
}

/**
 * Byte-exact single-line encoding for `-EncodedCommand`: base64 over UTF-16LE,
 * which is the wire format PowerShell expects. No quoting rules can mangle it,
 * so it is safe for arbitrary payloads in a one-shot (non-PTY) spawn.
 */
export function toPowershellEncodedCommand(script: string): string {
	return Buffer.from(script, "utf16le").toString("base64");
}

/**
 * Environment variable that carries a one-shot command to a bash built for
 * Windows (Git Bash, MSYS2, Cygwin). `bash -c <command>` loses part of it
 * there: such builds cut a quoted argument after about 8 KB and split unquoted
 * ones at newlines, so the end of a long command never ran — with exit code 0
 * (pi #12340). A variable arrives whole or not at all.
 */
export const SHELL_COMMAND_ENV_VAR = "PI_BASH_COMMAND";

/**
 * What runs instead of the command. The same runner as pi's bash tool: it
 * drops the variable before the command runs, so child processes do not
 * inherit it, and `--` keeps a command that starts with `-` from being read
 * as an option of `eval`.
 */
const WINDOWS_ENV_COMMAND_RUNNER =
	`: "\${${SHELL_COMMAND_ENV_VAR}?pi-smart-terminal: the command was not passed in ${SHELL_COMMAND_ENV_VAR}}"; ` +
	`eval -- "unset ${SHELL_COMMAND_ENV_VAR}; $${SHELL_COMMAND_ENV_VAR}"`;

/**
 * One-shot PowerShell script: runs the command and exits with its code.
 *
 * `powershell -Command` reports 0 unless the script calls `exit`, so a failing
 * command would look successful to pi's bash tool. This mirrors the session
 * wrapper in smart-terminal-mcp: derive the code from `$?` / `$LASTEXITCODE`
 * exactly the way the PTY path does, keeping both paths' exit semantics equal.
 */
/**
 * One-shot PowerShell script: runs the command and exits with its code.
 *
 * `powershell -Command` reports 0 unless the script calls `exit`, so a failing
 * command would look successful to pi's bash tool. This mirrors the session
 * wrapper in smart-terminal-mcp: derive the code from `$?` / `$LASTEXITCODE`
 * exactly the way the PTY path does, keeping both paths' exit semantics equal.
 *
 * The first line forces UTF-8 for redirected stdout: Windows PowerShell 5.1
 * writes piped output in the OEM console codepage, which mangles non-ASCII
 * before the bytes ever reach the agent (pwsh 7 already defaults to UTF-8;
 * the assignment is a harmless no-op there). Guarded because the setter needs
 * a console handle, which a windowsHide spawn does not have on some hosts.
 */
export function toPowershellStatelessScript(command: string): string {
	return [
		"try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}",
		"$global:LASTEXITCODE = $null",
		command,
		"$__rc = if ($?) { if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 0 } } " +
			"else { if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 1 } }",
		"exit $__rc",
	].join("\n");
}

export interface StatelessPlan {
	cmd: string;
	args: string[];
	shell: boolean;
	/** Variables for the spawn on top of the environment; carries the command to a Windows bash. */
	env?: Record<string, string>;
}

/**
 * True for a bash built for Windows (Git Bash, MSYS2, Cygwin), which cannot
 * take the command in argv — see SHELL_COMMAND_ENV_VAR. Only for a path: a
 * bare `bash.exe` is whatever the PATH search starts, the WSL launcher
 * included, and that one passes its command line through to WSL.
 */
export function needsCommandEnv(shell: string, platformName: string = process.platform): boolean {
	if (platformName !== "win32" || !win32.isAbsolute(shell)) return false;
	const name = win32.basename(shell).toLowerCase();
	return (name === "bash" || name === "bash.exe") && !isWslLauncher(shell);
}

/**
 * Build the one-shot spawn for the *pinned* shell — the whole point of issue
 * #10: the fallback must never be a different dialect than the session.
 *
 *  - powershell: `-EncodedCommand` (byte-exact, exit code propagated)
 *  - cmd: `shell: true` → %ComSpec%, i.e. cmd.exe itself — identical to the pin
 *  - bash/zsh/fish: `-c <command>` (argv is passed straight to the shell),
 *    except for a bash built for Windows: the command travels in the
 *    environment there (SHELL_COMMAND_ENV_VAR)
 */
export function statelessPlan(
	command: string,
	resolved: ResolvedShell,
	platformName: string = process.platform,
): StatelessPlan {
	switch (resolved.shellType) {
		case "powershell":
			return {
				cmd: resolved.shell,
				args: [
					"-NoLogo",
					"-NoProfile",
					"-NonInteractive",
					"-EncodedCommand",
					toPowershellEncodedCommand(toPowershellStatelessScript(command)),
				],
				shell: false,
			};
		case "cmd":
			return { cmd: command, args: [], shell: true };
		default:
			if (!needsCommandEnv(resolved.shell, platformName)) {
				return { cmd: resolved.shell, args: ["-c", command], shell: false };
			}
			return {
				cmd: resolved.shell,
				args: ["-c", WINDOWS_ENV_COMMAND_RUNNER],
				shell: false,
				env: { [SHELL_COMMAND_ENV_VAR]: command },
			};
	}
}

/** What the one-shot fallback reads from a finished run. */
export interface OneShotResult {
	exitCode: number | null;
	timedOut: boolean;
	stdout: { raw: string };
	stderr: { raw: string };
}

/**
 * Run a one-shot plan. runCommand() takes them all but cannot pass an
 * environment, so a plan that carries one (a Windows bash) is spawned here,
 * with the same output cap and timeout. Whichever hits first kills the shell
 * and settles the run; the command's own children can outlive that under Git
 * Bash, as they can under runCommand().
 */
export function runStatelessPlan(plan: StatelessPlan, cwd: string, timeoutMs: number): Promise<OneShotResult> {
	if (!plan.env) {
		return runCommand({ cmd: plan.cmd, args: plan.args, cwd, timeout: timeoutMs, shell: plan.shell, parse: false });
	}

	return new Promise((resolve, reject) => {
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let collected = 0;
		let timedOut = false;
		let stopped = false;

		const child = spawn(plan.cmd, plan.args, {
			cwd,
			env: { ...process.env, ...plan.env },
			// Elsewhere a group leader, so the kill below reaches its children too.
			detached: process.platform !== "win32",
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
		});

		// Once: the output cap keeps delivering chunks after the first stop.
		const stop = () => {
			if (stopped || !child.pid) return;
			stopped = true;
			if (!killProcessTree(child.pid).ok) child.kill();
			// Git Bash starts a command outside the Windows process tree, where
			// taskkill /T cannot see it. Closing our end of the pipes is what
			// stops a command that writes, and nothing holds "close" open.
			child.stdout?.destroy();
			child.stderr?.destroy();
		};
		const collect = (target: Buffer[], chunk: Buffer) => {
			const remaining = DEFAULT_MAX_OUTPUT_BYTES - collected;
			if (remaining <= 0) {
				stop();
				return;
			}
			const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
			target.push(slice);
			collected += slice.length;
			if (slice.length !== chunk.length) stop();
		};

		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, timeoutMs);

		child.once("error", (err) => {
			clearTimeout(timer);
			reject(new Error(`Failed to start command "${plan.cmd}": ${err.message}`));
		});
		child.stdout?.on("data", (chunk: Buffer) => collect(stdout, chunk));
		child.stderr?.on("data", (chunk: Buffer) => collect(stderr, chunk));
		child.once("close", (exitCode) => {
			clearTimeout(timer);
			resolve({
				exitCode,
				timedOut,
				stdout: { raw: Buffer.concat(stdout).toString("utf8") },
				stderr: { raw: Buffer.concat(stderr).toString("utf8") },
			});
		});
	});
}

export function createPtyBashOperations(config: SmartTerminalConfig): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout }) => {
			const timeoutSecs = timeout;
			// Hard cap: bashTimeoutMs bounds EVERY call, including model-passed
			// timeouts. Models confuse ms/seconds ("30000" for 30 s) — without
			// the clamp that becomes an 8-hour wedge.
			const timeoutMs = Math.min(
				timeoutSecs != null ? timeoutSecs * 1000 : config.bashTimeoutMs,
				config.bashTimeoutMs,
			);

			// Resolve the process-wide shell pin (lazy on purpose: an invalid pin
			// becomes a tool error here, with the fix, instead of a startup crash).
			const resolved = getResolvedShell(config.defaultShell);

			// Reject payloads the pinned shell cannot carry BEFORE any spawn: fail
			// fast and cheap (no PTY wait for a command that cannot succeed).
			assertSupportedInShell(command, resolved.shellType);

			// Fast path: the shared persistent session.
			let session = null;
			try {
				session = await getOrCreateAgentSession({ cwd, shell: sessionShell(resolved) });
			} catch {
				session = null; // e.g. MAX_SESSIONS reached → stateless fallback below
			}

			// Belt and braces: the live session's shell must match the pin (memoized
			// resolution guarantees it, but never let a divergent session run a
			// payload the guard already rejected).
			if (session) assertSupportedInShell(command, session.shellType);

			if (session && !session.busy) {
				const payload = needsSingleLine(command, session.shellType)
					? toPowershellSingleLine(command)
					: command;
				return execInSession(session, payload, { onData, signal, timeoutSecs, timeoutMs });
			}

			// Session busy (background command / parallel bash call) or unavailable:
			// degrade to a stateless one-shot so the call still succeeds — in the
			// SAME shell, with a visible notice instead of a silent dialect switch.
			const reason = session ? "busy" : "unavailable";
			return execStateless(command, cwd, resolved, { onData, signal, timeoutSecs, timeoutMs }, reason);
		},
	};
}

interface ExecContext {
	onData: (data: Buffer) => void;
	signal?: AbortSignal;
	timeoutSecs: number | undefined;
	timeoutMs: number;
}

async function execInSession(
	session: NonNullable<Awaited<ReturnType<typeof getOrCreateAgentSession>>>,
	command: string,
	ctx: ExecContext,
): Promise<{ exitCode: number | null }> {
	const onAbort = () => {
		try {
			session.sendKey("ctrl+c");
		} catch {
			// best-effort interrupt
		}
	};
	ctx.signal?.addEventListener("abort", onAbort, { once: true });

	try {
		const result = await session.exec({
			command,
			timeout: ctx.timeoutMs,
			maxLines: EXEC_MAX_LINES,
		});

		if (ctx.signal?.aborted) throw new Error("aborted");
		if (result.timedOut) {
			// Surface partial output before reporting the timeout, matching
			// the MCP behavior of "still running in the background".
			if (result.output) ctx.onData(Buffer.from(result.output + "\n"));
			throw new Error(`timeout:${Math.max(1, Math.round(ctx.timeoutMs / 1000))}`);
		}

		const text = [result.output, result.quietExited ? result.hint : null].filter(Boolean).join("\n\n");
		if (text.trim()) ctx.onData(Buffer.from(text + "\n"));

		return { exitCode: result.exitCode };
	} finally {
		ctx.signal?.removeEventListener("abort", onAbort);
	}
}

async function execStateless(
	command: string,
	cwd: string,
	resolved: ResolvedShell,
	ctx: ExecContext,
	reason: "busy" | "unavailable",
): Promise<{ exitCode: number | null }> {
	const result = await runStatelessPlan(statelessPlan(command, resolved), cwd, ctx.timeoutMs);

	if (ctx.signal?.aborted) throw new Error("aborted");
	if (result.timedOut) throw new Error(`timeout:${Math.max(1, Math.round(ctx.timeoutMs / 1000))}`);

	// Make the degradation visible: same shell as the session, but a fresh
	// process — cwd/env persistence is gone for this call. Silence here is what
	// made agents re-diagnose a "moving target" (issue #10).
	const notice =
		`[smart-terminal] shared session ${reason}: ran one-shot in ${shellDialect(resolved.shellType)} ` +
		`(${resolved.shell}). Stateless, so cd and env from the shared session do not apply here.`;

	const text = [result.stdout.raw, result.stderr.raw, notice]
		.filter((s) => s.trim())
		.join("\n");
	if (text.trim()) ctx.onData(Buffer.from(text + "\n"));

	return { exitCode: result.exitCode };
}
