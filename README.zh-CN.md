# Folio

[English](README.md) | 中文

Folio 是一款 AI Native 的学习工作台，提供了基本的视频播放、PDF/EPUB 电子书阅读、Markdown 编辑阅读能力，同时基于 ACP v2 协议让 Folio 可以与 Agent 进行交互，提供 AI 辅助学习能力。

## 主要功能

- **工作区**：使用工作区来管理文件，可以有效组织和聚合相关文件。
- **Markdown 编辑阅读**：基于 CodeMirror 6 实现了 Markdown 的基本阅读和编辑功能，支持 `/` 斜杠命令和 LaTeX 渲染。
- **PDF 与 EPUB 阅读**：支持 PDF、EPUB 等电子书格式的阅读，并支持批注、搜索等功能。
- **视频播放**：支持倍速、A-B 循环、字幕等基本功能，提供预处理流水线辅助 Agent 理解视频，并与 Markdown 编辑器联动，可将视频时间点与字幕内容摘录至 `.md` 文件中。
- **Agent 辅助学习**：基于 ACP v2 与 MCP 两个协议提供与 Agent 交互的能力（目前尝试适配了 `codex` 和 `antigravity` 作为 AI 服务后端，并且仅测试了 `codex` 的可用性），可基于预处理结果提供视频实时答疑、按需生成 Markdown 笔记、整理已有笔记，并参考 Intelligent UI 提供了交互式的学习体验。
- **ASR 字幕转录**：基于 Whisper 兼容格式提供 ASR 转录字幕能力。
- **插件系统**：基于 Cordis 实现插件系统，可以自行对 Folio 进行功能扩展。

## 环境要求

- Node.js 22.19 或更高版本
- pnpm 12
- `ffmpeg` 与 `ffprobe`（用于视频元数据解析与截帧）
- 可选：`pdftotext`（Poppler 工具集），用于在 Agent 通过 MCP 读取 PDF 正文（`folio_book_read`）时提取文本
- 支持 ACP v2 协议的 Agent 客户端（目前尝试适配了 `codex` 和 `antigravity` 作为 AI 服务后端，并且仅测试了 `codex` 的可用性；使用 AI 功能前需自行安装官方 Codex CLI：`npm install -g @openai/codex`，并在终端执行 `codex login` 登录）

## 快速开始

```bash
# 安装依赖
pnpm install

# 启动前端监听构建与本地服务（使用设置中的驱动，默认 codex）
pnpm dev

# 直接打开指定本地文件夹或指定端口
pnpm dev -- --workspace /path/to/your/notes --port 9000
```

启动后终端会打印出本机地址（默认 `http://127.0.0.1:18787/`），直接在浏览器中打开即可使用。

## AI 后端驱动状态

- `codex`（默认）：官方 Codex ACP v2 后端（`pnpm dev` 使用 `--backend codex`，`folio-server` 与发行包启动器使用 `--driver codex`）。
- `agy`（`@folio/agy-bridge`）：Antigravity CLI 的实验性 stdio 桥接器（`pnpm dev` 使用 `--backend agy`，`folio-server` 与发行包启动器使用 `--driver agy`），尚未进行测试。请注意 Folio 不确保该桥接器的可用性，也不确保其不会违反 Antigravity 与 Google 的相关 ToS，请谨慎使用。

## 开发与测试命令

```bash
pnpm lint         # 全仓 ESLint 检查
pnpm typecheck    # 全仓 TypeScript 类型检查
pnpm test         # 运行全部单元测试与发行脚本测试
pnpm build        # 构建全部包
pnpm e2e          # 运行 Playwright 端到端测试
pnpm release      # 打包跨平台分发产物到 release/
```

## 文档

- [使用指南](docs/user-guide.zh-CN.md)
- [架构说明](docs/architecture.zh-CN.md)
- [插件开发](docs/plugin-development.zh-CN.md)
- [路线图](ROADMAP.zh-CN.md)
- [贡献指南（English）](CONTRIBUTING.md)
- [安全策略（English）](SECURITY.md)
- [第三方开源声明（English）](THIRD_PARTY_NOTICES.md)

## 开源协议

[MIT](LICENSE)

## 致谢

本项目使用了 React、Vite、TypeScript、Zustand、CodeMirror 6、KaTeX、Radix UI、Lucide、react-markdown、PDF.js、JSZip、DOMPurify、Cordis、Zod、ws、Agent Client Protocol（ACP）、Model Context Protocol（MCP），以及 MiSans、Inter、Newsreader、JetBrains Mono 字体等开源项目（完整列表与协议见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。

感谢上述项目的开发者对开源社区的贡献。

感谢你了解我们的项目。
