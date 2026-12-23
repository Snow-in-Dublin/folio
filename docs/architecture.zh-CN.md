# Folio 架构说明

[English](architecture.md) | 中文

本文说明 Folio 的包依赖结构、服务端与前端模块边界，以及核心安全模型。

## 包依赖关系

```text
@folio/protocol    Zod Schema、ACP v2 与 _folio/* 契约、阅读器上下文
   ^
   +-- @folio/shared      纯领域工具：锚点、预设、字幕、设置、路径
          ^
          +-- @folio/pipeline   非 AI 媒体预处理阶段

@folio/plugin-sdk  插件清单 Schema、权限枚举、服务端与前端上下文契约
   ^
   +-- @folio/server      HTTP/WS 网关、Cordis 宿主运行时、领域服务、MCP 服务
   +-- @folio/web         React + Vite + CodeMirror 6 前端

@folio/agy-bridge  实验性 ACP v2 到 agy ACP v1 的 stdio 桥接器
```

依赖约束：

- `@folio/protocol` 与 `@folio/plugin-sdk` 仅依赖 `zod`。
- `@folio/shared` 只包含纯领域逻辑，不依赖 Node 服务端或浏览器运行时。
- `@folio/pipeline` 调用本地 `ffmpeg` 与 `ffprobe`，并通过依赖注入接收 AI 钩子。

## 服务端架构 `packages/server`

`packages/server/src/` 按领域组织，对外提供 `index.ts`、`bin.ts` 与 `gateway.ts` 三个入口：

- `app/`：包含 CLI 参数解析 `config.ts`、组合根 `server.ts`、启动目录选择 `startup-workspace.ts`、随单个工作区存亡的服务 `workspace-services.ts`、本机会话鉴权 `auth.ts` 与类型化错误定义 `errors.ts`。
- `fs/`：公用文件辅助函数。包含原子写入 `atomic-write.ts`、真实路径与符号链接检查 `containment.ts`、进程内队列加文件锁的读改写 `exclusive-update.ts`、按键排队 `keyed-queue.ts`，以及损坏文件改名保留、不直接覆盖的 `corrupt-file.ts`。新增存储应复用这些辅助函数。
- `transport/`：包含 HTTP 路由 `http.ts`、带鉴权的 WebSocket 升级 `upgrade.ts`、WebSocket RPC 网关 `ws-gateway.ts`、分域 WS 路由模块 `routes/`、错误映射 `gateway-errors.ts`、静态资源服务 `static.ts`、离线交互沙盒 `widget-sandbox.ts` 与路由注册辅助 `service-routes.ts`。其中 `widget-sandbox.ts` 提供 `/sandbox/widget` 与 `/sandbox/katex/*`。
- `host/`：基于 `@cordisjs/core` 实现两级生命周期 `rootCtx -> workspaceScope` 与工作区协调器 `workspace-coordinator.ts`。切换工作区前通过 `CommitBarrier` 排空进行中的操作，再销毁旧作用域。
- `workspace/`：包含规范路径沙盒 `workspace.ts`、集中式 `.folio/` 内部路径保护 `guard.ts`、跨进程文件锁 `file-lock.ts`、回收站 `trash.ts`、PDF 与 EPUB 批注 `annotations.ts`、合集 `collections.ts`、目录选择器与最近工作区历史。
- `media/`：包含素材注册表 `materials.ts`、字幕编码探测 `subtitle-encoding.ts`、Range 流式播放 `media.ts`、预处理编排 `preprocess.ts` 与字幕纠错。
- `agent/`：包含驱动注册表 `agent-driver.ts`、每次启动时的命令选择与隔离 `driver-launch.ts`、模型角色同步 `role-sync.ts`、子进程启动器 `backend-process.ts`、可选 `bwrap` 隔离包装 `isolation.ts`，以及 ACP v2 客户端与会话适配器 `acp-v2-client.ts`、`acp-v2-adapter.ts`、`session-port.ts`。
- `mcp/`：包含本地 HTTP MCP 服务 `mcp.ts`、按会话隔离的令牌桥 `mcp-bridge-service.ts`、当前阅读状态存储 `reader-state.ts` 与笔记修改提议审阅服务 `review-service.ts`。其中 `mcp.ts` 支持挂载受信任插件通过 `agent:mcpTool` 动态注册的命名空间工具。
- `notes/`、`learning/`、`uploads/`、`conversations/`、`search/`、`plugins/`、`settings/`：各自独立的领域服务。

## 前端架构 `packages/web`

`packages/web/src/` 按功能域组织 UI 与状态：

- `app/` 与 `state/`：应用上下文、Zustand 状态库 `appStore.ts`、`editorGroups.ts`、`layout.ts`、`media.ts`、`preprocess.ts` 与工作区文档 I/O `documents.ts`。
- `agent/`：对话 Reducer `reducer.ts`、会话状态 `store.ts`、`useChat.ts`、统一 ACP v1、ACP v2 与 agy-bridge 三种 Diff 格式的 `fileDiffs.ts`、支持 `@` 引用的输入框、工具与权限和 Diff 卡片，以及 Markdown 渲染。
- `editor/`：CodeMirror 6 Markdown 编辑器、Live Preview 扩展、离线 KaTeX 渲染 `math.ts` 与 `MathView.tsx`（页面 CSP 禁止 `style` 属性，公式必须以 DOM 节点生成，不能拼 HTML 字符串）、LaTeX 快速编辑浮层 `LatexQuickEditor.tsx`、4 级范围 Tab 补全 `completion.ts`、`completionContext.ts`、`CompletionStatusPill.tsx` 与 HTML 导出 `markdownExport.ts`。
- `widget/`：沙盒化的 `folio-widget` 交互视图 `FolioWidgetFrame.tsx` 与 `widgetBlock.ts`，运行在不含 `allow-same-origin` 的 `<iframe sandbox="allow-scripts">` 中，并通过严格 CSP 的 `connect-src 'none'` 隔离网络。
- `player/`：`VideoPlayer.tsx` 只负责组合各部分，渲染时必须带 `key={material.id}`。`playback.ts` 在 React 之外管理播放位置与 `<video>` 元素，播放推进时只有显示时间的组件会重新渲染。`ReadingPane.tsx` 承载字幕、书签、反向链接与插件标签页，其中虚拟滚动在 `useVirtualRows.ts`，字幕加载在 `loadTranscript.ts`，字幕编辑在 `useTranscriptEditing.ts`。`useNoteCapture.ts` 把时间点与画面写成笔记文本，`shortcuts.ts` 定义按键与动作的对应关系。
- `reader/`：阅读器注册表 `registry.ts`、PDF 阅读器 `PdfReader.tsx`、`PdfPageView.tsx`、`pdfHelpers.ts` 与 EPUB 阅读器 `EpubReader.tsx`、`epubParser.ts`、`epubSanitizer.ts`。
- `settings/`：设置弹窗宿主 `SettingsModal.tsx`、设置视图 `SettingsView.tsx`、导航 `SettingsNav.tsx` 与各分项卡片 `BackendCard`、`RolesCard`、`WorkspaceCard`、`ApprovalCard`、`ShortcutsCard`、`AboutCard`。
- `plugins/`：前端插件宿主 `host.ts`、包含侧栏、主标签页与播放器侧栏的 UI 槽位渲染器 `PluginSlots.tsx`，以及插件管理界面 `PluginsCard.tsx`。
- `ui/` 与 `styles/`：设计令牌 `tokens.css` 与共享 UI 基础组件，由 `test/design-system-audit.test.ts` 执行零绕过审计。

## 安全模型

- **仅绑定本机**：服务端默认绑定 `127.0.0.1`，要求带有空闲与绝对过期时间的 `HttpOnly` 会话 Cookie `folio_session`。
- **工作区路径隔离**：所有文件操作均解析真实路径，拒绝越出当前工作区或未授权写入 `.folio/`。
- **AI 工具审批**：工具调用需经过工作区与用户工具策略 `allow`、`ask`、`deny` 检查后才能修改工作区文件。
- **插件信任**：本地代码插件需用户显式安装与授权，入口文件限制在插件目录内。自定义 MCP 工具需声明 `agent:mcpTool` 权限。
- **交互视图沙盒**：`folio-widget` 代码块运行于 `/sandbox/widget`，采用 `sandbox="allow-scripts"` 且不启用 `allow-same-origin`，并配合 `connect-src 'none'`，阻止访问主页面 DOM、会话 Cookie 或外部网络。
