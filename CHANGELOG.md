# Changelog

All notable changes to `pi-smart-terminal`. Versions are tag-driven: pushing `vX.Y.Z` triggers CI to publish with OIDC + provenance. Date format: YYYY-MM-DD.

This file ships in the npm tarball on purpose: pi ≥ 1.5.0 reads it after an update and shows entries newer than the last seen version under "Extension Updates" (one line per package when the user turns on `collapseChangelog`).

## [Unreleased]

## [0.7.0] - 2026-12-20

### Added

- **`declaredTools` config key**: lists terminal tools to declare from the start, next to `terminal_run`, `terminal_exec` and `terminal_read`. Why: a `defaultTools` or `--tools` pin does not reach tools that this extension registers in `session_start` (pi drops the name until the tool exists), and some turns can use neither `codemode` nor `terminal_tools`, such as the scheduled `read_only` turns of pi-schedule. With `"declaredTools": ["terminal_wait", "terminal_list"]` those turns keep both tools. A name that is not a terminal tool is reported as a warning.

### Changed

- **About half the prompt cost of the `terminal_*` tools.** Only `terminal_run`, `terminal_exec` and `terminal_read` are declared from the start. `terminal_start`, `terminal_write`, `terminal_wait`, `terminal_stop` and `terminal_list` now register with `exposure: "codemode"`. With codemode active, the declared schemas drop from 1,310 to 633 tokens (pi's estimate), plus the prompt snippets and guidelines of the undeclared tools. Why: the three tools cover almost every call, while the others paid for their schemas in every request.
  - **No capability is removed.** Codemode scripts call the undeclared tools directly, `tool_search` finds them, and the `terminal_tools` loader declares them by name. The loader now covers the five session controls too.
  - **The loader follows codemode.** It is declared only while `codemode` is not active, because scripts would make it dead weight. Switching codemode off mid-session declares it again before the next run.
  - **Resumed sessions keep their loadout.** Sessions that started before this change go on declaring the tools they were started with; the smaller set applies to new sessions.
  - **Contracts.** No parameter or result schema changed. `terminal_tools` accepts five more names and lists them.
- **Namespace `smart-terminal`**: `terminal` is an alias, the one-line description names what the tools do, and the instructions fit in 400 characters. Why: with the tools undeclared, the namespace line and `api("smart-terminal")` are how the model finds them, and codemode shows short instructions in every `api()` answer.
- **The bash prompt guideline** points at the `terminal_sessions` context section for session ids instead of `terminal_list`. Why: `terminal_list` is no longer declared.

### Fixed

- **The README no longer promises that a `defaultTools` or `--tools` pin declares `terminal_*` tools.** Why: pi drops such a pin until the tool is registered, and this extension registers its tools in `session_start` (verified on pi 1.10.0). `declaredTools` is the working alternative.
