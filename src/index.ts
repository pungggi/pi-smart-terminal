/**
 * pi-smart-terminal — persistent PTY terminal sessions for pi.
 *
 * Deep integration:
 *  - Overrides the built-in bash tool with a persistent PTY-backed session
 *    (keeps pi's native rendering/truncation via createBashTool operations).
 *  - Registers the terminal_* tool family with pi-native dynamic loading.
 *    Only terminal_run / terminal_exec / terminal_read are declared upfront;
 *    the rest are reached through codemode scripts or the terminal_tools
 *    loader, which is declared only while codemode is not active.
 *  - /term live session overlay, /terminals listing, footer status line.
 *  - Injects live session state into the model context (context_with_system):
 *    sessionIds and their current cwd survive compaction.
 *  - Optional: routes user `!` commands through the shared session.
 *  - Cleans up every PTY on session_shutdown.
 *
 * The native node-pty chain (via smart-terminal-mcp) is loaded lazily and
 * defensively: if the module cannot load, pi starts normally without this
 * extension's tools and shows a single error notification.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
	createBashToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { DEFAULT_CONFIG, mergeConfig, type SmartTerminalConfig } from "./config.js";
import { buildSessionStateSection } from "./context-state.js";
import { FOOTER_STATUS_KEY, buildFooterText } from "./footer.js";
import { tuiHeight } from "./overlay.js";
import { registerTerminalRenderers } from "./renderers.js";
import type { LoaderExposure } from "./tools.js";

/** The tool through which codemode scripts call tools that are not declared. */
const CODEMODE_TOOL = "codemode";

// These modules transitively import node-pty — loaded lazily in ensureLoaded().
type LazyModules = {
	tools: typeof import("./tools.js");
	bashBackend: typeof import("./bash-backend.js");
	runtime: typeof import("./runtime.js");
	shell: typeof import("./shell.js");
};

export default function smartTerminalExtension(pi: ExtensionAPI, config: SmartTerminalConfig = loadConfigFile()) {
	// pi ≥ 1.0.1: compact rendering for terminal_* calls, by NAME and
	// independent of registration — covers deferred tools and terminal_*
	// calls in resumed sessions / HTML exports even when the tool behind
	// them is not registered (e.g. after a native load failure). No-op on
	// older pi; never intercepts bash (the override keeps pi's shell
	// rendering).
	registerTerminalRenderers(pi);

	let modules: LazyModules | null = null;
	let loadError: string | null = null;
	let loadPromise: Promise<void> | null = null;
	let footerTimer: ReturnType<typeof setInterval> | null = null;
	let lastRegisteredCwd: string | null = null;
	let loaderExposure: LoaderExposure = "direct";

	/**
	 * Exposure of the terminal_tools loader. While codemode is active, scripts
	 * call every terminal tool directly and the codemode section names the
	 * namespace, so a declared loader would only cost prompt tokens: it then
	 * registers as script-callable and undeclared. Without codemode it is the
	 * model's only way to the tools that are not declared, so it stays declared.
	 */
	function loaderExposureFor(activeTools: readonly string[]): LoaderExposure {
		return activeTools.includes(CODEMODE_TOOL) ? "codemode" : "direct";
	}

	function ensureLoaded(): Promise<void> {
		loadPromise ??= (async () => {
			try {
				// Probe the native chain first so a missing/incompatible native
				// build surfaces here instead of breaking half the extension.
				await import("./core.js");
				const [tools, bashBackend, runtime, shell] = await Promise.all([
					import("./tools.js"),
					import("./bash-backend.js"),
					import("./runtime.js"),
					import("./shell.js"),
				]);
				modules = { tools, bashBackend, runtime, shell };
			} catch (err) {
				loadError = (err as Error)?.message ?? String(err);
			}
		})();
		return loadPromise;
	}

	async function registerSessionScoped(cwd: string, ctx: ExtensionContext): Promise<void> {
		if (!modules) return;

		// terminal tools + loader (idempotent re-registration per session)
		loaderExposure = loaderExposureFor(pi.getActiveTools());
		modules.tools.registerTerminalTools(pi, config, { loaderExposure });
		const unknown = modules.tools.applyInitialActiveTools(pi, config);
		if (unknown.length > 0) {
			const message = `smart-terminal: declaredTools ignores names that are not terminal tools: ${unknown.join(", ")}`;
			// Without a UI (print, rpc) there is no notification area. stderr is where
			// pi's own extension diagnostics go in that case.
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
			else console.warn(message);
		}

		// Bash override: pi's native bash tool with a persistent PTY backend.
		// Registered per session so the tool's declared cwd matches reality.
		if (config.overrideBash && cwd !== lastRegisteredCwd) {
			const operations = modules.bashBackend.createPtyBashOperations(config);
			const bashTool = createBashToolDefinition(cwd, { operations });
			// Name the shell up front: agents write command strings against the
			// dialect they expect, so knowing it before the first call removes a
			// whole class of PowerShell/cmd trial and error. Null only when the
			// pin is invalid — that error then surfaces on the first bash call.
			const shellNote = modules.shell.shellGuideline(config.defaultShell);
			pi.registerTool({ ...bashTool, promptGuidelines: bashPromptGuidelines(bashTool, shellNote, config) });
			lastRegisteredCwd = cwd;
		}
	}

	function refreshFooter(ui: ExtensionContext["ui"]): void {
		if (!modules) return;
		const sessions = modules.runtime.runtime.manager?.list({ verbose: true }) ?? [];
		const text = buildFooterText(sessions, {
			agentSessionId: modules.runtime.runtime.agentSessionId,
			mode: config.footer,
		});
		ui.setStatus(FOOTER_STATUS_KEY, text);
	}

	pi.on("session_start", async (_event, ctx) => {
		await ensureLoaded();

		if (!modules) {
			if (ctx.hasUI) {
				ctx.ui.notify(`smart-terminal: disabled — native PTY load failed: ${loadError}`, "error");
			}
			return;
		}

		await registerSessionScoped(ctx.cwd, ctx);

		if (config.footer !== "off") {
			refreshFooter(ctx.ui);
			footerTimer = setInterval(() => refreshFooter(ctx.ui), 2000);
		}
	});

	// Declared only while codemode is off. Switching codemode off mid-session must
	// not strand the model: the loader is then its only way to the tools that are
	// not declared, so it becomes declared again before the next run.
	//
	// The reverse is deliberately not handled. A loader that is already declared
	// stays declared when codemode is switched on: pi keeps an active tool active
	// across a re-registration, and this extension cannot tell its own declaration
	// apart from one the user chose. That costs tokens and breaks nothing. The
	// loader is script-only again in the next session that starts with codemode
	// active, which is where `loaderExposure` is set.
	pi.on("before_agent_start", async () => {
		if (!modules || loaderExposure !== "codemode") return;
		const next = loaderExposureFor(pi.getActiveTools());
		if (next === loaderExposure) return;
		loaderExposure = next;
		modules.tools.registerToolLoader(pi, next);
	});

	// Live session state in the model context (pi ≥ 0.87 context_with_system):
	// one trailing system message per request listing live sessions — the
	// model always knows its sessionIds and their current cwd, even after
	// compaction. Stateless (never persisted), so history stays clean and the
	// provider prefix remains cache-stable.
	pi.on("context_with_system", async (event) => {
		if (!config.sessionStateContext || !modules) return undefined;
		const sessions = modules.runtime.runtime.manager?.list({ verbose: true }) ?? [];
		const section = buildSessionStateSection(sessions);
		if (!section) return undefined;
		return {
			messages: [
				...event.messages,
				{
					role: "system" as const,
					content: "",
					sections: { terminal_sessions: section },
					timestamp: Date.now(),
				},
			],
		};
	});

	pi.on("session_shutdown", async () => {
		if (footerTimer) clearInterval(footerTimer);
		footerTimer = null;
		// PTY cleanup — no orphaned processes when pi exits or switches sessions.
		modules?.runtime.destroyRuntime();
	});

	pi.on("user_bash", async () => {
		if (!config.userBash || !modules) return undefined;
		// Route `!` commands through the same persistent session the agent
		// uses. Full-screen interactive commands (!vim…) keep pi's native
		// behavior; that's why this is opt-in via config.
		return { operations: modules.bashBackend.createPtyBashOperations(config) };
	});

	// /term — live session overlay
	pi.registerCommand("term", {
		description: "Live view of terminal sessions (Tab switch, ↑↓ scroll, f follow, q close)",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui" || !modules) {
				ctx.ui.notify("smart-terminal not available in this mode.", "warning");
				return;
			}
			const manager = modules.runtime.runtime.manager;
			const sessions = manager?.list({ verbose: true }).filter((s) => s.alive) ?? [];
			if (sessions.length === 0) {
				ctx.ui.notify("No active terminal sessions yet — run a bash command first.", "info");
				return;
			}

			// Open the most recently active session directly; switching happens
			// inside the overlay (Tab / Shift+Tab), no picker prompt.
			sessions.sort((a, b) => (b.lastActivity ?? "").localeCompare(a.lastActivity ?? ""));
			const initialId = sessions[0].id;

			const source = {
				list: () =>
					(manager?.list({ verbose: false }) ?? []).map((s) => ({ id: s.id, name: s.name })),
				get: (id: string) => {
					try {
						return manager?.get(id);
					} catch {
						return undefined;
					}
				},
			};

			const { TerminalView, startPolling, stopPolling } = await import("./overlay.js");

			await ctx.ui.custom((tui, _theme, _keybindings, done) => {
				const requestRender = () => (tui as { requestRender: () => void }).requestRender();
				let handle: ReturnType<typeof startPolling> | null = null;

				const view = new TerminalView({
					source,
					initialSessionId: initialId,
					// Live theme getter: the default `system` theme rebuilds when the
					// terminal switches light/dark; reading per render keeps the
					// overlay in sync instead of pinning the theme at open time.
					getTheme: () => ctx.ui.theme,
					height: tuiHeight(tui),
					requestRender,
					done: () => {
						stopPolling(handle);
						done(undefined);
					},
				});
				handle = startPolling(view);
				return view as never;
			});
		},
	});

	// /terminals — quick session listing
	pi.registerCommand("terminals", {
		description: "List active terminal sessions",
		handler: async (_args, ctx) => {
			const manager = modules?.runtime.runtime.manager;
			const sessions = manager?.list({ verbose: true }) ?? [];
			if (sessions.length === 0) {
				ctx.ui.notify("No active terminal sessions.", "info");
				return;
			}
			const lines = sessions.map(
				(s) =>
					`${s.alive ? "●" : "○"} ${s.id}${s.name ? ` (${s.name})` : ""} ${s.busy ? "[busy]" : ""} ${s.cwd ?? ""}`,
			);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}

/**
 * Prompt guidelines of the bash override: pi's own, the shell dialect, and how
 * to work with the persistent session it runs in.
 */
export function bashPromptGuidelines(
	bashTool: { promptGuidelines?: string[] },
	shellNote: string | null | undefined,
	config: Pick<SmartTerminalConfig, "sessionStateContext">,
): string[] {
	// terminal_list is not declared, so name the two ways to reach it.
	const sessionsHint = config.sessionStateContext
		? "The terminal_sessions section lists the live sessions and their ids."
		: "List sessions with terminal_list: from a codemode script, or after declaring it with terminal_tools.";
	return [
		...(bashTool.promptGuidelines ?? []),
		...(shellNote ? [shellNote] : []),
		"The bash tool runs in a persistent PTY session: working directory, environment variables and background processes persist across calls. " +
			sessionsHint +
			" Use terminal_read to fetch output of commands still running.",
		"The timeout parameter is in SECONDS. Pass a small value (e.g. 30–120) unless a command genuinely needs longer; multi-line quoted scripts are unreliable in the PTY — rewrite files with the edit/write tools instead of node -e one-liners. In codemode, call tools.bash or tools.terminal_exec for shell chains instead of wrapping them in terminal_run powershell.exe/bash -c.",
	];
}

function loadConfigFile(): SmartTerminalConfig {
	const path = join(homedir(), ".pi", "agent", "smart-terminal.json");
	try {
		return mergeConfig(JSON.parse(readFileSync(path, "utf-8")), DEFAULT_CONFIG);
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}
