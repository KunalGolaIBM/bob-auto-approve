# Repository Guidelines

## Structure

This repository contains the IBM Bob Auto-Approve VS Code extension. TypeScript source is in `src/`, command parsing and policy rules are in `src/rules/`, and tests are in `test/`. `out/` and packaged `.vsix` files are generated artifacts and are ignored by Git.

## Build and Test

Run from this directory:

- `npm ci` installs locked development dependencies.
- `npm run build` compiles TypeScript to `out/`.
- `npm test` builds and runs the Node test suite.
- `npm run package` creates a `.vsix` with `vsce`.

## Style and Tests

Use strict TypeScript, two-space indentation, double quotes, and semicolons. Follow existing `camelCase` and `PascalCase` naming. Tests use `node:test` and `node:assert/strict`; add cases to `test/rules.test.ts` for parser/policy changes and `test/integration.test.ts` for hook/settings behavior.

## Security and Configuration

Approval policy changes can run commands without prompts. Keep block-list precedence and ask on ambiguous commands. The extension installs hooks in the user's shared `~/.bob/settings/settings.json` and writes its active mode and lists to `~/.bob-auto-approve/config.json`; a separate workspace does not isolate those files. Preserve unrelated Bob hooks/settings and add regression tests for policy changes. Never commit credentials, user settings, or activity logs.

## Changes

Use concise imperative commit subjects, such as `Handle quoted shell operators`. Pull requests should describe behavior changes, compatibility or security effects, and test results. Include UI screenshots when visible controls change.
