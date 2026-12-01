# Changelog

All notable changes to `pi-smart-terminal`. Versions are tag-driven: pushing `vX.Y.Z` triggers CI to publish with OIDC + provenance. Date format: YYYY-MM-DD.

This file ships in the npm tarball on purpose: pi ≥ 1.5.0 reads it after an update and shows entries newer than the last seen version under "Extension Updates" (one line per package when the user turns on `collapseChangelog`).

## [Unreleased]

### Added

- Nushell as the pinned shell (`PI_TERMINAL_SHELL=nu` or `"defaultShell": "nu"`): the prompt guideline names Nushell with a Nushell example, `PI_SHELL_TYPE` is `nu`, and a pinned `nu` starts with the core's marker-hook setup. Needs smart-terminal-mcp with Nushell support.

### Changed

- The `bash` override streams output while the command runs (via the core's `exec({ onOutput })`) instead of showing it only when the command finished. Older cores without `onOutput` keep the old behavior.
