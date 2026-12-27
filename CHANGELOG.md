# Changelog

English | [中文](CHANGELOG.zh-CN.md)

All notable changes to Folio are documented in this file.

## [0.1.1] - 2026-12-27

### Added

- **Agent chat image input**: Attach images to Agent messages via file picker, `Ctrl/Cmd+V` clipboard paste, or drag-and-drop (PNG, JPEG, WebP, GIF; up to 6 images / 10 MB each / 20 MB total). Includes 56×56 pending thumbnails with remove buttons, image-only and image+text sending over ACP v2 `image` content blocks, inline thumbnails with full-screen Lightbox zoom preview, history replay and regeneration support, and automatic gating based on backend `promptCapabilities.image`.
- **Built-in Handwriting plugin (`folio.handwriting`)**: Pressure-sensitive handwriting for Markdown notes with inline SVG handwriting blocks and full-page anchored ink overlays (v2 document-block anchoring with v1 read compatibility and automatic backup), stylus pressure/tilt, palm rejection, floating toolbar, OneNote-style freeform downward canvas expansion that persists across reloads, and touch drag scrolling with inertia.
- **Library batch video preprocessing queue**: Batch enqueue dialog, background tasks popover, pause/resume/retry controls, and crash-safe persistence and recovery protocol across restarts.
- **Session management & persistence**: Delete backend sessions directly from conversation history (`session/delete`), persist core UI and active conversation state across restarts with automatic history replay, and switch the default local server port to `18787`.

### Changed

- Bumped Folio, workspace packages, host SDK version, and the built-in handwriting plugin to `0.1.1`.
- Stripped bundled `@openai/codex` native binaries from `@agentclientprotocol/codex-acp` in release packaging so archives stay pure JS and cross-platform (users install the official Codex CLI separately).
- Removed `SECURITY.md` and its README links; updated documentation to remove unimplemented OCR claims and clarify `_folio/ocr` and AI backend driver status.
- Refactored `VideoPlayer` to move playback state and clock ticks out of React render cycles.

### Fixed

- **Handwriting performance & input**: Eliminated eraser and long-session rendering/GC lag; fixed text selection cursor flicker and swallowed stylus strokes over body text; restored touch drag scrolling in handwriting mode.
- **Markdown editor & widgets**: Preserved Markdown reading scroll position across tab switches and Edit/Preview mode toggles; stopped interactive `folio-widget` blocks in Preview from remounting on click and stabilized live-preview editing.
- **Agent & ACP v2 reliability**: Pre-set ACP v2 session titles before the first prompt to suppress hardcoded auto-title models; fixed multi-file ACP v2 Git patch diff parsing, CSP-safe KaTeX DOM formula rendering, video-reader focus handling, MCP tool permissions, and session resume edge cases.
- **Windows & server durability**: Fixed Windows `ffmpeg pipe:3` EBADF and test portability; switched Windows/WSL folder picking to `IFileDialog` with cached DLL and PowerShell 5.1 compatibility; added in-process queues and file locks for settings, history, plugin storage, and conversation indexes to prevent concurrent write loss and corrupt-file overwrites; drained background tasks cleanly on server shutdown.

## [0.1.0] - 2026-12-22

- Initial public release of Folio: local-first AI study workspace with folder workspaces, CodeMirror 6 Markdown editing/live preview and LaTeX math, PDF/EPUB reading with annotations and search, video playback with subtitles/excerpts/preprocessing pipeline, ACP v2 + MCP Agent-assisted study, Whisper-compatible ASR transcription, and Cordis plugin system.
