import { existsSync } from "node:fs";
import { basename, join, resolve, win32 } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { createPtyBashOperations } from "../src/bash-backend.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { destroyRuntime, runtime } from "../src/runtime.js";
import { SHELL_PIN_ENV, getResolvedShell, pinShell, resetResolvedShell } from "../src/shell.js";

/**
 * End-to-end proof for issue #10: a bash call issued while the shared session
 * is busy must degrade to a one-shot run in the SAME shell, visibly, instead
 * of silently dropping to cmd.exe (Node's platform shell).
 *
 * Spawns real PTYs, so it is Windows/dev-machine only and slower than the
 * unit suite. Timeout is generous: the first call pays the shell banner wait.
 */
const win = process.platform === "win32";

function collect() {
	const chunks: string[] = [];
	return { onData: (b: Buffer) => chunks.push(b.toString("utf8")), text: () => chunks.join("") };
}

/** Wait until the shared session actually holds the busy lock (banner wait varies). */
async function waitForBusy(timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const id = runtime.agentSessionId;
		if (id) {
			try {
				if (runtime.manager?.get(id).busy) return true;
			} catch {
				// session gone — keep polling until the deadline
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return false;
}

describe.runIf(win)("bash override degradation (issue #10)", () => {
	afterAll(() => {
		destroyRuntime();
		resetResolvedShell();
	});

	it(
		"busy-session fallback runs the pinned shell and announces itself",
		{ timeout: 60000 },
		async () => {
			const operations = createPtyBashOperations(DEFAULT_CONFIG);
			const pinned = getResolvedShell(DEFAULT_CONFIG.defaultShell);

			// 1. Normal path: creates the shared agent session (waits for banner).
			const first = collect();
			const slow = operations.exec("Start-Sleep -Seconds 4; Write-Output 'SLOW-DONE'", process.cwd(), {
				onData: first.onData,
				signal: undefined as unknown as AbortSignal,
				timeout: 60,
			});
			// Never leave an unhandled rejection if an assertion below fails first.
			slow.catch(() => undefined);

			// Wait for the first call to take the busy lock (banner wait varies).
			const busy = await waitForBusy(15000);
			expect(busy).toBe(true);
			expect(runtime.agentSessionId).not.toBeNull();

			// 2. Second call while the session is busy → one-shot fallback.
			const second = collect();
			const fallback = await operations.exec("Write-Output 'FALLBACK-OK'", process.cwd(), {
				onData: second.onData,
				signal: undefined as unknown as AbortSignal,
				timeout: 60,
			});

			const output = second.text();
			// The degradation is visible, not silent…
			expect(output).toContain("[smart-terminal] shared session busy:");
			expect(output).toContain("do not apply here");
			// …and it ran in the pinned dialect, never in a foreign one.
			expect(output).toContain("FALLBACK-OK");
			const dialect = pinned.shellType === "powershell" ? "PowerShell" : pinned.shellType === "cmd" ? "cmd.exe" : "bash";
			expect(output).toContain(dialect);
			expect(fallback.exitCode).toBe(0);

			await slow;
			expect(first.text()).toContain("SLOW-DONE");
		},
	);
});

/** One bash call through the real backend; its output and exit code. */
async function run(command: string) {
	const chunks: string[] = [];
	const result = await createPtyBashOperations(DEFAULT_CONFIG).exec(command, process.cwd(), {
		onData: (data: Buffer) => chunks.push(data.toString("utf8")),
		signal: undefined as unknown as AbortSignal,
		timeout: 60,
	});
	return { text: () => chunks.join(""), exitCode: result.exitCode };
}

/** Git Bash of this machine, when there is one. */
const gitBash = (() => {
	if (!win) return null;
	try {
		return pinShell("bash", "tool");
	} catch {
		return null;
	}
})();

/** Longer than the ~8 KB a `bash -c` argument survives under Git Bash (pi #12340). */
const longCommand = Array.from({ length: 600 }, (_, i) => `echo line-${String(i).padStart(3, "0")}`).join("; ");

/**
 * Shell pins by name, as the README documents them. node-pty could start none
 * of them: a name without its extension is "File not found", and a bare `bash`
 * was the WSL launcher under a plain Windows PATH. Every call ran one-shot.
 */
describe.runIf(win)("bash override with shell pins on Windows", () => {
	const originalPin = process.env[SHELL_PIN_ENV];

	function pinWith(pin: string) {
		resetResolvedShell();
		process.env[SHELL_PIN_ENV] = pin;
	}
	afterEach(() => {
		destroyRuntime();
		resetResolvedShell();
		if (originalPin === undefined) delete process.env[SHELL_PIN_ENV];
		else process.env[SHELL_PIN_ENV] = originalPin;
	});

	for (const [pin, command, expected] of [
		["powershell", "Write-Output 'PIN-OK'", "PIN-OK"],
		["cmd", "echo PIN-OK", "PIN-OK"],
	] as const) {
		it(`a bare ${pin} pin gets the persistent session, not a one-shot per call`, { timeout: 60000 }, async () => {
			pinWith(pin);
			const { text } = await run(command);
			expect(text()).toContain(expected);
			expect(text()).not.toContain("shared session");
			expect(runtime.agentSessionId).not.toBeNull();
		});
	}

	// `where` rejects every absolute path on current Windows; smart-terminal-mcp
	// >= 1.2.42 checks the file, so a pin by path reaches node-pty.
	const windowsPowerShell = join(
		process.env.SystemRoot ?? "C:\\Windows",
		"System32",
		"WindowsPowerShell",
		"v1.0",
		"powershell.exe",
	);
	it.runIf(existsSync(windowsPowerShell))("a pin by absolute path gets the persistent session too", { timeout: 60000 }, async () => {
		pinWith(windowsPowerShell);
		const { text } = await run("Write-Output 'PATH-OK'");
		expect(text()).toContain("PATH-OK");
		expect(text()).not.toContain("shared session");
	});

	it.runIf(gitBash !== null)("a bare bash pin starts Git Bash, and cd persists", { timeout: 60000 }, async () => {
		pinWith("bash");
		expect(getResolvedShell(DEFAULT_CONFIG.defaultShell).shell).toMatch(/bash\.exe$/i);

		const first = await run("cd .. && echo MOVED");
		const second = await run("pwd");

		expect(first.text()).toContain("MOVED");
		// The second call did not cd, yet it is in the parent directory.
		const parent = win32.basename(win32.resolve(process.cwd(), ".."));
		expect(second.text().trim().replace(/\\/g, "/")).toMatch(new RegExp(`/${parent}$`));
		expect(first.text() + second.text()).not.toContain("shared session");
	});

	it.runIf(gitBash !== null)(
		"a busy Git Bash session falls back to a one-shot that runs a long command whole",
		{ timeout: 90000 },
		async () => {
			pinWith("bash");
			const slow = collect();
			const first = createPtyBashOperations(DEFAULT_CONFIG).exec("sleep 4; echo SLOW-DONE", process.cwd(), {
				onData: slow.onData,
				signal: undefined as unknown as AbortSignal,
				timeout: 60,
			});
			// Never leave an unhandled rejection if an assertion below fails first.
			first.catch(() => undefined);
			expect(await waitForBusy(15000)).toBe(true);

			const fallback = await run(longCommand);

			expect(fallback.text()).toContain("shared session busy");
			expect(fallback.text()).toContain("bash");
			expect(fallback.text().match(/line-\d{3}/g)).toHaveLength(600);
			expect(fallback.exitCode).toBe(0);

			await first;
			expect(slow.text()).toContain("SLOW-DONE");
		},
	);
});
