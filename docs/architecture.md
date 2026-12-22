# Folio architecture

English | [中文](architecture.zh-CN.md)

This document describes the package dependency graph, server and frontend module boundaries, and security model of Folio.

## Package dependency graph

```text
@folio/protocol    Zod schemas, ACP v2 and _folio/* contracts, reader context
   ^
   +-- @folio/shared      Pure domain helpers: anchors, presets, subtitles, settings, paths
          ^
          +-- @folio/pipeline   Non-AI media preprocessing stages

@folio/plugin-sdk  Plugin manifest schema, permissions, server and web context contracts
   ^
   +-- @folio/server      HTTP/WS gateway, Cordis host runtime, domain services, MCP server
   +-- @folio/web         React + Vite + CodeMirror 6 frontend

@folio/agy-bridge  Experimental stdio bridge from ACP v2 to agy ACP v1
```

Dependency rules:

- `@folio/protocol` and `@folio/plugin-sdk` depend only on `zod`.
- `@folio/shared` contains pure domain logic with no Node server or browser runtime dependencies.
- `@folio/pipeline` invokes local `ffmpeg` and `ffprobe`, and receives AI hooks via dependency injection.

## Server architecture `packages/server`

`packages/server/src/` is organized by domain with three top-level entrypoints: `index.ts`, `bin.ts`, and `gateway.ts`.

- `app/`: CLI parsing in `config.ts`, composition root in `server.ts`, local session authentication in `auth.ts`, and typed error definitions in `errors.ts`.
- `transport/`: HTTP router in `http.ts`, WebSocket RPC server in `ws-gateway.ts`, domain WS route modules in `routes/`, error mapping in `gateway-errors.ts`, static asset serving in `static.ts`, offline interactive widget sandbox in `widget-sandbox.ts`, and route registration helpers in `service-routes.ts`. `widget-sandbox.ts` serves `/sandbox/widget` and `/sandbox/katex/*`.
- `host/`: Two-tier `@cordisjs/core` lifecycle `rootCtx -> workspaceScope` and workspace coordinator in `workspace-coordinator.ts`. Switching workspaces drains active operations via `CommitBarrier` before disposing the old workspace scope.
- `workspace/`: Canonical path sandbox in `workspace.ts`, centralized `.folio/` internal-path guard in `guard.ts`, cross-process file lock in `file-lock.ts`, soft-delete trash in `trash.ts`, PDF and EPUB annotations in `annotations.ts`, collections in `collections.ts`, folder picker, and recent-workspace history.
- `media/`: Material registry in `materials.ts`, subtitle charset detection in `subtitle-encoding.ts`, range media streaming in `media.ts`, preprocessing orchestration in `preprocess.ts`, and subtitle correction.
- `agent/`: Driver registry in `agent-driver.ts`, child process launcher in `backend-process.ts`, optional `bwrap` sandbox wrapper in `isolation.ts`, and ACP v2 client and session adapters in `acp-v2-client.ts`, `acp-v2-adapter.ts`, and `session-port.ts`.
- `mcp/`: Local HTTP MCP server in `mcp.ts`, per-session scoped token bridge in `mcp-bridge-service.ts`, active reader state store in `reader-state.ts`, and note edit proposal reviews in `review-service.ts`. `mcp.ts` mounts namespaced dynamic tools registered by trusted plugins with the `agent:mcpTool` permission.
- `notes/`, `learning/`, `uploads/`, `conversations/`, `search/`, `plugins/`, `settings/`: Self-contained domain services.

## Frontend architecture `packages/web`

`packages/web/src/` groups UI and state by feature:

- `app/` and `state/`: Application context, Zustand stores `appStore.ts`, `editorGroups.ts`, `layout.ts`, `media.ts`, and `preprocess.ts`, plus workspace document I/O in `documents.ts`.
- `agent/`: Chat reducer in `reducer.ts`, session store in `store.ts`, `useChat.ts`, composer with `@` mentions, tool, permission, and diff cards, and Markdown rendering.
- `editor/`: CodeMirror 6 Markdown editor, live preview extension, offline KaTeX rendering in `math.ts`, quick LaTeX editor in `LatexQuickEditor.tsx`, 4-level Tab completion in `completion.ts`, `completionContext.ts`, and `CompletionStatusPill.tsx`, and HTML export in `markdownExport.ts`.
- `widget/`: Sandboxed `folio-widget` interactive views in `FolioWidgetFrame.tsx` and `widgetBlock.ts`, rendered inside `<iframe sandbox="allow-scripts">` without `allow-same-origin` and isolated with `connect-src 'none'`.
- `player/`: Video player, transcript sync, cue rows in `CueRow.tsx`, inline note capture in `NewNoteInlinePanel.tsx`, and playback and bookmark helpers in `videoHelpers.ts`.
- `reader/`: Reader registry in `registry.ts`, PDF reader in `PdfReader.tsx`, `PdfPageView.tsx`, and `pdfHelpers.ts`, and EPUB reader in `EpubReader.tsx`, `epubParser.ts`, and `epubSanitizer.ts`.
- `settings/`: Modal host in `SettingsModal.tsx`, view in `SettingsView.tsx`, navigation in `SettingsNav.tsx`, and per-section cards `BackendCard`, `RolesCard`, `WorkspaceCard`, `ApprovalCard`, `ShortcutsCard`, and `AboutCard`.
- `plugins/`: Web plugin host in `host.ts`, UI slot renderers for sidebar panels, main tabs, and player side tabs in `PluginSlots.tsx`, and plugin management UI in `PluginsCard.tsx`.
- `ui/` and `styles/`: Design tokens in `tokens.css` and shared UI primitives audited by `test/design-system-audit.test.ts`.

## Security model

- **Local binding**: The server binds to `127.0.0.1` and requires an `HttpOnly` session cookie `folio_session` with idle and absolute expiry.
- **Workspace confinement**: All file operations resolve real paths and reject escapes outside the active workspace or unauthorized writes to `.folio/`.
- **AI tool approval**: Tool calls pass through workspace and user tool policies `allow`, `ask`, and `deny` before mutating workspace files.
- **Plugin trust**: Local code plugins require explicit installation and permission approval, with code entries confined to the plugin directory. Custom MCP tools require the `agent:mcpTool` permission.
- **Widget sandbox**: Interactive `folio-widget` blocks run inside `/sandbox/widget` with `sandbox="allow-scripts"`, no `allow-same-origin`, and `connect-src 'none'`, preventing access to parent DOM, session cookies, or external networks.
