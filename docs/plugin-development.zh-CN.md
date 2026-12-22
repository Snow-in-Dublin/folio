# 插件开发指南

[English](plugin-development.md) | 中文

Folio 基于 Cordis 与 `@folio/plugin-sdk` 实现了本地插件系统。发行包默认不自带内置插件，用户可在 **设置 > 插件** 中自行安装并授权启用本地插件。

## 目录结构

每个插件位于独立目录中，根目录包含 `folio-plugin.json` 清单：

```text
my-plugin/
  folio-plugin.json
  server.mjs        # 可选：Node 服务端入口
  web.mjs           # 可选：前端浏览器入口
  style.css         # 可选：插件样式表
  presets/          # 可选：声明式提示词预设
```

## 清单格式

代码插件清单 `folio-plugin.json` 示例：

```json
{
  "schemaVersion": 1,
  "id": "my-plugin",
  "name": "My Plugin",
  "version": "0.1.0",
  "description": "插件功能简述",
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
      { "id": "graph-2d", "title": "2D 函数图", "hint": "使用 Canvas 绘制函数曲线并支持滑块调参" }
    ]
  }
}
```

- `schemaVersion`：固定为 `1`。
- `kind`：取值为 `"declarative"` 或 `"code"`。声明式插件仅允许预设与静态配置，不能声明 `entry.server`、`entry.web` 或 `permissions`。代码插件必须声明 `entry.server` 或 `entry.web`，启用前需用户显式确认信任。
- `contributes.presets`：指向插件目录内安全相对路径的 `.md` 预设文件。
- `contributes.widgetTemplates`：可选字段，声明 `{ id, title, hint }` 数组，自动注入 Agent 提示词以指导 `folio-widget` 交互视图生成。

## 权限列表

插件应仅声明实际需要的权限：

- `workspace:read`：读取当前工作区普通文件，禁止访问 `.folio/`。
- `workspace:write`：写入当前工作区普通文件，禁止访问 `.folio/`。
- `materials:read`：读取视频与素材索引及逐字稿。
- `notes:read`：读取笔记元数据与反向引用。
- `storage`：读写插件专属本地键值存储。
- `network`：声明访问外部网络。此项为本地受信任插件的声明项，同进程运行下无 OS 级拦截。
- `commands`：注册与执行命令，并接入命令面板。
- `ui:panel`：通过 `ctx.registerPanel` 在左侧边栏注册自定义视图。
- `ui:tab`：通过 `ctx.registerTab` 与 `ctx.openTab` 在主编辑区打开自定义标签页。
- `ui:statusbar`：通过 `ctx.registerStatusBar` 在底部状态栏显示条目。
- `ui:editorAction`：在编辑器顶栏添加快捷操作按钮。
- `ui:widget`：通过清单或 `ctx.registerWidgetTemplate` 向 Agent 注册自定义 `folio-widget` 交互模板。
- `editor:extend`：扩展 Markdown 编辑器，支持 CodeMirror 6 扩展、斜杠命令、选区浮条操作与文本插入。
- `media:extend`：扩展视频播放器，支持侧栏 Tab、字幕行操作与自定义摘录格式器。
- `reader:extend`：扩展 PDF 与 EPUB 阅读器的选区工具栏操作。
- `agent:mcpTool`：通过 `ctx.registerMcpTool` 向 Agent 注册命名空间隔离的自定义 MCP 工具，工具名自动加上 `plugin_<id>_` 前缀（`<id>` 中非 `[a-z0-9_]` 的字符如 `-` 会规范化为 `_`）。

## 前端入口 `web.mjs`

前端入口导出 `activate(ctx)` 与可选的 `deactivate()`，按所声明权限获得对应能力：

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

  // ui:tab：注册并在主编辑区打开自定义标签页
  const disposeTab = ctx.registerTab?.('dashboard', {
    title: '复习看板',
    mount: container => {
      container.textContent = 'Custom tab content'
    },
  })

  // editor:extend：复用宿主共享的 ctx.editor.cm 单例，避免重复打包 @codemirror/state 引发冲突
  const disposeSlash = ctx.editor?.registerSlashCommand({
    id: 'insert-card',
    label: '插入自定义模板',
    hint: 'tpl',
    insert: '> [!tip] 重点\n> ',
  })

  // media:extend：在视频播放器侧栏增加自定义面板或覆盖摘录格式
  const disposePlayerTab = ctx.player?.registerSideTab('vocab', {
    title: '术语表',
    mount: (container, playerCtx) => {
      container.textContent = `当前时间：${Math.floor(playerCtx.currentTime())}s`
    },
  })

  // reader:extend：在 PDF/EPUB 选中文本浮条增加操作按钮
  const disposeReaderAct = ctx.reader?.registerSelectionAction({
    id: 'save-quote',
    label: '存为卡片',
    run: (quote, info) => ctx.notify(`已摘录 ${info.kind}: ${quote.slice(0, 20)}`),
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

## 服务端入口 `server.mjs`

服务端入口导出 `activate(ctx)`，接收 `ServerPluginContext`。上下文包含受工作区隔离的文件读写、素材与笔记只读接口、插件存储、`onWorkspaceChange` 与 `registerCommand`，所有文件操作均拒绝访问 `.folio/` 目录。此外提供以下扩展接口：

- `ctx.registerMcpTool`：需声明 `agent:mcpTool` 权限，传入 `{ name, description, properties, riskLevel, handler }`。接口会向本地 MCP 服务动态注册 `plugin_<pluginId>_<name>` 工具，自动接入工具权限审批与会话校验，并在插件停用或卸载时自动摘除。
- `ctx.registerWidgetTemplate`：需声明 `ui:widget` 权限，传入 `{ id, title, hint }`，动态注册 `folio-widget` 模板提示并拼入 Agent 系统提示词。

## 声明式预设

启用包含 `contributes.presets` 的插件后，Folio 会读取其 `.md` 预设并合并到工作区预设列表中。当存在相同 `kind/id` 时，工作区 `.folio/presets/` 下的文件优先级高于插件预设。
