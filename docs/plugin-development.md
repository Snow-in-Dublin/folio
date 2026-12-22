# Plugin development guide

English | [中文](plugin-development.zh-CN.md)

Folio implements a local plugin system built on Cordis and `@folio/plugin-sdk`. Release builds do not bundle built-in plugins. Users install and approve local plugins from **Settings > Plugins**.

## Plugin layout

Each plugin lives in its own directory with a `folio-plugin.json` manifest at the root:

```text
my-plugin/
  folio-plugin.json
  server.mjs        # optional: Node server entry
  web.mjs           # optional: browser web entry
  style.css         # optional: plugin stylesheet
  presets/          # optional: declarative prompt presets
```

## Manifest

Example `folio-plugin.json` for a code plugin:

```json
{
  "schemaVersion": 1,
  "id": "my-plugin",
  "name": "My Plugin",
  "version": "0.1.0",
  "description": "Short summary of what the plugin does",
  "kind": "code",
  "engines": { "folio": ">=0.1.0" },
  "permissions": ["commands", "ui:panel", "ui:tab", "ui:widget", "editor:extend", "media:extend", "agent:mcpTool"],
  "entry": {
    "server": "./server.mjs",
    "web": "./web.mjs",
    "style": "./style.css"
  },
  "contributes": {
    "commands": [
      { "id": "hello", "title": "Say Hello" }
    ],
    "panels": [
      { "id": "main", "title": "My Panel", "icon": "puzzle" }
    ],
    "presets": [
      "./presets/chat/focus.md"
    ],
    "widgetTemplates": [
      { "id": "graph-2d", "title": "2D Function Graph", "hint": "Plot curves on Canvas with interactive parameter sliders" }
    ]
  }
}
```

- `schemaVersion`: Must be `1`.
- `kind`: Either `"declarative"` or `"code"`. Declarative plugins allow presets and static config only, and cannot declare `entry.server`, `entry.web`, or `permissions`. Code plugins must declare `entry.server` or `entry.web`, and require explicit user trust before activation.
- `contributes.presets`: Array of safe relative `.md` preset file paths inside the plugin directory.
- `contributes.widgetTemplates`: Optional array of `{ id, title, hint }` entries injected into the Agent prompt to guide `folio-widget` generation.

## Permissions

Declare only the permissions your plugin uses:

- `workspace:read`: Read ordinary files inside the active workspace. Access to `.folio/` is rejected.
- `workspace:write`: Write ordinary files inside the active workspace. Access to `.folio/` is rejected.
- `materials:read`: Read material metadata and transcripts.
- `notes:read`: Read workspace notes metadata and backlinks.
- `storage`: Read and write plugin-scoped local key/value storage.
- `network`: Declare external network access. This is a trust declaration for local code plugins, with no OS-level interception in-process.
- `commands`: Register and invoke commands integrated into the command palette.
- `ui:panel`: Register a sidebar panel via `ctx.registerPanel`.
- `ui:tab`: Register and open a custom tab in the main editor area via `ctx.registerTab` and `ctx.openTab`.
- `ui:statusbar`: Display an item in the bottom status bar via `ctx.registerStatusBar`.
- `ui:editorAction`: Add action buttons to the editor header bar.
- `ui:widget`: Register custom `folio-widget` templates via manifest or `ctx.registerWidgetTemplate`.
- `editor:extend`: Extend the Markdown editor with CodeMirror 6 extensions, slash commands, selection toolbar actions, and text insertion.
- `media:extend`: Extend the video player with side tabs, subtitle cue actions, and custom excerpt formatters.
- `reader:extend`: Extend PDF and EPUB readers with selection toolbar actions.
- `agent:mcpTool`: Register namespaced custom MCP tools exposed to the Agent via `ctx.registerMcpTool`, automatically prefixed with `plugin_<id>_` (non-`[a-z0-9_]` characters in `<id>` such as `-` are normalized to `_`).

## Web entry `web.mjs`

Export `activate(ctx)` and an optional `deactivate()`. Capabilities are exposed according to declared permissions:

```js
export function activate(ctx) {
  const disposeCmd = ctx.registerCommand('hello', () => {
    ctx.notify('Hello from My Plugin', 'info')
  })

  const disposePanel = ctx.registerPanel('main', container => {
    container.textContent = 'Plugin panel content'
    return () => {
      container.textContent = ''
    }
  })

  // ui:tab: register and open a custom tab in the editor area
  const disposeTab = ctx.registerTab?.('dashboard', {
    title: 'Review Board',
    mount: container => {
      container.textContent = 'Custom tab content'
    },
  })

  // editor:extend: reuse host-shared ctx.editor.cm singletons to avoid duplicate @codemirror/state instances
  const disposeSlash = ctx.editor?.registerSlashCommand({
    id: 'insert-card',
    label: 'Insert Custom Template',
    hint: 'tpl',
    insert: '> [!tip] Key point\n> ',
  })

  // media:extend: add a side tab to the video player or customize excerpt formatting
  const disposePlayerTab = ctx.player?.registerSideTab('vocab', {
    title: 'Glossary',
    mount: (container, playerCtx) => {
      container.textContent = `Current time: ${Math.floor(playerCtx.currentTime())}s`
    },
  })

  // reader:extend: add an action button to the PDF/EPUB selection toolbar
  const disposeReaderAct = ctx.reader?.registerSelectionAction({
    id: 'save-quote',
    label: 'Save Card',
    run: (quote, info) => ctx.notify(`Saved ${info.kind}: ${quote.slice(0, 20)}`),
  })

  ctx.onDispose(() => {
    disposeCmd()
    disposePanel()
    disposeTab?.()
    disposeSlash?.()
    disposePlayerTab?.()
    disposeReaderAct?.()
  })
}
```

## Server entry `server.mjs`

Server entries export `activate(ctx)` and receive `ServerPluginContext`. The context provides workspace-confined file I/O that rejects `.folio/`, read-only material and note APIs, plugin storage, `onWorkspaceChange`, and `registerCommand`. It also exposes two extension APIs:

- `ctx.registerMcpTool`: Requires the `agent:mcpTool` permission and takes `{ name, description, properties, riskLevel, handler }`. It dynamically registers `plugin_<pluginId>_<name>` on the local MCP server with session auth and tool approval policies, and unregisters the tool automatically when the plugin stops.
- `ctx.registerWidgetTemplate`: Requires the `ui:widget` permission and takes `{ id, title, hint }`. It dynamically appends a `folio-widget` template hint to the Agent system prompt.

## Declarative presets

When an enabled plugin declares `contributes.presets`, Folio loads each `.md` preset file and merges it into workspace preset listings. Workspace files in `.folio/presets/` take precedence over plugin presets with the same `kind/id`.
