# Changelog

All notable changes to `pi-smart-terminal`. Versions are tag-driven: pushing `vX.Y.Z` triggers CI to publish with OIDC + provenance. Date format: YYYY-MM-DD.

This file ships in the npm tarball on purpose: pi ≥ 1.5.0 reads it after an update and shows entries newer than the last seen version under "Extension Updates" (one line per package when the user turns on `collapseChangelog`).

## [Unreleased]

### Fixed

- Windows: a shell pinned by name starts the persistent session. node-pty cannot start a name without its extension, so `PI_TERMINAL_SHELL=powershell` or `cmd` ran every command as a one-shot, and `bash` started the WSL launcher `System32\bash.exe` instead of Git Bash. A bare name now gets its extension, and a bare `bash` means Git Bash, resolved in pi's order (`%ProgramFiles%\Git\bin\bash.exe`, the Git for Windows behind the `git.exe` on PATH, then another `bash.exe` on PATH, never the WSL launchers). A pin that finds only the WSL launcher fails with that advice; pass the launcher's full path to run WSL. The `shell` argument of `terminal_start` resolves a name the same way.
- Windows: a shell pinned by absolute path works again on current Windows builds, where `where` rejects every absolute path (requires smart-terminal-mcp 1.2.42, which checks the file itself).
- Windows: the one-shot fallback runs a long bash command whole. Git Bash cuts a `bash -c` argument after about 8 KB and splits unquoted ones at newlines, so part of a command ran with exit code 0 ([pi #12340](https://github.com/earendil-works/pi/issues/12340)). The command now travels in the `PI_BASH_COMMAND` environment variable, as in pi 1.8.0.
- The config file is read from the agent directory, so `PI_CODING_AGENT_DIR` and `pi --agent-dir` are honored instead of always reading `~/.pi/agent/smart-terminal.json`.

### Changed

- Requires smart-terminal-mcp 1.2.42 (absolute shell paths are validated against the file).
- Dev dependencies on pi 1.8.0; the lockfile picks up `cross-spawn` 7.1.2 and `minimatch` 11.0.9.
