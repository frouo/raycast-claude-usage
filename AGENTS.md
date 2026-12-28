# AGENTS.md

## What this is

A Raycast extension (macOS only) that displays Claude.ai plan usage limits, as a view (`src/index.tsx`) and a menu bar item (`src/menubar.tsx`). Login, cache and API code is shared in `src/usage.ts`.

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

OpenCode 2 at `~/.opencode/bin/opencode`, with a Claude OAuth account (`opencode auth login anthropic`).

## Architecture

- Accounts come from `opencode auth export anthropic`, switching uses `opencode auth switch anthropic <id>`, renaming uses `opencode api credential.update` (`auth` has no rename).
- OpenCode owns the tokens: never refresh them here (it could invalidate OpenCode's login) and never log the export output.
- Calls `https://api.anthropic.com/api/oauth/usage` with header `anthropic-beta: oauth-2025-04-20`.
- Cache and 429 backoff are stored per account in Raycast `LocalStorage`. Data under 1 minute old is reused unless refresh is forced; a 429 backoff is never bypassed.
- The menu bar refreshes every 30 minutes.

## Style

- Prettier: `printWidth: 120`, double quotes (`singleQuote: false`).
- ESLint extends `@raycast/eslint-config` with no overrides.
- TypeScript strict mode, `target: ES2023`, `jsx: react-jsx`.
