# Third-Party Notices

Folio's source code is licensed under the MIT License (see `LICENSE`). This document lists the key third-party fonts, runtime open-source libraries, and bundled components used by Folio.

For source checkouts, license files reside in each dependency directory under `node_modules`. For distributed release archives, server dependency licenses reside under `app/node_modules/` and full license texts for bundled web dependencies and fonts (including SIL OFL-1.1 and dependencies whose npm packages omit a `LICENSE` file) are collected in `THIRD_PARTY_LICENSES.txt` at the archive root.

## Bundled Fonts

> **Important notice regarding MiSans**: The MiSans font files bundled in built web assets (`packages/web/dist/assets/` and release archives `web/assets/`) are **NOT** licensed under the MIT License. They remain the intellectual property of Beijing Xiaomi Mobile Software Co., Ltd. and are governed by Xiaomi's [MiSans Font License Agreement](https://hyperos.mi.com/font-download/MiSans%E5%AD%97%E4%BD%93%E7%9F%A5%E8%AF%86%E4%BA%A7%E6%9D%83%E8%AE%B8%E5%8F%AF%E5%8D%8F%E8%AE%AE.pdf) (non-transferable, revocable license; redistribution of the font files standalone or modification of the font software is prohibited, and in-software attribution is included in Settings → About).

| Package | Version | License | Notes |
| --- | --- | --- | --- |
| `misans` | 5.0.0 | Apache-2.0 (packaging scripts) / Xiaomi MiSans Font License (font files) | Xiaomi MiSans variable webfont (`dsrkafuu/misans`). Excluded from Folio's MIT license; subject to Xiaomi's MiSans Font License Agreement. |
| `@fontsource-variable/inter` | 5.3.1 | SIL OFL-1.1 | Inter variable font (Copyright 2020 The Inter Project Authors) |
| `@fontsource-variable/newsreader` | 5.3.1 | SIL OFL-1.1 | Newsreader variable font (Copyright 2020 The Newsreader Project Authors) |
| `@fontsource/jetbrains-mono` | 5.3.1 | SIL OFL-1.1 | JetBrains Mono monospace font (Copyright 2020 JetBrains s.r.o.) |

## Server & Agent Runtime Dependencies

| Package | Version | License | Notes |
| --- | --- | --- | --- |
| `@agentclientprotocol/codex-acp` | 2.16.1 | Apache-2.0 | Official Codex ACP v2 adapter (pure JS). Release archives intentionally exclude `@openai/codex` native binaries; users install the official Codex CLI separately (`npm install -g @openai/codex`). |
| `@agentclientprotocol/sdk` | 2.15.0 | Apache-2.0 | Agent Client Protocol TypeScript SDK |
| `@cordisjs/core` | 3.18.1 | MIT | Plugin lifecycle and service registry |
| `@modelcontextprotocol/server` | 2.2.0 | MIT / Apache-2.0 | Model Context Protocol server SDK (transitioning from MIT to Apache-2.0; see package `LICENSE`) |
| `katex` | 0.19.1 | MIT (code) / SIL OFL-1.1 (fonts) | Offline LaTeX math rendering in server widget sandbox and web app (KaTeX fonts Copyright Design Science, Inc. & Khan Academy, Reserved Font Names `KaTeX_*`) |
| `ws` | 8.22.0 | MIT | WebSocket server and client |
| `zod` | 4.6.5 | MIT | Schema validation |
| `yaml` | 2.9.1 | ISC | YAML parser and serializer |
| `diff` (transitive) | 9.0.0 | BSD-3-Clause | Unified diff computation |

## Web Application & Reader Dependencies

| Package | Version | License | Notes |
| --- | --- | --- | --- |
| `pdfjs-dist` | 6.5.438 | Apache-2.0 | Mozilla PDF.js rendering engine and worker (`PdfReader.module.css` also adapts TextLayer rules from Mozilla PDF.js under Apache-2.0) |
| `jszip` | 3.10.2 | MIT OR GPL-3.0-or-later | EPUB archive unpacking (used under the MIT license); brings `pako` (MIT AND Zlib) |
| `katex` | 0.19.1 | MIT (code) / SIL OFL-1.1 (fonts) | Offline LaTeX math typesetting engine and KaTeX fonts |
| `mermaid` | 12.4.1 | MIT | Offline diagram rendering engine (sandboxed `/sandbox/mermaid`) |
| `dompurify` | 3.5.1 | MPL-2.0 OR Apache-2.0 | HTML sanitization for EPUB chapters and Mermaid SVG output (used under the Apache-2.0 license) |
| `lucide-react` | 1.52.0 | ISC (and MIT for Feather-derived icons) | Icon set (also used for `favicon.svg`; Feather icons Copyright 2013-present Cole Bemis) |
| `@codemirror/*` & `@lezer/common` | 6.x / 1.5.3 | MIT | Markdown editor (`commands`, `lang-markdown`, `language`, `search`, `state`, `view`) |
| `@radix-ui/*` | 1.x | MIT | Accessible UI primitives (`checkbox`, `dialog`, `popover`, `slider`, `switch`, `tabs`, `tooltip`) |
| `react` & `react-dom` | 18.3.1 | MIT | UI library |
| `react-markdown` & `remark-gfm` | 10.1.0 / 4.0.1 | MIT | Markdown rendering |
| `zustand` | 5.1.0 | MIT | Client state management |
