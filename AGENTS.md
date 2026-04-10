# AGENTS.md

## What this is

A single-command Raycast extension (macOS only) that displays Claude.ai plan usage limits. The entire UI lives in `src/index.tsx`.

## Dev commands

```sh
npm run dev        # live-reload in Raycast (requires Raycast installed)
npm run build      # production build via `ray build`
npm run lint       # ESLint via @raycast/eslint-config
npm run fix-lint   # ESLint with --fix
```

There is no test suite. There is no separate typecheck script — TypeScript errors surface during `build` or `dev`.

To publish to the Raycast Store (not npm):

```sh
npm run publish    # uses npx @raycast/api@latest publish
```

## Runtime prerequisite

The extension reads `~/.local/share/opencode/auth.json` at startup and extracts `anthropic.access` as the Bearer token. If that file is absent or the key is missing, the extension shows an error. This is the only external dependency — no `.env`, no additional config.

## Architecture

- Single entry point: `src/index.tsx` — no subdirectories, no shared modules.
- Uses `@raycast/api` (`Detail`, `Form`, `LocalStorage`, `ActionPanel`) and `@raycast/utils`.
- Calls `https://api.anthropic.com/api/oauth/usage` with header `anthropic-beta: oauth-2025-04-20`.
- Account name is persisted via Raycast `LocalStorage` (key `account-name`).

## Style

- Prettier: `printWidth: 120`, double quotes (`singleQuote: false`).
- ESLint extends `@raycast/eslint-config` with no overrides.
- TypeScript strict mode, `target: ES2023`, `jsx: react-jsx`.
