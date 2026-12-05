import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	POWERSHELL_ARGS,
	SHELL_ENV,
	SHELL_PIN_ENV,
	SHELL_TYPE_ENV,
	assertSupportedInShell,
	getResolvedShell,
	isWslLauncher,
	pinShell,
	resetResolvedShell,
	resolveShell,
	sessionShell,
	shellArgsFor,
	shellDialect,
	shellGuideline,
} from "../src/shell.js";

/** Probes/locales injected so tests never touch the real PATH. */
const env = (pin?: string) => ({ [SHELL_PIN_ENV]: pin });
const probe =
	(...available: string[]) =>
	(exe: string) =>
		available.includes(exe);
const detect = (shell: string) => () => ({ shell, args: [] });

const originalPin = process.env[SHELL_PIN_ENV];
const originalShell = process.env[SHELL_ENV];
const originalShellType = process.env[SHELL_TYPE_ENV];

beforeEach(() => resetResolvedShell());
afterEach(() => {
	resetResolvedShell();
	// getResolvedShell exports PI_SHELL/PI_SHELL_TYPE — restore the sandbox.
	if (originalPin === undefined) delete process.env[SHELL_PIN_ENV];
	else process.env[SHELL_PIN_ENV] = originalPin;
	if (originalShell === undefined) delete process.env[SHELL_ENV];
	else process.env[SHELL_ENV] = originalShell;
	if (originalShellType === undefined) delete process.env[SHELL_TYPE_ENV];
	else process.env[SHELL_TYPE_ENV] = originalShellType;
});

describe("resolveShell precedence", () => {
	it("prefers the PI_TERMINAL_SHELL env pin over config", () => {
		const resolved = resolveShell("cmd.exe", {
			env: env("powershell.exe"),
			probe: probe("powershell.exe", "cmd.exe"),
			detect: detect("pwsh.exe"),
		});
		expect(resolved).toEqual({ shell: "powershell.exe", shellType: "powershell", source: "env" });
	});

	it("falls back to config defaultShell when no env pin", () => {
		const resolved = resolveShell("cmd.exe", {
			env: env(),
			probe: probe("cmd.exe", "pwsh.exe"),
			detect: detect("pwsh.exe"),
		});
		expect(resolved).toEqual({ shell: "cmd.exe", shellType: "cmd", source: "config" });
	});

	it("auto-detects when nothing is pinned", () => {
		const resolved = resolveShell(null, { env: env(), detect: detect("pwsh.exe") });
		expect(resolved).toEqual({ shell: "pwsh.exe", shellType: "powershell", source: "detected" });
	});

	it("treats a blank pin as absent", () => {
		const resolved = resolveShell("  ", { env: env("   "), detect: detect("bash") });
		expect(resolved).toEqual({ shell: "bash", shellType: "bash", source: "detected" });
	});
});

describe("invalid pins fail loudly", () => {
	it("throws an actionable error naming the env override and the auto-detect pick", () => {
		expect(() =>
			resolveShell(null, {
				env: env("noshell"),
				probe: probe(),
				detect: detect("powershell.exe"),
			}),
		).toThrowError(/PI_TERMINAL_SHELL="noshell".*would pick powershell\.exe/s);
	});

	it("throws for an unusable config defaultShell", () => {
		expect(() =>
			resolveShell("nope", { env: env(), probe: probe(), detect: detect("pwsh.exe") }),
		).toThrowError(/defaultShell "nope".*auto-detect/s);
	});

	it.runIf(process.platform === "win32")("resolves a bare name to its executable extension on Windows", () => {
		const resolved = resolveShell("pwsh", {
			env: env(),
			probe: probe("pwsh.exe"),
			detect: detect("powershell.exe"),
		});
		expect(resolved).toEqual({ shell: "pwsh.exe", shellType: "powershell", source: "config" });
	});
});

describe("bare shell names on Windows (node-pty needs a startable name)", () => {
	const onWindows = { platform: () => "win32" };

	it("prefers the executable when `where` also matches the name without it", () => {
		// `where powershell` succeeds because it matches powershell.exe; node-pty
		// cannot start the bare name ("File not found").
		const resolved = resolveShell(null, {
			...onWindows,
			env: env("powershell"),
			probe: probe("powershell", "powershell.exe"),
			detect: detect("pwsh.exe"),
		});
		expect(resolved).toEqual({ shell: "powershell.exe", shellType: "powershell", source: "env" });
	});

	it("keeps a name that is the executable itself", () => {
		const resolved = resolveShell(null, { ...onWindows, env: env("cmd.exe"), probe: probe("cmd.exe"), detect: detect("pwsh.exe") });
		expect(resolved).toEqual({ shell: "cmd.exe", shellType: "cmd", source: "env" });
	});

	it("leaves bare names alone off Windows", () => {
		const resolved = resolveShell(null, {
			platform: () => "linux",
			env: env("pwsh"),
			probe: probe("pwsh", "pwsh.exe"),
			detect: detect("pwsh.exe"),
		});
		expect(resolved).toEqual({ shell: "pwsh", shellType: "powershell", source: "env" });
	});
});

describe("a bare `bash` pin on Windows (pi #12408)", () => {
	const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
	const launcher = "C:\\Windows\\System32\\bash.exe";
	const windows = {
		platform: () => "win32",
		env: { ...env("bash"), SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files" },
		probe: probe("bash", "bash.exe"),
		detect: detect("pwsh.exe"),
	};
	const present =
		(...paths: string[]) =>
		(path: string) =>
			paths.includes(path);

	it("prefers Git Bash in Program Files, whatever else is on PATH", () => {
		const resolved = resolveShell(null, {
			...windows,
			env: { ...windows.env, PATH: `C:\\Windows\\System32;C:\\msys64\\usr\\bin` },
			exists: present(gitBash, launcher, "C:\\msys64\\usr\\bin\\bash.exe"),
			query: () => null,
		});
		expect(resolved).toEqual({ shell: gitBash, shellType: "bash", source: "env" });
	});

	it("asks the git.exe on PATH for its Git when it is not in Program Files", () => {
		const portable = "C:\\Tools\\Git\\bin\\bash.exe";
		const resolved = resolveShell("bash", {
			...windows,
			env: { ...env(), PATH: "C:\\Tools\\Git\\cmd", SystemRoot: "C:\\Windows" },
			exists: present("C:\\Tools\\Git\\cmd\\git.exe", portable),
			query: (exe, args) =>
				exe === "C:\\Tools\\Git\\cmd\\git.exe" && args.join(" ") === "var GIT_SHELL_PATH"
					? "C:\\Tools\\Git\\usr\\bin\\sh.exe\r\n"
					: null,
		});
		expect(resolved).toEqual({ shell: portable, shellType: "bash", source: "config" });
	});

	it("falls back to the first bash.exe on PATH that is not a WSL launcher", () => {
		const msys = "C:\\msys64\\usr\\bin\\bash.exe";
		const resolved = resolveShell(null, {
			...windows,
			env: {
				...windows.env,
				PATH: "C:\\Windows\\System32;C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps;C:\\msys64\\usr\\bin",
			},
			exists: present(launcher, "C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe", msys),
			query: () => null,
		});
		expect(resolved.shell).toBe(msys);
	});

	it("finds PATH whatever its case, as Windows spells it", () => {
		const resolved = resolveShell(null, {
			...windows,
			env: { ...env("bash"), Path: "C:\\msys64\\usr\\bin" },
			exists: present("C:\\msys64\\usr\\bin\\bash.exe"),
			query: () => null,
		});
		expect(resolved.shell).toBe("C:\\msys64\\usr\\bin\\bash.exe");
	});

	it("fails loudly when only the WSL launcher is on PATH, naming the ways out", () => {
		expect(() =>
			resolveShell(null, {
				...windows,
				env: { ...windows.env, PATH: "C:\\Windows\\System32" },
				exists: present(launcher),
				query: () => null,
			}),
		).toThrowError(
			/No Git Bash for PI_TERMINAL_SHELL="bash": only the WSL launcher C:\\Windows\\System32\\bash\.exe[\s\S]*would pick pwsh\.exe[\s\S]*pass the launcher's full path/,
		);
	});

	it("leaves a path alone, the WSL launcher included", () => {
		const resolved = resolveShell(null, {
			...windows,
			env: env(launcher),
			probe: probe(launcher),
			exists: () => {
				throw new Error("must not look around");
			},
			query: () => {
				throw new Error("must not ask git");
			},
		});
		expect(resolved).toEqual({ shell: launcher, shellType: "bash", source: "env" });
	});

	it("leaves `bash` alone off Windows", () => {
		const resolved = resolveShell(null, {
			...windows,
			platform: () => "linux",
			exists: () => {
				throw new Error("must not look around");
			},
		});
		expect(resolved).toEqual({ shell: "bash", shellType: "bash", source: "env" });
	});

	it("names the tool argument when the pin is terminal_start's `shell`", () => {
		expect(() =>
			pinShell("bash", "tool", {
				...windows,
				env: { ...env(), PATH: "C:\\Windows\\System32" },
				exists: present(launcher),
				query: () => null,
			}),
		).toThrowError(/No Git Bash for shell "bash"[\s\S]*omit the parameter/);
	});

	it("tells a tool argument that does not exist to be omitted", () => {
		expect(() => pinShell("nope", "tool", { platform: () => "linux", probe: probe(), detect: detect("pwsh.exe") })).toThrowError(
			/No such shell: shell "nope".*omit the parameter/s,
		);
	});
});

describe("isWslLauncher", () => {
	const windowsDir = { SystemRoot: "D:\\Windows" };

	it("recognises System32 and Sysnative under the Windows directory, whatever the case", () => {
		expect(isWslLauncher("D:\\Windows\\System32\\bash.exe", windowsDir)).toBe(true);
		expect(isWslLauncher("d:\\windows\\sysnative\\BASH.EXE", windowsDir)).toBe(true);
	});

	it("recognises the alias and its package directories under WindowsApps", () => {
		expect(isWslLauncher("C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe", windowsDir)).toBe(true);
	});

	it("assumes C:\\Windows when the Windows directory is unknown", () => {
		expect(isWslLauncher("C:\\Windows\\System32\\bash.exe", {})).toBe(true);
	});

	it("accepts Git Bash, MSYS2 and the rest", () => {
		expect(isWslLauncher("C:\\Program Files\\Git\\bin\\bash.exe", windowsDir)).toBe(false);
		expect(isWslLauncher("C:\\msys64\\usr\\bin\\bash.exe", windowsDir)).toBe(false);
		expect(isWslLauncher("D:\\Windows\\System32\\wbem\\bash.exe", windowsDir)).toBe(false);
	});
});

describe("a pin by absolute path", () => {
	const windowsPowerShell = join(
		process.env.SystemRoot ?? "C:\\Windows",
		"System32",
		"WindowsPowerShell",
		"v1.0",
		"powershell.exe",
	);

	// The real probe, not an injected one: `where` rejects every absolute path on
	// current Windows ("Invalid pattern"), so smart-terminal-mcp >= 1.2.42 checks
	// the file itself. On 1.2.41 this pin failed with "No such shell".
	it.runIf(process.platform === "win32" && existsSync(windowsPowerShell))(
		"resolves against the file, which `where` cannot",
		() => {
			const resolved = resolveShell(null, { env: env(windowsPowerShell), detect: detect("cmd.exe") });
			expect(resolved).toEqual({ shell: windowsPowerShell, shellType: "powershell", source: "env" });
		},
	);
});

describe("getResolvedShell memoization + exposure", () => {
	it("pins the first resolution and ignores later config changes", () => {
		const first = getResolvedShell(null, { env: env(), detect: detect("pwsh.exe") });
		const second = getResolvedShell("cmd.exe", {
			env: env(),
			probe: probe("cmd.exe"),
			detect: detect("powershell.exe"),
		});
		expect(second).toBe(first);
		expect(second.source).toBe("detected");
	});

	it("exports PI_SHELL / PI_SHELL_TYPE for child processes and scripts", () => {
		getResolvedShell(null, { env: env(), detect: detect("powershell.exe") });
		expect(process.env[SHELL_ENV]).toBe("powershell.exe");
		expect(process.env[SHELL_TYPE_ENV]).toBe("powershell");
	});

	it("reports a previously exported pin as reused", () => {
		getResolvedShell("cmd.exe", { env: env(), probe: probe("cmd.exe"), detect: detect("pwsh.exe") });
		expect(getResolvedShell(null, { env: env(), detect: detect("pwsh.exe") }).source).toBe("config");
	});
});

describe("sessionShell", () => {
	it("lets upstream auto-detect handle unpinned shells (keeps -NoLogo/-NoProfile)", () => {
		expect(sessionShell({ shell: "pwsh.exe", shellType: "powershell", source: "detected" })).toBeUndefined();
	});

	it("forwards an explicit pin so create() uses exactly it", () => {
		expect(sessionShell({ shell: "cmd.exe", shellType: "cmd", source: "env" })).toBe("cmd.exe");
		expect(sessionShell({ shell: "cmd.exe", shellType: "cmd", source: "config" })).toBe("cmd.exe");
	});
});

describe("shellArgsFor", () => {
	it("keeps the PowerShell family non-interactive and profile-free", () => {
		expect(shellArgsFor("pwsh.exe")).toEqual(POWERSHELL_ARGS);
		expect(shellArgsFor("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toEqual(POWERSHELL_ARGS);
	});

	it("adds no args to other shells", () => {
		expect(shellArgsFor("cmd.exe")).toEqual([]);
		expect(shellArgsFor("bash")).toEqual([]);
	});
});

describe("assertSupportedInShell", () => {
	it("rejects multi-line payloads in cmd sessions with the workaround", () => {
		expect(() => assertSupportedInShell("echo a\necho b", "cmd")).toThrowError(
			/Multi-line commands are rejected in a cmd\.exe session[\s\S]*PI_TERMINAL_SHELL=powershell/,
		);
		expect(() => assertSupportedInShell("echo a\r\necho b", "cmd")).toThrow();
	});

	it("keeps single-line cmd commands and every other shell untouched", () => {
		expect(() => assertSupportedInShell("dir /b && echo DONE", "cmd")).not.toThrow();
		expect(() => assertSupportedInShell("echo a\necho b", "powershell")).not.toThrow();
		expect(() => assertSupportedInShell("echo a\necho b", "bash")).not.toThrow();
		expect(() => assertSupportedInShell("echo a\necho b", undefined)).not.toThrow();
	});
});

describe("shellDialect / shellGuideline", () => {
	it("names the active shell, dialect and pin source in the prompt guideline", () => {
		const note = shellGuideline("cmd.exe", { env: env(), probe: probe("cmd.exe"), detect: detect("pwsh.exe") });
		expect(note).toContain("cmd.exe session (cmd.exe)");
		expect(note).toContain("pinned via defaultShell");
		expect(note).toContain("one-shot");
	});

	it("describes the unpinned shell without a pin note", () => {
		const note = shellGuideline(null, { env: env(), detect: detect("pwsh.exe") });
		expect(note).toContain("PowerShell session (pwsh.exe)");
		expect(note).not.toContain("pinned via");
	});

	it("returns null instead of throwing when the pin is invalid", () => {
		expect(shellGuideline("gone", { env: env(), probe: probe(), detect: detect("pwsh.exe") })).toBeNull();
	});

	it("maps every dialect to a readable name", () => {
		expect(shellDialect("powershell")).toBe("PowerShell");
		expect(shellDialect("cmd")).toBe("cmd.exe");
		expect(shellDialect("bash")).toBe("bash");
	});
});
