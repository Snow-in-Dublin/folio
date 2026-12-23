# Contributing to Folio

## Prerequisites

- Node.js 22.19 or newer
- pnpm 12
- `ffmpeg` and `ffprobe` on `PATH` for real media preprocessing

## Development setup

1. Install dependencies:

```bash
pnpm install
```

2. Start the local web build watcher and server (uses the driver in Settings, defaulting to `codex`):

```bash
pnpm dev
```

3. Open the local URL printed in the terminal.

## Verification before opening a pull request

Run all four checks and confirm they pass:

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

For end-to-end browser tests:

```bash
pnpm --filter @folio/web exec playwright install chromium   # once
pnpm e2e
```

They use a mock AI backend and temporary folders, so no account or setup is needed. To use a Chromium that is already installed, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`.

## Code and commit guidelines

- For larger feature changes, open an issue first to discuss the design and scope before implementing.
- Keep pull requests focused on one change.
- Write commit messages in clear English using imperative mood, for example `feat(web): add keyboard shortcut for bookmark creation`. You may use translation tools to translate commit messages into English.
- Keep business logic in pure functions and validate external inputs at package or transport boundaries.
- Test observable behavior through public interfaces instead of internal implementation details.
- Update `docs/` when changing public architecture, CLI flags, or plugin APIs.
