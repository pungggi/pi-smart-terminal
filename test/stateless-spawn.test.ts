import { describe, expect, it } from "vitest";

import { DEFAULT_MAX_OUTPUT_BYTES, runCommand } from "../src/core.js";
import { SHELL_COMMAND_ENV_VAR, runStatelessPlan, statelessPlan } from "../src/bash-backend.js";
import { pinShell, type ResolvedShell } from "../src/shell.js";

/**
 * REAL one-shot spawns: verifies the fallback plan executes in the pinned
 * shell with correct exit-code propagation (the property pi's bash tool
 * relies on). Skipped off Windows — the whole point is the PowerShell/cmd duality.
 */
const win = process.platform === "win32";
const ps: ResolvedShell = { shell: "powershell.exe", shellType: "powershell", source: "env" };
const cmd: ResolvedShell = { shell: "cmd.exe", shellType: "cmd", source: "env" };

describe.runIf(win)("stateless plan against real processes", () => {
	it("PowerShell one-shot runs and reports the dialect", async () => {
		const plan = statelessPlan("Write-Output \"PS:$($PSVersionTable.PSEdition)\"", ps);
		const result = await runCommand({ cmd: plan.cmd, args: plan.args, shell: plan.shell, parse: false, timeout: 60000 });
		expect(result.exitCode).toBe(0);
		// Desktop (Windows PowerShell 5.1) or Core (pwsh) — both must announce.
		expect(result.stdout.raw).toMatch(/PS:(Core|Desktop)/);
	});

	it("PowerShell one-shot propagates a failing exit code (not the default 0)", async () => {
		const plan = statelessPlan("Get-Item C:\\definitely-not-here-$pid", ps);
		const result = await runCommand({ cmd: plan.cmd, args: plan.args, shell: plan.shell, parse: false, timeout: 60000 });
		expect(result.exitCode).not.toBe(0);
	});

	it("PowerShell one-shot keeps non-ASCII output intact", async () => {
		const plan = statelessPlan("Write-Output 'héllo — ±30%'", ps);
		const result = await runCommand({ cmd: plan.cmd, args: plan.args, shell: plan.shell, parse: false, timeout: 60000 });
		expect(result.stdout.raw).toContain("héllo — ±30%");
	});

	it("cmd one-shot runs the same command dialect", async () => {
		const plan = statelessPlan("echo CMD-OK", cmd);
		const result = await runCommand({ cmd: plan.cmd, args: plan.args, shell: plan.shell, parse: false, timeout: 60000 });
		expect(result.exitCode).toBe(0);
		expect(result.stdout.raw).toContain("CMD-OK");
	});

	it("cmd one-shot propagates a failing exit code", async () => {
		const plan = statelessPlan("cmd /c exit 7", cmd);
		const result = await runCommand({ cmd: plan.cmd, args: plan.args, shell: plan.shell, parse: false, timeout: 60000 });
		expect(result.exitCode).toBe(7);
	});
});

/** Git Bash of this machine, when there is one: the environment plan needs the real thing. */
const gitBash = (() => {
	if (!win) return null;
	try {
		return pinShell("bash", "tool");
	} catch {
		return null;
	}
})();

/**
 * REAL one-shots through the environment plan. `bash -c <command>` under Git
 * Bash ran 546 of 600 parts of a 9 KB command and still exited 0 (pi #12340).
 */
describe.runIf(win && gitBash !== null)("bash one-shot on Windows: the command travels in the environment", () => {
	const bash: ResolvedShell = { shell: gitBash ?? "bash.exe", shellType: "bash", source: "env" };
	const long = Array.from({ length: 600 }, (_, i) => `echo line-${String(i).padStart(3, "0")}`).join("; ");
	const run = (command: string, timeout = 60000) =>
		runStatelessPlan(statelessPlan(command, bash), process.cwd(), timeout);

	it("runs a command longer than 8 KB whole", async () => {
		expect(Buffer.byteLength(long)).toBeGreaterThan(8192);
		const result = await run(long);
		expect(result.exitCode).toBe(0);
		expect(result.stdout.raw.match(/line-\d{3}/g)).toHaveLength(600);
	});

	it("runs every line of a newline-separated command", async () => {
		const result = await run("true\nfalse");
		expect(result.exitCode).toBe(1);
	});

	it("propagates the exit code and keeps stderr apart", async () => {
		const result = await run("echo out; echo err 1>&2; exit 7");
		expect(result.exitCode).toBe(7);
		expect(result.stdout.raw).toContain("out");
		expect(result.stdout.raw).not.toContain("err");
		expect(result.stderr.raw).toContain("err");
	});

	it("drops the variable before the command runs, so children do not inherit it", async () => {
		const result = await run(`echo "[$${SHELL_COMMAND_ENV_VAR}]"`);
		expect(result.exitCode).toBe(0);
		expect(result.stdout.raw.trim()).toBe("[]");
	});

	it("keeps only the output cap and stops the command there", async () => {
		const result = await run("yes 0123456789");
		expect(result.timedOut).toBe(false);
		expect(result.exitCode).not.toBe(0);
		expect(Buffer.byteLength(result.stdout.raw)).toBeLessThanOrEqual(DEFAULT_MAX_OUTPUT_BYTES);
	});

	it("times out and kills the shell, without waiting for what it started", async () => {
		// A short sleep: under Git Bash a command that writes nothing outlives the
		// kill (MSYS starts it outside the Windows process tree) and ends on its own.
		const started = Date.now();
		const result = await run("sleep 5", 1000);
		expect(result.timedOut).toBe(true);
		expect(result.exitCode).not.toBe(0);
		expect(Date.now() - started).toBeLessThan(4000);
	});
});
