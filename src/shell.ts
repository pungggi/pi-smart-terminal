/**
 * Shell pinning: exactly one shell per process.
 *
 * Why this exists (issue #10): the bash override has two execution paths —
 * the shared PTY session and a one-shot fallback for busy sessions. Each path
 * used to pick its own shell, so commands silently switched dialect
 * (PowerShell ↔ cmd.exe) mid-session and the agent burned turns re-diagnosing
 * a moving target. Pinning resolves the shell once and reuses it everywhere:
 *
 *   1. `PI_TERMINAL_SHELL` env var  — explicit, per-invocation pin
 *   2. config `defaultShell`        — per-machine pin (~/.pi/agent/smart-terminal.json)
 *   3. upstream auto-detect         — pwsh > powershell > cmd / $SHELL > bash > sh
 *
 * The first successful resolution is memoized for the lifetime of the process.
 * A later PATH change, session restart or cwd switch therefore cannot flip the
 * shell underneath a running session — determinism is the whole point.
 *
 * An invalid pin throws instead of silently falling back: a typo that quietly
 * reverts to auto-detection would reintroduce exactly the surprise this fixes.
 *
 * On Windows the name alone is not enough. node-pty cannot start `pwsh` or
 * `cmd`: it needs the extension. And `bash` is usually the WSL launcher, not
 * Git Bash. pinShell() turns a name into a shell a session can start.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { platform } from "node:os";
import { win32 } from "node:path";

import { detectShell, getShellType, isAvailable } from "./core.js";

/** Env var that pins the shell (wins over config `defaultShell`). */
export const SHELL_PIN_ENV = "PI_TERMINAL_SHELL";
/** Resolved shell executable, exported for child processes / scripts. */
export const SHELL_ENV = "PI_SHELL";
/** Resolved dialect (`powershell` | `cmd` | `bash`), exported for scripts. */
export const SHELL_TYPE_ENV = "PI_SHELL_TYPE";

export type ShellType = "powershell" | "cmd" | "bash";
export type ShellSource = "env" | "config" | "detected";
/** Where a shell name comes from: the env pin, the config pin, or a tool argument. */
export type ShellOrigin = "env" | "config" | "tool";

export interface ResolvedShell {
	/** Executable name or absolute path, as handed to the PTY spawn. */
	shell: string;
	/** Dialect every execution path must use for this process. */
	shellType: ShellType;
	/** Where the decision came from (env pin / config / auto-detect). */
	source: ShellSource;
}

/** Injected probes so resolution is testable without touching the real PATH. */
export interface ResolveDeps {
	env?: Record<string, string | undefined>;
	probe?: (exe: string) => boolean;
	detect?: () => { shell: string; args: string[] };
	/** Whether a path exists (`existsSync`). */
	exists?: (path: string) => boolean;
	/** stdout of a command, or null when it fails (`git var GIT_SHELL_PATH`). */
	query?: (exe: string, args: string[]) => string | null;
	/** `os.platform()`. */
	platform?: () => string;
}

/** Same extensions upstream's resolveUserShell() probes on Windows. */
const WINDOWS_SHELL_EXTENSIONS = [".exe", ".cmd", ".bat"];

/** Non-interactive args for the PowerShell family (mirrors upstream detect). */
export const POWERSHELL_ARGS = ["-NoLogo", "-NoProfile"];

/** Git for Windows reports its POSIX shell as `<root>\usr\bin\sh.exe`. */
const GIT_FOR_WINDOWS_SHELL_SUFFIX = win32.join("usr", "bin", "sh.exe");

/** The pin as the user wrote it, for error messages. */
function pinLabel(name: string, origin: ShellOrigin): string {
	if (origin === "env") return `${SHELL_PIN_ENV}="${name}"`;
	return origin === "config" ? `defaultShell "${name}"` : `shell "${name}"`;
}

/** What auto-detect would pick, for error messages; a placeholder when even that fails. */
function autoDetectPick(detect: () => { shell: string; args: string[] }): string {
	try {
		return detect().shell;
	} catch {
		return "(unavailable)";
	}
}

/** How the user hands the choice back to auto-detect, for error messages. */
function autoDetectInstead(origin: ShellOrigin): string {
	return origin === "tool" ? "omit the parameter" : "remove the override";
}

/**
 * Validate a user-probed shell name/path. Throws an actionable error when it
 * does not resolve — a silent fallback would undo the pin.
 */
function validateShell(
	name: string,
	origin: ShellOrigin,
	onWindows: boolean,
	probe: (exe: string) => boolean,
	detect: () => { shell: string; args: string[] },
): string {
	// Windows: `where pwsh` also matches pwsh.exe, but node-pty cannot start a
	// name without its extension ("File not found"), so the executable wins.
	if (onWindows && !name.includes(".")) {
		for (const ext of WINDOWS_SHELL_EXTENSIONS) {
			if (probe(`${name}${ext}`)) return `${name}${ext}`;
		}
	}
	if (probe(name)) return name;

	throw new Error(
		`No such shell: ${pinLabel(name, origin)}. Pass an absolute path (e.g. C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe) ` +
			`or a name on PATH ("pwsh", "powershell", "cmd", "bash"), or ${autoDetectInstead(origin)} to auto-detect ` +
			`(this machine would pick ${autoDetectPick(detect)}).`,
	);
}

/** Value of an environment variable, looked up as case-insensitively as Windows does. */
function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
	const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
	return key === undefined ? undefined : env[key];
}

/**
 * The first `exe` on PATH that `accept` allows, or null. Relative entries are
 * skipped: resolved against the cwd, they would run whatever sits there.
 */
function findOnPath(
	exe: string,
	env: Record<string, string | undefined>,
	exists: (path: string) => boolean,
	accept: (path: string) => boolean,
): string | null {
	const dirs = (envValue(env, "PATH") ?? "")
		.split(";")
		.map((dir) => dir.replace(/^"|"$/g, ""))
		.filter((dir) => dir !== "" && win32.isAbsolute(dir));
	for (const dir of dirs) {
		const candidate = win32.join(dir, exe);
		if (accept(candidate) && exists(candidate)) return candidate;
	}
	return null;
}

/**
 * The launchers that start WSL, not a bash for Windows: System32\bash.exe (and
 * its Sysnative twin), and the `bash.exe` alias with its package directories
 * under WindowsApps.
 */
export function isWslLauncher(path: string, env: Record<string, string | undefined> = process.env): boolean {
	const normalized = win32.normalize(path).toLowerCase();
	if (normalized.split("\\").includes("windowsapps")) return true;

	// The conventional launcher paths, when the Windows directory is unknown.
	const systemRoot = envValue(env, "SystemRoot");
	const root = systemRoot && /^[a-z]:[\\/]/i.test(systemRoot) ? systemRoot : "C:\\Windows";
	return ["System32", "Sysnative"].some(
		(directory) => normalized === win32.join(root, directory, "bash.exe").toLowerCase(),
	);
}

/** stdout of a command, or null when it fails: a git too old for the query is no error. */
function runQuery(exe: string, args: string[]): string | null {
	try {
		return execFileSync(exe, args, {
			encoding: "utf-8",
			timeout: 5000,
			windowsHide: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return null;
	}
}

/** True for a name without a directory part: `bash`, not `C:\Git\bin\bash.exe`. */
function isBareName(shell: string): boolean {
	return !/[\\/]/.test(shell);
}

/** True for `bash` / `bash.exe`, whatever their case. */
function isBashName(shell: string): boolean {
	const name = win32.basename(shell).toLowerCase();
	return name === "bash" || name === "bash.exe";
}

/**
 * Windows: a bare `bash` pin names no particular shell. The bash.exe on PATH
 * is usually the WSL launcher System32\bash.exe, which answers with an error
 * wherever WSL is not set up, and otherwise Git's usr\bin\bash.exe, which
 * cannot find tools like `ls` unless pi itself was started from Git Bash (pi
 * #12408). Resolve the pin to Git Bash's launcher the way pi's bash tool does:
 *
 *   1. %ProgramFiles%\Git\bin\bash.exe, %ProgramFiles(x86)%\Git\bin\bash.exe
 *   2. the Git for Windows behind the git.exe on PATH (`git var GIT_SHELL_PATH`, Git 2.47+)
 *   3. another bash.exe on PATH (MSYS2, Cygwin), never the WSL launchers
 *
 * A path is left alone, the WSL launcher included: it is an explicit choice.
 * Only a WSL launcher left fails loudly instead of starting it.
 */
function resolveGitBash(shell: string, name: string, origin: ShellOrigin, onWindows: boolean, deps: ResolveDeps): string {
	if (!onWindows || !isBareName(shell) || !isBashName(shell)) return shell;

	const env = deps.env ?? process.env;
	const exists = deps.exists ?? existsSync;
	const query = deps.query ?? runQuery;

	for (const root of [envValue(env, "ProgramFiles"), envValue(env, "ProgramFiles(x86)")]) {
		const launcher = root ? win32.join(root, "Git", "bin", "bash.exe") : null;
		if (launcher && exists(launcher)) return launcher;
	}

	// Git's launcher is bin\bash.exe, not the usr\bin\sh.exe it reports: only
	// the launcher sets up MSYSTEM and PATH.
	const git = findOnPath("git.exe", env, exists, () => true);
	const reported = git ? query(git, ["var", "GIT_SHELL_PATH"])?.trim() : null;
	if (reported) {
		const suffix = `\\${GIT_FOR_WINDOWS_SHELL_SUFFIX}`;
		const shellPath = win32.normalize(reported);
		if (shellPath.length > suffix.length && shellPath.toLowerCase().endsWith(suffix)) {
			const launcher = win32.join(shellPath.slice(0, -suffix.length), "bin", "bash.exe");
			if (exists(launcher)) return launcher;
		}
	}

	const gitBash = findOnPath("bash.exe", env, exists, (path) => !isWslLauncher(path, env));
	if (gitBash) return gitBash;

	const label = pinLabel(name, origin);
	const drop = autoDetectInstead(origin);
	const detected = autoDetectPick(deps.detect ?? detectShell);
	const launcher = findOnPath("bash.exe", env, exists, (path) => isWslLauncher(path, env));
	if (launcher) {
		throw new Error(
			`No Git Bash for ${label}: only the WSL launcher ${launcher} is on PATH, and a bare "bash" means Git Bash, ` +
				`as it does for pi's bash tool. Install Git for Windows, or ${drop} to auto-detect (this machine would pick ${detected}); ` +
				`to run WSL instead, pass the launcher's full path.`,
		);
	}
	throw new Error(
		`No Git Bash for ${label}: no bash.exe was found on PATH. Install Git for Windows, ` +
			`pass the full path to its bash.exe (e.g. C:\\Program Files\\Git\\bin\\bash.exe), or ${drop} to auto-detect ` +
			`(this machine would pick ${detected}).`,
	);
}

/**
 * Resolve a shell name given by a pin or by a tool argument: one that exists
 * and that a session can start — on Windows with the extension node-pty
 * needs, and as Git Bash rather than the WSL launcher for a bare `bash`.
 */
export function pinShell(name: string, origin: ShellOrigin, deps: ResolveDeps = {}): string {
	const probe = deps.probe ?? isAvailable;
	const detect = deps.detect ?? detectShell;
	const onWindows = (deps.platform ?? platform)() === "win32";

	const found = validateShell(name, origin, onWindows, probe, detect);
	// Errors name the pin as it was written, not the executable it resolved to.
	return resolveGitBash(found, name, origin, onWindows, { ...deps, detect });
}

/**
 * Pick the shell once. Pure apart from `isAvailable`/`detectShell`, both
 * injectable for tests.
 */
export function resolveShell(configured: string | null | undefined, deps: ResolveDeps = {}): ResolvedShell {
	const env = deps.env ?? process.env;
	const detect = deps.detect ?? detectShell;

	const envPin = (env[SHELL_PIN_ENV] ?? "").trim();
	if (envPin) {
		const shell = pinShell(envPin, "env", { ...deps, env });
		return { shell, shellType: getShellType(shell), source: "env" };
	}

	const configPin = (configured ?? "").trim();
	if (configPin) {
		const shell = pinShell(configPin, "config", { ...deps, env });
		return { shell, shellType: getShellType(shell), source: "config" };
	}

	const detected = detect().shell;
	return { shell: detected, shellType: getShellType(detected), source: "detected" };
}

let cached: ResolvedShell | null = null;

/**
 * Memoized resolution for the whole process — the guarantee that every
 * execution path (agent session, terminal_start auto-detect, one-shot
 * fallback) agrees on one shell. First call wins; later calls reuse it.
 *
 * Side effect: exports `PI_SHELL` / `PI_SHELL_TYPE` into `process.env` so
 * child processes (fallback runs, `terminal_run`, user scripts) can branch on
 * the shell instead of guessing.
 */
export function getResolvedShell(configured: string | null | undefined, deps: ResolveDeps = {}): ResolvedShell {
	if (cached) return cached;
	const resolved = resolveShell(configured, deps);
	cached = resolved;
	process.env[SHELL_ENV] = resolved.shell;
	process.env[SHELL_TYPE_ENV] = resolved.shellType;
	return resolved;
}

/** Drop the memoized pin (tests; a real pi process never needs this). */
export function resetResolvedShell(): void {
	cached = null;
}

/**
 * Value to hand to `SessionManager.create({ shell })`.
 *
 * Auto-detected shells are passed as `undefined` on purpose: upstream then
 * runs its own detection and supplies `-NoLogo -NoProfile` itself. Only an
 * explicit pin is forwarded (the SessionClass shim restores those flags, see
 * runtime.ts).
 */
export function sessionShell(resolved: ResolvedShell): string | undefined {
	return resolved.source === "detected" ? undefined : resolved.shell;
}

/** Args a pinned PowerShell-family shell must keep (profile = machine noise). */
export function shellArgsFor(shell: string): string[] {
	return getShellType(shell) === "powershell" ? [...POWERSHELL_ARGS] : [];
}

/** Human name of the dialect, for prompts and notices. */
export function shellDialect(shellType: ShellType): string {
	switch (shellType) {
		case "powershell":
			return "PowerShell";
		case "cmd":
			return "cmd.exe";
		default:
			return "bash";
	}
}

/** One representative command per dialect (keeps prompt guidance concrete). */
function shellExample(shellType: ShellType): string {
	switch (shellType) {
		case "powershell":
			return "Get-ChildItem, Get-Content -Tail, | Select-Object";
		case "cmd":
			return "dir, type, findstr, &";
		default:
			return "ls, head, grep, &&";
	}
}

const MULTI_LINE = /[\r\n]/;

/**
 * Fail fast on payloads a shell cannot carry through the PTY.
 *
 * cmd.exe has no byte-exact encoding (PowerShell gets a base64 `iex` one-liner),
 * and a multi-line script typed line by line lets unclosed quotes/parens wedge
 * the prompt at `More?`. Rejecting with the workaround is cheaper than a hung
 * session: same policy as the here-string/heredoc guard in terminal_exec.
 */
export function assertSupportedInShell(command: string, shellType: string | undefined): void {
	if (shellType !== "cmd" || !MULTI_LINE.test(command)) return;
	throw new Error(
		"Multi-line commands are rejected in a cmd.exe session: the PTY feeds input line by line, so quotes and " +
			"parentheses that span lines never close and the prompt wedges at `More?`.\n" +
			"Fix: run one command per call, or write the script to a file (write tool / terminal_write_file) and run it " +
			"(`cmd /c path\\to\\script.cmd`), or pin a shell that encodes multi-line payloads: " +
			`${SHELL_PIN_ENV}=powershell (or "defaultShell" in smart-terminal.json in the agent directory).`,
	);
}

/**
 * Prompt guideline naming the active shell, or null when the pin is invalid
 * (the error then surfaces on the first bash call instead of at startup).
 */
export function shellGuideline(
	configured: string | null | undefined,
	deps: ResolveDeps = {},
): string | null {
	try {
		const { shell, shellType, source } = getResolvedShell(configured, deps);
		const dialect = shellDialect(shellType);
		const pinned =
			source === "detected" ? "" : ` — pinned via ${source === "env" ? SHELL_PIN_ENV : "defaultShell"}`;
		return (
			`The bash tool runs in one persistent ${dialect} session (${shell})${pinned}: ` +
			`use ${dialect} syntax (e.g. ${shellExample(shellType)}). ` +
			`If the shared session is busy, the same ${dialect} runs the command one-shot and a trailing notice says so: ` +
			`cd and env from the shared session do not apply there.`
		);
	} catch {
		return null;
	}
}
