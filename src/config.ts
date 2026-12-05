/**
 * Configuration for pi-smart-terminal.
 *
 * Read from `smart-terminal.json` in the agent directory — `~/.pi/agent`, or
 * wherever `PI_CODING_AGENT_DIR` / `pi --agent-dir` moves it (all keys optional):
 *
 * ```json
 * {
 *   "overrideBash": true,
 *   "userBash": false,
 *   "bashTimeoutMs": 600000,
 *   "footer": "auto",
 *   "defaultShell": null,
 *   "allToolsActive": false,
 *   "sessionStateContext": true
 * }
 * ```
 *
 * `defaultShell` pins the shell for every session in this process; the
 * `PI_TERMINAL_SHELL` env var wins over it (see ./shell.js for the full
 * resolution order). Both are resolved once and memoized, so the pin cannot
 * drift mid-session.
 *
 * `footer` accepts "auto" (show only while busy or after exit), "minimal"
 * (always-on glyph + count), "full" (verbose line with id/name/cwd) and
 * "off". Booleans are accepted for backward compatibility: true → "full",
 * false → "off".
 */

export type FooterMode = "auto" | "minimal" | "full" | "off";

const FOOTER_MODES = new Set<FooterMode>(["auto", "minimal", "full", "off"]);

export interface SmartTerminalConfig {
	/** Replace the built-in bash tool with a persistent PTY-backed session. */
	overrideBash: boolean;
	/** Route user `!` commands through the shared persistent session (opt-in). */
	userBash: boolean;
	/** Hard cap in ms for a bash command when the model passes no timeout. */
	bashTimeoutMs: number;
	/** Footer status line mode (see FooterMode). */
	footer: FooterMode;
	/** Force a specific shell for the agent session (null = auto-detect). */
	defaultShell: string | null;
	/** Register all terminal tools active instead of behind the loader. */
	allToolsActive: boolean;
	/** Inject live session state (ids/cwd/busy) into the model context each request. */
	sessionStateContext: boolean;
}

export const DEFAULT_CONFIG: SmartTerminalConfig = {
	overrideBash: true,
	userBash: false,
	bashTimeoutMs: 10 * 60 * 1000,
	footer: "auto",
	defaultShell: null,
	allToolsActive: false,
	sessionStateContext: true,
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** Merge a parsed JSON config file over the defaults. Unknown keys are ignored. */
export function mergeConfig(parsed: unknown, base: SmartTerminalConfig = DEFAULT_CONFIG): SmartTerminalConfig {
	if (!isRecord(parsed)) return { ...base };

	const merged: SmartTerminalConfig = { ...base };

	if (typeof parsed.overrideBash === "boolean") merged.overrideBash = parsed.overrideBash;
	if (typeof parsed.userBash === "boolean") merged.userBash = parsed.userBash;
	if (typeof parsed.bashTimeoutMs === "number" && Number.isFinite(parsed.bashTimeoutMs) && parsed.bashTimeoutMs >= 1000) {
		merged.bashTimeoutMs = Math.floor(parsed.bashTimeoutMs);
	}
	if (typeof parsed.footer === "boolean") merged.footer = parsed.footer ? "full" : "off";
	else if (typeof parsed.footer === "string" && FOOTER_MODES.has(parsed.footer as FooterMode)) {
		merged.footer = parsed.footer as FooterMode;
	}
	if (typeof parsed.defaultShell === "string" && parsed.defaultShell.length > 0) merged.defaultShell = parsed.defaultShell;
	if (typeof parsed.allToolsActive === "boolean") merged.allToolsActive = parsed.allToolsActive;
	if (typeof parsed.sessionStateContext === "boolean") merged.sessionStateContext = parsed.sessionStateContext;

	return merged;
}
