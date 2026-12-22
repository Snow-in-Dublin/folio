import { mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

export type SampleWorkspaceLocale = 'zh-CN' | 'en-US'

const SAMPLE_FILES_ZH: Readonly<Record<string, string>> = {
  '欢迎使用 Folio.md': `# 欢迎使用 Folio

Folio 是一款本地优先的 AI 原生学习工作台。所有笔记、课程视频与电子书都保存在你自己的文件夹中。

## 试试看

- 在左侧资源管理器新建、重命名或整理 Markdown 笔记
- 在编辑器中输入 \`/\` 打开斜杠块菜单，或使用 \`$Av = \\lambda v$\` 书写离线 LaTeX 公式
- 点击时间锚点与页码锚点芯片：[12:30](folio://m/demo?t=750)、[第 42 页](folio://m/demo-book?page=42)
- 拖拽本地视频（MP4/MKV）、PDF 或 EPUB 文件到窗口即可导入素材库
- 连接本机 Codex CLI（或 Antigravity）后，可在右侧 Agent 面板发起带 Diff 审批的笔记协作

> 提示：即使离线或暂未登录 AI 后端，本地笔记编辑、视频学习与电子书阅读功能仍可正常使用。
`,
  '笔记/第4讲 特征值与特征向量.md': `# 第4讲 特征值与特征向量

## 1. 为什么要研究特征向量

矩阵作用在向量上，有没有哪些方向是不会改变的？[10:05](folio://m/demo?t=605)

> **定义** 若 $Av = \\lambda v$ 且 $v \\neq 0$，则称 $\\lambda$ 为 $A$ 的特征值，$v$ 为属于 $\\lambda$ 的特征向量。[12:30](folio://m/demo?t=750)

## 2. 几何直观

- 一般的向量经过变换后方向会改变。[12:04](folio://m/demo?t=724)
- ==特征向量只被拉伸或压缩，方向保持在原直线上==。[12:48](folio://m/demo?t=768)

## 3. 待复习清单

- [ ] 推导特征多项式 $\\det(A - \\lambda I) = 0$
- [ ] 整理对称矩阵特征向量正交的证明
`,
}

const SAMPLE_FILES_EN: Readonly<Record<string, string>> = {
  'Welcome to Folio.md': `# Welcome to Folio

Folio is a local-first, AI-native study workspace. Every Markdown note, course video, and book stays in your own local folder.

## Try these first

- Create, rename, or organize Markdown notes in the Explorer sidebar
- Type \`/\` in the editor for the slash block menu, or write offline LaTeX math like \`$Av = \\lambda v$\`
- Click timeline and page anchor chips: [12:30](folio://m/demo?t=750), [Page 42](folio://m/demo-book?page=42)
- Drag local video (MP4/MKV), PDF, or EPUB files into the window to import them into the Library
- Sign in to Codex CLI (or Antigravity) to enable AI chat and diff-approved note edits in the Agent panel

> Note: Local Markdown editing, video playback, and PDF/EPUB reading work offline even when no AI backend is connected.
`,
  'Notes/Lecture-4-Eigenvalues.md': `# Lecture 4: Eigenvalues and Eigenvectors

## 1. Why study eigenvectors?

When a matrix transforms vectors, which directions stay unchanged? [10:05](folio://m/demo?t=605)

> **Definition** If $Av = \\lambda v$ with $v \\neq 0$, then $\\lambda$ is an eigenvalue of $A$ and $v$ is its eigenvector. [12:30](folio://m/demo?t=750)

## 2. Geometric intuition

- Most vectors rotate off their original line under $A$. [12:04](folio://m/demo?t=724)
- ==Eigenvectors are only scaled along their own line==. [12:48](folio://m/demo?t=768)

## 3. Review checklist

- [ ] Derive the characteristic polynomial $\\det(A - \\lambda I) = 0$
- [ ] Review orthogonality of eigenvectors for symmetric matrices
`,
}

/**
 * Ensures a local sample workspace exists under `baseDir/sample-workspace`.
 * Seeds sample Markdown notes only when the directory is empty so user edits are preserved.
 */
export async function ensureSampleWorkspace(
  baseDir: string,
  locale: SampleWorkspaceLocale = 'zh-CN',
): Promise<string> {
  const dir = path.join(path.resolve(baseDir), 'sample-workspace')
  await mkdir(dir, { recursive: true })
  const existing = await readdir(dir)
  if (existing.length === 0) {
    const files = locale === 'en-US' ? SAMPLE_FILES_EN : SAMPLE_FILES_ZH
    for (const [relPath, content] of Object.entries(files)) {
      const target = path.join(dir, relPath)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, content, 'utf8')
    }
  }
  return dir
}
