# Folio user guide

English | [中文](user-guide.zh-CN.md)

This guide explains how to start Folio, manage workspaces, use Markdown notes with LaTeX and Tab completion, study with videos and books, and configure the Agent and settings.

## Start Folio

1. Confirm that Node.js 22.19 or newer, pnpm 12, `ffmpeg`, and `ffprobe` are installed. (To use AI features with the default `codex` driver, install the official Codex CLI via `npm install -g @openai/codex` and run `codex login` in your terminal first.)
2. Run `pnpm install` and `pnpm dev` from the repository root.
3. Open the local URL printed in your terminal. The default address is `http://127.0.0.1:18787/`.

Common startup options:

```bash
# Select an AI backend driver. Default is codex. agy is untested, so verify availability and ToS yourself.
pnpm dev -- --backend codex
pnpm dev -- --backend agy

# Open a specific folder or use a custom port
pnpm dev -- --workspace /path/to/your/notes --port 9000
```

## Workspaces, Markdown notes, and LaTeX

- A workspace maps directly to a local directory. Folio stores internal data including indexes, transcripts, trash entries, annotations, and collections under `.folio/` inside that directory.
- Use the left file tree to create, rename, move, or delete Markdown files and directories. Deleted files move to `.folio/trash/` and can be restored or permanently removed from the trash dialog.
- The editor is built on CodeMirror 6 and supports multi-tab editing, split panes, Live Preview, and read-only preview switching. Type `/` to open the block menu. Autosave runs after a 1-second pause by default and can be adjusted in **Settings > Workspace**. Press `Ctrl+S` or `Cmd+S` to save immediately. When a file changes on disk while you have unsaved edits, Folio prompts you to compare, reload, or overwrite.
- **Offline LaTeX rendering and quick editing**: Inline `$...$` and block `$$...$$` formulas render offline with KaTeX. Click a rendered formula, press `Ctrl+Shift+M` or `Cmd+Shift+M`, or choose math block or inline math from the `/` menu to open the anchored quick-edit popover. The popover provides live preview, common template and symbol chips, inline and block switching, and source mode switching. Type `\` inside math source to open LaTeX command completion, or hold `Alt` and click a formula to edit source directly.
- **Interactive views**: Write a ` ```folio-widget ` fenced block in a Markdown document using self-contained HTML, CSS, SVG, Canvas, and Vanilla JS. Offline KaTeX and Folio theme variables are preloaded in the sandbox. Moving the cursor out of the block runs it in an isolated sandbox iframe, and clicking the source button or moving the cursor back into the block reveals the raw code.

## Editor Tab completion

- Editor AI inline completion is **off by default** and spends no model quota until enabled.
- When a Markdown editor is open, the editor header shows a completion status pill labeled `Complete Off`, `Complete Manual`, `Complete Auto`, or `Complete N/A`.
- Click the pill to:
  - Turn completion on or off, or pause it for the current note only.
  - Switch between manual triggering via `Alt+\` and automatic triggering on pause.
  - Select one of 4 context scopes: current document only, active study context, linked materials and notes, or workspace search. Active study context attaches a ±90-second transcript window around the current video position or the active book page.
  - Inspect active reference source tags and exclude individual sources temporarily.
- When ghost text appears, press `Tab` to accept the full suggestion, press `Ctrl+Right` or `Cmd+Right` to accept word by word, or press `Esc` to dismiss.

## Video, PDF, and EPUB study

1. Open the **Library** panel or drag and drop video, subtitle, PDF, or EPUB files into the window.
2. Opening a video starts local preprocessing covering metadata probing, subtitle extraction, keyframe thumbnails, and chunking.
3. Click any transcript cue to jump to that timestamp. The player supports playback speed, A-B loop, inline transcript editing, frame capture, and excerpting into notes.
4. Click an anchor link such as `[12:30](folio://m/<id>?t=750)` in a Markdown note to jump back to that video timestamp or book page.
5. In PDF and EPUB readers, use the outline, search, and selection toolbar to highlight passages, save annotations, send excerpts to your note, or ask the Agent. For scanned PDFs, Folio can forward OCR requests when the active ACP backend supports `_folio/ocr`.

## Agent assistant and settings

- Open the right-hand **Agent** panel to ask questions about your current note, video, or book. Folio attaches your current reading position automatically.
- Use `@` in the composer to mention workspace files or materials, and switch prompt presets or models from the composer bar.
- For interactive demos, formula visualizers, or visual comparisons, the Agent can output ` ```folio-widget ` blocks in chat or insert them into Markdown documents on request.
- Before modifying a note file, the Agent pauses and displays a Diff for your confirmation.
- Open **Settings** to configure:
  - **AI backend**: Switch between `codex` and experimental `agy`, restart the backend, and inspect logs. Only `codex` is currently tested.
  - **Roles**: Assign separate models for chat, vision understanding, summaries, and inline completion.
  - **Workspace**: Configure UI language, startup mode, video conversation auto-switch, autosave cadence, and editor AI completion preferences including enable toggle, trigger mode, default scope, length, debounce delay, and triggering inside math and code blocks. You can also configure a Whisper-compatible ASR endpoint using `http` or `https`, with a 25 MiB audio upload cap and write-only API key storage.
  - **Approval, Presets, Plugins, Shortcuts, and About**: Manage AI tool policies, workspace prompt overrides, local plugin installation and trust, and keyboard shortcuts.
