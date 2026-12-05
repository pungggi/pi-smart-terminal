# Changelog

All notable changes to `pi-smart-terminal`. Versions are tag-driven: pushing `vX.Y.Z` triggers CI to publish with OIDC + provenance. Date format: YYYY-MM-DD.

This file ships in the npm tarball on purpose: pi ≥ 1.5.0 reads it after an update and shows entries newer than the last seen version under "Extension Updates" (one line per package when the user turns on `collapseChangelog`).

## [Unreleased]

### Fixed

- The config file is read from the agent directory, so `PI_CODING_AGENT_DIR` and `pi --agent-dir` are honored instead of always reading `~/.pi/agent/smart-terminal.json`.
