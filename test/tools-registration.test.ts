import { describe, expect, it, vi } from "vitest";

import {
	ALL_TOOL_NAMES,
	CODEMODE_TOOLS,
	DIRECT_TOOLS,
	EXTRA_TOOLS,
	LOADABLE_TOOLS,
	TERMINAL_NAMESPACE,
	applyInitialActiveTools,
	registerToolLoader,
	registerTerminalTools,
} from "../src/tools.js";
import * as core from "../src/core.js";
import { DEFAULT_CONFIG, type SmartTerminalConfig } from "../src/config.js";
import { runtime } from "../src/runtime.js";
import smartTerminalExtension, { bashPromptGuidelines } from "../src/index.js";

interface RegisteredTool {
	name: string;
	description: string;
	promptGuidelines?: string[];
	exposure?: string;
	namespace?: { name: string; aliases?: readonly string[] };
	annotations?: Record<string, boolean | undefined>;
	outputSchema?: unknown;
	parameters?: unknown;
	execute: (id: string, params: unknown) => Promise<unknown>;
}

type Handler = (event: never, ctx: never) => Promise<unknown>;

/**
 * Mock ExtensionAPI with pi's registration semantics: registering a `direct`
 * or `model-only` tool activates it (declares it), the other exposures do not,
 * and a tool registered again replaces the earlier definition. `seeded` is the
 * active set before the extension registers anything (defaultTools, --tools).
 */
function fakePi(seeded: readonly string[] = ["bash", "read", "edit", "write"]) {
	const tools = new Map<string, RegisteredTool>();
	const registrations = new Map<string, number>();
	const handlers = new Map<string, Handler[]>();
	let active: string[] = [...seeded];
	const pi = {
		registerTool: (tool: RegisteredTool) => {
			tools.set(tool.name, tool);
			registrations.set(tool.name, (registrations.get(tool.name) ?? 0) + 1);
			if (!tool.exposure || tool.exposure === "direct" || tool.exposure === "model-only") {
				active = [...new Set([...active, tool.name])];
			}
		},
		registerCommand: () => {},
		registerToolRenderer: () => {},
		on: (type: string, handler: Handler) => {
			const list = handlers.get(type) ?? [];
			list.push(handler);
			handlers.set(type, list);
		},
		getAllTools: () => [...tools.values()].map((t) => ({ name: t.name, description: t.description })),
		getActiveTools: () => [...active],
		setActiveTools: (names: string[]) => {
			active = [...names];
		},
		setStatus: () => {},
		__tools: tools,
		__registrations: registrations,
		__handlers: handlers,
		__notifications: [] as Array<{ message: string; level: string }>,
	};
	return pi;
}

/** A tool's exposure with pi's default applied. */
function exposureOf(tool: RegisteredTool | undefined): string {
	return tool?.exposure ?? "direct";
}

/** Tokens pi estimates for a declared tool: pi-ai's estimateToolsTokens. */
const CHARS_PER_TOKEN = 3.5;
function declarationTokens(tool: RegisteredTool): number {
	const declaration = {
		name: tool.name,
		description: tool.description,
		parameters: JSON.parse(JSON.stringify(tool.parameters)),
	};
	return Math.ceil(JSON.stringify(declaration).length / CHARS_PER_TOKEN);
}

function declaredTokens(pi: ReturnType<typeof fakePi>, loaderExposure: "direct" | "codemode"): number {
	registerTerminalTools(pi as never, DEFAULT_CONFIG, { loaderExposure });
	return pi
		.getActiveTools()
		.filter((name) => pi.__tools.has(name))
		.reduce((total, name) => total + declarationTokens(pi.__tools.get(name)!), 0);
}

/** The active set as a sorted list: registration order is not part of the contract. */
function sortedActive(pi: ReturnType<typeof fakePi>): string[] {
	return [...pi.getActiveTools()].sort();
}

/** Drive the extension through session_start with an explicit config. */
async function startSession(
	pi: ReturnType<typeof fakePi>,
	config: SmartTerminalConfig = DEFAULT_CONFIG,
	withUI = true,
) {
	smartTerminalExtension(pi as never, { ...config });
	const ctx = {
		cwd: process.cwd(),
		hasUI: withUI,
		ui: {
			setStatus: () => {},
			notify: (message: string, level: string) => pi.__notifications.push({ message, level }),
		},
	};
	for (const handler of pi.__handlers.get("session_start") ?? []) {
		await handler({ cwd: process.cwd(), reason: "startup" } as never, ctx as never);
	}
}

async function shutdown(pi: ReturnType<typeof fakePi>) {
	for (const handler of pi.__handlers.get("session_shutdown") ?? []) {
		await handler({} as never, {} as never);
	}
}

describe("registerTerminalTools (exposure model)", () => {
	const pi = fakePi([]);
	registerTerminalTools(pi as never);
	const tools = [...pi.__tools.values()];
	const byName = pi.__tools;

	it("registers the full catalog (16 session tools + loader)", () => {
		expect(tools.map((t) => t.name).sort()).toEqual([...ALL_TOOL_NAMES, "terminal_tools"].sort());
		expect(ALL_TOOL_NAMES).toEqual([...DIRECT_TOOLS, ...CODEMODE_TOOLS, ...EXTRA_TOOLS]);
		expect(ALL_TOOL_NAMES).toHaveLength(16);
	});

	it("declares only terminal_run, terminal_exec, terminal_read and the loader from the start", () => {
		expect(sortedActive(pi)).toEqual([...DIRECT_TOOLS, "terminal_tools"].sort());
		for (const name of DIRECT_TOOLS) expect(exposureOf(byName.get(name)), name).toBe("direct");
		// Nothing else is declared, so its schema never reaches the prompt.
		expect(pi.getActiveTools()).not.toContain("terminal_start");
		expect(pi.getActiveTools()).not.toContain("terminal_stop");
	});

	it("keeps every other tool callable from codemode scripts", () => {
		for (const name of CODEMODE_TOOLS) expect(byName.get(name)?.exposure, name).toBe("codemode");
		for (const name of EXTRA_TOOLS) expect(byName.get(name)?.exposure, name).toBe("deferred");
		expect(LOADABLE_TOOLS).toEqual([...CODEMODE_TOOLS, ...EXTRA_TOOLS]);
	});

	it("puts every tool in the smart-terminal namespace", () => {
		for (const tool of tools) {
			expect(tool.namespace?.name, tool.name).toBe(TERMINAL_NAMESPACE.name);
		}
		// The tools are named terminal_*: scripts looking them up that way find the namespace.
		expect(TERMINAL_NAMESPACE.aliases).toContain("terminal");
	});

	it("keeps the namespace instructions short enough for codemode to show them unprompted", () => {
		// codemode prints namespace instructions of up to 400 characters in every
		// api() answer that mentions the namespace; longer ones cost a second call.
		expect(TERMINAL_NAMESPACE.instructions?.replace(/\s+/g, " ").length).toBeLessThanOrEqual(400);
		expect(TERMINAL_NAMESPACE.description).toMatch(/start.*wait.*stop/);
		expect(TERMINAL_NAMESPACE.instructions).toContain("bash/terminal_exec");
		expect(TERMINAL_NAMESPACE.instructions).toContain("terminal_run");
		expect(TERMINAL_NAMESPACE.instructions).toContain("bash -c");
	});

	it("guides models to use bash/terminal_exec for shell chains instead of terminal_run wrappers", () => {
		const guidelines = byName.get("terminal_run")?.promptGuidelines?.join(" ") ?? "";
		expect(guidelines).toContain("direct binaries");
		expect(guidelines).toContain("powershell.exe -Command");
		expect(guidelines).toContain("bash -c");
		expect(guidelines).toContain("terminal_exec");
		expect(guidelines).toContain("cwd");
		expect(guidelines).not.toContain("UTF-8");
	});

	it("declares an outputSchema on every tool", () => {
		for (const tool of tools) {
			expect(tool.outputSchema, tool.name).toBeDefined();
		}
	});

	it("marks observers read-only and killers/writers destructive", () => {
		const readOnly = [
			"terminal_read",
			"terminal_list",
			"terminal_get_history",
			"terminal_wait",
			"terminal_watch",
			"terminal_run_paged",
		];
		for (const name of readOnly) {
			expect(byName.get(name)?.annotations?.readOnlyHint, name).toBe(true);
		}
		expect(byName.get("terminal_stop")?.annotations?.destructiveHint).toBe(true);
		expect(byName.get("terminal_write_file")?.annotations?.destructiveHint).toBe(true);
	});

	it("exposes since on terminal_wait and tolerates pre-1.2.40 results", () => {
		const wait = byName.get("terminal_wait")! as unknown as {
			parameters?: { properties?: Record<string, { type?: string }> };
			outputSchema?: { properties?: Record<string, { type?: string | string[] }> };
		};
		expect(wait.parameters?.properties?.since?.type).toBe("number");
		// position arrives with smart-terminal-mcp >= 1.2.40; must stay optional so
		// older ^1.2.x installs (no position field) still validate.
		expect(wait.outputSchema?.properties?.position).toMatchObject({ type: "number" });
		expect(JSON.stringify(wait.outputSchema)).not.toMatch(/"required"\s*:\s*\[[^\]]*"position"/);
	});
});

describe("terminal_tools loader", () => {
	it("is declared by default and script-callable only on request", () => {
		const declared = fakePi();
		registerTerminalTools(declared as never);
		expect(exposureOf(declared.__tools.get("terminal_tools"))).toBe("direct");
		expect(declared.getActiveTools()).toContain("terminal_tools");

		const bridged = fakePi(["codemode"]);
		registerTerminalTools(bridged as never, DEFAULT_CONFIG, { loaderExposure: "codemode" });
		expect(bridged.__tools.get("terminal_tools")?.exposure).toBe("codemode");
		expect(bridged.getActiveTools()).not.toContain("terminal_tools");
	});

	it("replaces the loader instead of duplicating it when re-registered", () => {
		const pi = fakePi(["codemode"]);
		registerTerminalTools(pi as never, DEFAULT_CONFIG, { loaderExposure: "codemode" });
		// codemode switched off: the loader becomes declared again.
		registerToolLoader(pi as never, "direct");
		expect(exposureOf(pi.__tools.get("terminal_tools"))).toBe("direct");
		expect(pi.getActiveTools()).toContain("terminal_tools");
		expect(pi.__registrations.get("terminal_tools")).toBe(2);
		expect([...pi.__tools.keys()].filter((name) => name === "terminal_tools")).toHaveLength(1);
	});

	it("lists every loadable tool with its description", async () => {
		const pi = fakePi();
		registerTerminalTools(pi as never);
		const loader = pi.__tools.get("terminal_tools")!;
		const result = (await loader.execute("t1", { list: true })) as {
			content: Array<{ type: string; text: string }>;
			structuredContent: { tools: Array<{ name: string; description: string }> };
		};
		expect(result.content[0]?.type).toBe("text");
		expect(JSON.parse(result.content[0].text).tools).toHaveLength(LOADABLE_TOOLS.length);
		expect(result.structuredContent.tools.map((t) => t.name)).toEqual([...LOADABLE_TOOLS]);
		expect(result.structuredContent.tools.every((t) => t.description.length > 0)).toBe(true);
		expect(loader.description).toContain(LOADABLE_TOOLS.join(", "));
	});

	it("declares session controls and extras on demand", async () => {
		const pi = fakePi();
		registerTerminalTools(pi as never);
		const loader = pi.__tools.get("terminal_tools")!;
		const activate = async (names: string[]) =>
			(await loader.execute("t1", { names })) as {
				structuredContent: { activated: string[]; alreadyActive: string[] };
			};

		const first = await activate(["terminal_stop", "terminal_watch"]);
		expect(first.structuredContent.activated).toEqual(["terminal_stop", "terminal_watch"]);
		expect(pi.getActiveTools()).toEqual(expect.arrayContaining(["terminal_stop", "terminal_watch"]));
		// Still declared for the declared tools; the loader never drops anything.
		expect(pi.getActiveTools()).toEqual(expect.arrayContaining([...DIRECT_TOOLS]));

		const again = await activate(["terminal_stop"]);
		expect(again.structuredContent).toEqual({ activated: [], alreadyActive: ["terminal_stop"] });
	});

	it("rejects names that are not loadable and names the available ones", async () => {
		const pi = fakePi();
		registerTerminalTools(pi as never);
		const loader = pi.__tools.get("terminal_tools")!;
		await expect(loader.execute("t1", { names: ["terminal_read", "terminal_bogus"] })).rejects.toThrow(
			/Unknown or non-loadable tools: terminal_read, terminal_bogus\. Available: terminal_start,/,
		);
		expect(pi.getActiveTools()).not.toContain("terminal_bogus");
	});
});

describe("applyInitialActiveTools", () => {
	const dormant = { allToolsActive: false, declaredTools: [] };

	it("leaves the active set untouched by default", () => {
		const pi = fakePi([]);
		registerTerminalTools(pi as never);
		pi.setActiveTools(["terminal_exec", "terminal_watch"]); // e.g. a restored session
		expect(applyInitialActiveTools(pi as never, dormant)).toEqual([]);
		expect(sortedActive(pi)).toEqual(["terminal_exec", "terminal_watch"]);
	});

	it("declares the tools listed in declaredTools, and reports the other names", () => {
		const pi = fakePi(["codemode"]);
		registerTerminalTools(pi as never, DEFAULT_CONFIG, { loaderExposure: "codemode" });
		const ignored = applyInitialActiveTools(pi as never, {
			allToolsActive: false,
			declaredTools: ["terminal_wait", "terminal_waitt", "terminal_list", "terminal_exec"],
		});
		expect(sortedActive(pi)).toEqual(
			["codemode", ...DIRECT_TOOLS, "terminal_wait", "terminal_list"].sort(),
		);
		// A typo would otherwise leave the tool undeclared without a trace.
		expect(ignored).toEqual(["terminal_waitt"]);
	});

	it("declares every loadable tool when allToolsActive is set", () => {
		const pi = fakePi([]);
		registerTerminalTools(pi as never, DEFAULT_CONFIG, { loaderExposure: "codemode" });
		expect(applyInitialActiveTools(pi as never, { allToolsActive: true, declaredTools: ["terminal_waitt"] })).toEqual(
			["terminal_waitt"],
		);
		// The script-only loader stays undeclared: nothing is left to load.
		expect(sortedActive(pi)).toEqual([...DIRECT_TOOLS, ...LOADABLE_TOOLS].sort());
	});
});

describe("prompt cost (pi estimates a declared tool as JSON.stringify({ name, description, parameters }).length / 3.5)", () => {
	it("stays within the declared-schema budgets", () => {
		// The old layout declared 9 tools: 1,310 tokens (sum of the per-tool estimates).
		const withCodemode = declaredTokens(fakePi(["codemode"]), "codemode");
		const withoutCodemode = declaredTokens(fakePi(), "direct");
		// Measured at introduction: terminal_run 232 + terminal_exec 258 + terminal_read 143.
		expect(withCodemode).toBeLessThanOrEqual(633);
		// Plus terminal_tools, the only declared way to the other tools without codemode.
		const loader = fakePi();
		registerTerminalTools(loader as never);
		const loaderTokens = declarationTokens(loader.__tools.get("terminal_tools")!);
		expect(loaderTokens).toBeLessThanOrEqual(180);
		expect(withoutCodemode).toBe(withCodemode + loaderTokens);
	});
});

describe("loader exposure follows codemode", () => {
	it("keeps the loader undeclared while codemode is active", async () => {
		const pi = fakePi(["bash", "codemode"]);
		await startSession(pi);
		try {
			expect(pi.__tools.get("terminal_tools")?.exposure).toBe("codemode");
			expect(sortedActive(pi)).toEqual(["bash", "codemode", ...DIRECT_TOOLS].sort());
			expect(pi.__tools.get("terminal_stop")?.exposure).toBe("codemode");
		} finally {
			await shutdown(pi);
		}
	});

	it("declares the loader when codemode is off", async () => {
		const pi = fakePi();
		await startSession(pi);
		try {
			expect(exposureOf(pi.__tools.get("terminal_tools"))).toBe("direct");
			expect(sortedActive(pi)).toEqual(
				["bash", "read", "edit", "write", ...DIRECT_TOOLS, "terminal_tools"].sort(),
			);
		} finally {
			await shutdown(pi);
		}
	});

	it("declares the tools of declaredTools next to the core tools", async () => {
		const pi = fakePi(["bash", "codemode"]);
		await startSession(pi, { ...DEFAULT_CONFIG, declaredTools: ["terminal_wait", "terminal_list"] });
		try {
			expect(sortedActive(pi)).toEqual(["bash", "codemode", ...DIRECT_TOOLS, "terminal_wait", "terminal_list"].sort());
			expect(pi.__notifications).toEqual([]);
		} finally {
			await shutdown(pi);
		}
	});

	it("reports declaredTools entries that are not terminal tools", async () => {
		const pi = fakePi(["bash", "codemode"]);
		await startSession(pi, { ...DEFAULT_CONFIG, declaredTools: ["terminal_wait", "terminal_waitt"] });
		try {
			expect(pi.__notifications).toHaveLength(1);
			expect(pi.__notifications[0]).toMatchObject({ level: "warning" });
			expect(pi.__notifications[0]?.message).toContain("terminal_waitt");
			expect(pi.__notifications[0]?.message).not.toContain("terminal_wait,");
		} finally {
			await shutdown(pi);
		}
	});

	it("writes the same warning to stderr when there is no UI", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const pi = fakePi(["bash", "codemode"]);
		try {
			await startSession(pi, { ...DEFAULT_CONFIG, declaredTools: ["terminal_waitt"] }, false);
			expect(pi.__notifications).toEqual([]);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("terminal_waitt"));
		} finally {
			warn.mockRestore();
			await shutdown(pi);
		}
	});

	it("declares the loader again when codemode is switched off before a run", async () => {
		const pi = fakePi(["bash", "codemode"]);
		await startSession(pi);
		try {
			expect(pi.__registrations.get("terminal_tools")).toBe(1);
			// Unchanged state: no re-registration.
			for (const handler of pi.__handlers.get("before_agent_start") ?? []) {
				await handler({ type: "before_agent_start" } as never, {} as never);
			}
			expect(pi.__registrations.get("terminal_tools")).toBe(1);

			pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "codemode"));
			for (const handler of pi.__handlers.get("before_agent_start") ?? []) {
				await handler({ type: "before_agent_start" } as never, {} as never);
			}
			expect(exposureOf(pi.__tools.get("terminal_tools"))).toBe("direct");
			expect(pi.getActiveTools()).toContain("terminal_tools");
		} finally {
			await shutdown(pi);
		}
	});
});

describe("terminal_run error semantics and successExitCode", () => {
	const baseResult = {
		cmd: "git",
		args: ["status"],
		exitCode: 1,
		timedOut: false,
		killed: false,
		durationMs: 12,
		stdout: { raw: "", parsed: null },
		stderr: { raw: "fatal", parsed: null },
	};

	it("sets isError from ok: boolean while preserving structuredContent", async () => {
		const spy = vi.spyOn(core, "runCommand").mockResolvedValueOnce({ ...baseResult, ok: false });
		try {
			const pi = fakePi([]);
			registerTerminalTools(pi as never);
			const result = (await pi.__tools.get("terminal_run")!.execute("t1", {
				cmd: "git",
				args: ["status"],
			})) as { isError?: boolean; structuredContent: { ok?: boolean; exitCode: number | null } };
			expect(result.isError).toBe(true);
			expect(result.structuredContent).toMatchObject({ ok: false, exitCode: 1 });
			expect(spy).toHaveBeenCalledWith(expect.objectContaining({ successExitCode: 0 }));
		} finally {
			spy.mockRestore();
		}
	});

	it("keeps isError unset when ok is true and preserves successExitCode: null", async () => {
		const spy = vi.spyOn(core, "runCommand").mockResolvedValueOnce({ ...baseResult, ok: true });
		try {
			const pi = fakePi([]);
			registerTerminalTools(pi as never);
			const result = (await pi.__tools.get("terminal_run")!.execute("t2", {
				cmd: "git",
				args: ["diff", "--exit-code"],
				successExitCode: null,
			})) as { isError?: boolean; structuredContent: { ok?: boolean } };
			expect(result.isError).toBeUndefined();
			expect(result.structuredContent.ok).toBe(true);
			expect(spy).toHaveBeenCalledWith(expect.objectContaining({ successExitCode: null }));
		} finally {
			spy.mockRestore();
		}
	});

	it("falls back to legacy success.ok when ok is absent", async () => {
		const spy = vi.spyOn(core, "runCommand").mockResolvedValueOnce({
			...baseResult,
			success: { ok: false, reason: "exit code 1" },
		});
		try {
			const pi = fakePi([]);
			registerTerminalTools(pi as never);
			const result = (await pi.__tools.get("terminal_run")!.execute("t3", {
				cmd: "git",
				args: ["status"],
			})) as { isError?: boolean };
			expect(result.isError).toBe(true);
		} finally {
			spy.mockRestore();
		}
	});
});

describe("terminal_run_paged and terminal_retry contracts", () => {
	it("sets isError on terminal_run_paged when ok is false while keeping pageInfo", async () => {
		const spy = vi.spyOn(core, "runCommand").mockResolvedValueOnce({
			ok: false,
			cmd: "git",
			args: ["status"],
			exitCode: 128,
			timedOut: false,
			killed: false,
			durationMs: 9,
			stdout: { raw: "line 1\nline 2", parsed: null },
			stderr: { raw: "not a git repo", parsed: null },
		});
		try {
			const pi = fakePi([]);
			registerTerminalTools(pi as never);
			const result = (await pi.__tools.get("terminal_run_paged")!.execute("p1", {
				cmd: "git",
				args: ["status"],
				pageSize: 1,
			})) as { isError?: boolean; structuredContent: { ok?: boolean; pageInfo: { totalLines: number; hasNext: boolean } } };
			expect(result.isError).toBe(true);
			expect(result.structuredContent.ok).toBe(false);
			expect(result.structuredContent.pageInfo).toMatchObject({ totalLines: 2, hasNext: true });
		} finally {
			spy.mockRestore();
		}
	});

	it("preserves successExitCode: null in terminal_retry and defaults omitted to 0", async () => {
		const previousManager = runtime.manager;
		const fakeSession = { id: "s_1" };
		runtime.manager = { get: () => fakeSession, destroyAll: () => {} } as never;
		const spy = vi.spyOn(core, "execWithRetry").mockResolvedValue({
			output: "",
			exitCode: 1,
			cwd: "/repo",
			timedOut: false,
			attempts: 1,
			retryLog: [],
		});
		try {
			const pi = fakePi([]);
			registerTerminalTools(pi as never);
			const retry = pi.__tools.get("terminal_retry")!;

			await retry.execute("r1", { sessionId: "s_1", command: "test", successExitCode: null });
			expect(spy).toHaveBeenLastCalledWith(fakeSession, expect.objectContaining({ successExitCode: null }));

			await retry.execute("r2", { sessionId: "s_1", command: "test" });
			expect(spy).toHaveBeenLastCalledWith(fakeSession, expect.objectContaining({ successExitCode: 0 }));
		} finally {
			spy.mockRestore();
			runtime.manager = previousManager;
		}
	});
});

describe("bash prompt guidelines", () => {
	const base = { promptGuidelines: ["pi guideline"] };

	it("sends the model to the terminal_sessions section, not to the undeclared terminal_list", () => {
		const guidelines = bashPromptGuidelines(base, "shell note", { sessionStateContext: true });
		expect(guidelines[0]).toBe("pi guideline");
		expect(guidelines[1]).toBe("shell note");
		const session = guidelines.find((g) => g.includes("persistent PTY session"));
		expect(session).toContain("terminal_sessions");
		expect(session).toContain("terminal_read");
		expect(guidelines.join("\n")).not.toContain("terminal_list");
		expect(guidelines.join("\n")).toContain("tools.bash or tools.terminal_exec");
	});

	it("names both ways to terminal_list when the session state is not in the context", () => {
		const guidelines = bashPromptGuidelines(base, null, { sessionStateContext: false });
		const session = guidelines.find((g) => g.includes("persistent PTY session"));
		// With codemode active the loader is undeclared, so the script path must be named too.
		expect(session).toContain("codemode script");
		expect(session).toContain("terminal_list");
		expect(session).toContain("terminal_tools");
		expect(session).not.toContain("terminal_sessions");
		// No shell note → no empty bullet.
		expect(guidelines).toHaveLength(3);
	});
});

describe("context_with_system session-state injection", () => {
	it("appends a trailing terminal_sessions system message, leading prompt untouched", async () => {
		const pi = fakePi();
		await startSession(pi);
		// session_start loads the module chain lazily; then stub the manager.
		runtime.manager = {
			list: () => [
				{
					id: "s_1",
					name: null,
					cwd: "C:/repo",
					alive: true,
					busy: false,
					shellType: "pwsh",
				},
			],
			destroyAll: () => {},
		} as never;

		try {
			const leading = { role: "system", content: "prompt", timestamp: 1 };
			const user = { role: "user", content: "hello", timestamp: 2 };
			const handler = pi.__handlers.get("context_with_system")?.[0];
			expect(handler).toBeDefined();

			const result = (await handler!({ type: "context_with_system", messages: [leading, user] } as never, {} as never)) as {
				messages: Array<Record<string, unknown>>;
			};

			expect(result.messages).toHaveLength(3);
			expect(result.messages[0]).toBe(leading); // prompt stays at index 0
			const injected = result.messages[2] as {
				role: string;
				content: string;
				sections: Record<string, string>;
				timestamp: number;
			};
			expect(injected.role).toBe("system");
			expect(injected.sections.terminal_sessions).toContain("s_1");
			expect(injected.sections.terminal_sessions).toContain("cwd=C:/repo");
			expect(typeof injected.timestamp).toBe("number");
		} finally {
			await shutdown(pi);
		}
	});

	it("injects nothing when no live sessions exist", async () => {
		const pi = fakePi();
		await startSession(pi);
		runtime.manager = { list: () => [], destroyAll: () => {} } as never;
		try {
			const handler = pi.__handlers.get("context_with_system")?.[0];
			const result = await handler!({ type: "context_with_system", messages: [{ role: "system", content: "p", timestamp: 1 }] } as never, {} as never);
			expect(result).toBeUndefined();
		} finally {
			await shutdown(pi);
		}
	});
});
