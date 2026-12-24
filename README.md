# Folio

English | [中文](README.zh-CN.md)

Folio is an AI-native study workspace. It provides video playback, PDF and EPUB reading, and Markdown editing and reading, and connects to an agent over the ACP v2 protocol for AI-assisted study.

## Features

- **Workspace**: Organize and group related study files inside a local workspace folder.
- **Markdown editing and reading**: Built on CodeMirror 6 with `/` slash commands and LaTeX math rendering.
- **PDF and EPUB reading**: Read PDF and EPUB books with annotations and search. When an ACP backend advertises `_folio/ocr`, scanned pages can also be forwarded for OCR.
- **Video playback**: Supports playback speed, A-B loop, and subtitles, plus a preprocessing pipeline that helps the agent understand video content. Connects to the Markdown editor so you can excerpt timestamps and subtitles directly into `.md` files.
- **Agent-assisted study**: Connects to agents over ACP v2 and MCP (currently tested with `codex` only). Supports real-time Q&A grounded in preprocessed videos, generating Markdown notes, organizing existing notes, and interactive study flows inspired by Intelligent UI.
- **ASR and OCR**: Supports Whisper-compatible ASR APIs for subtitle transcription, and forwards `_folio/ocr` requests when supported by the active ACP backend.
- **Plugin system**: Built on Cordis so you can extend Folio with local plugins.

## Prerequisites

- Node.js 22.19 or newer
- pnpm 12
- `ffmpeg` and `ffprobe` on `PATH` for video metadata and frame extraction
- Optional: `pdftotext` (Poppler) on `PATH` if you want the agent to extract text from PDFs via MCP (`folio_book_read`)
- An agent client that supports the ACP v2 protocol (currently tested with `codex` only; install the official Codex CLI via `npm install -g @openai/codex` and run `codex login` before starting AI features)

## Quick start

```bash
# Install dependencies
pnpm install

# Start the web build watcher and local server (uses your configured driver, default: codex)
pnpm dev

# Start with a specific folder or port
pnpm dev -- --workspace /path/to/your/notes --port 9000
```

After startup, open the local URL printed in the terminal (default `http://127.0.0.1:18787/`) in your browser.

## AI backend drivers

- `codex` (default): Official Codex ACP v2 backend (`--backend codex` with `pnpm dev`, or `--driver codex` with `folio-server` / release launcher).
- `agy` (`@folio/agy-bridge`): Experimental stdio bridge for the Antigravity CLI (`--backend agy` with `pnpm dev`, or `--driver agy` with `folio-server` / release launcher). Status is untested. Folio does not guarantee that this bridge works or that it complies with Antigravity or Google Terms of Service. Use with caution.

## Development and test commands

```bash
pnpm lint         # Run ESLint on all packages
pnpm typecheck    # Typecheck all 7 workspace packages
pnpm test         # Run unit tests across all packages and release script tests
pnpm build        # Build all packages to dist/
pnpm e2e          # Run Playwright end-to-end tests
pnpm release      # Package distributable archives into release/
```

## Documentation

- [User guide](docs/user-guide.md)
- [Architecture](docs/architecture.md)
- [Plugin development](docs/plugin-development.md)
- [Roadmap](ROADMAP.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [Third-party notices](THIRD_PARTY_NOTICES.md)

## License

[MIT](LICENSE)

## Acknowledgments

Folio builds on open-source projects including React, Vite, TypeScript, Zustand, CodeMirror 6, KaTeX, Radix UI, Lucide, react-markdown, PDF.js, JSZip, DOMPurify, Cordis, Zod, ws, Agent Client Protocol (ACP), and Model Context Protocol (MCP), along with the MiSans, Inter, Newsreader, and JetBrains Mono fonts. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the full list and licenses. Thanks to the developers of these projects for their contributions to the open-source community.
