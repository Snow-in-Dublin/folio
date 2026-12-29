import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { WorkspaceHistoryEntry } from '@folio/protocol'
import { AgentPanel } from './agent/AgentPanel.tsx'
import { AppProvider, useApp } from './app/AppContext.tsx'
import { CommandPalette } from './commands/CommandPalette.tsx'
import type { QuickFileItem, QuickHeadingItem } from './commands/CommandPalette.tsx'
import type { CommandItem } from './commands/registry.ts'
import { extractHeadings } from './editor/MarkdownEditor.tsx'
import { MermaidLightbox } from './editor/MermaidLightbox.tsx'
import { t, useLocale } from './i18n/index.ts'
import { IS_MAC, isTextInput } from './lib/keys.ts'
import { describeError } from './lib/errors.ts'
import { basename, fileKind } from './lib/files.ts'
import { registerDefaultBookReaders } from './reader/registerDefaults.ts'
import { allTabs } from './state/editorGroups.ts'
import { splitGeometry } from './state/layout.ts'
import { SettingsModal } from './settings/SettingsModal.tsx'
import { BackgroundTasksPopover } from './library/BackgroundTasksPopover.tsx'
import { EditorArea } from './shell/EditorArea.tsx'
import { SidePanel } from './shell/SidePanel.tsx'
import { StatusBar } from './shell/StatusBar.tsx'
import { TitleBar } from './shell/TitleBar.tsx'
import { StartPage } from './start/StartPage.tsx'
import { ConfirmProvider } from './ui/Confirm.tsx'
import { ToastProvider } from './ui/Toast.tsx'
import { DropImportHost } from './uploads/DropImportHost.tsx'
import { DraftRecovery } from './workspace/DraftRecovery.tsx'
import { FolderDialog } from './workspace/FolderDialog.tsx'
import styles from './App.module.css'

/** Below this the side panel (min 180px) plus the agent panel leave the settings page unusable. */
const NARROW_SHELL = 900

function useNarrowShell(): boolean {
  const [narrow, setNarrow] = useState(() => window.innerWidth < NARROW_SHELL)
  useEffect(() => {
    const measure = (): void => setNarrow(window.innerWidth < NARROW_SHELL)
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
  return narrow
}

registerDefaultBookReaders()

function Shell() {
  const locale = useLocale()
  const {
    layout,
    dispatchLayout,
    workspaceStamp,
    editor,
    dispatchEditor,
    activeTab,
    shellView,
    setShellView,
    unbound,
    client,
    toast,
    openWorkspaceFromStart,
    requestNewNote,
    openFile,
    openSettings,
    closeSettings,
    settingsOpen,
    saveTab,
    recentFiles,
    app,
    runtime,
    docs,
    pluginHost,
    pluginSnapshot,
    canGoBack,
    canGoForward,
    goBack,
    goForward,
  } = useApp()
  const narrow = useNarrowShell()
  const onStart = shellView === 'start'
  const main = useRef<HTMLElement>(null)
  const [width, setWidth] = useState(0)
  const [pickerState, setPickerState] = useState<{ mode: 'open' } | { mode: 'relocate'; ws: WorkspaceHistoryEntry } | null>(null)
  const [nativeUnavailable, setNativeUnavailable] = useState(false)
  const [paletteMode, setPaletteMode] = useState<'commands' | 'files' | null>(null)
  const [quickFiles, setQuickFiles] = useState<QuickFileItem[]>([])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      const mod = event.ctrlKey || event.metaKey
      if (
        (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') ||
        (mod && !event.altKey && event.shiftKey && event.key.toLowerCase() === 'p')
      ) {
        event.preventDefault()
        setPaletteMode('commands')
      } else if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'p') {
        if (unbound) return
        event.preventDefault()
        setPaletteMode('files')
      } else if (IS_MAC && event.altKey && isTextInput(event.target)) {
        // Option+arrow moves the caret by word there.
        return
      } else if (event.altKey && !mod && !event.shiftKey && event.key === 'ArrowLeft') {
        if (canGoBack) {
          event.preventDefault()
          goBack()
        }
      } else if (event.altKey && !mod && !event.shiftKey && event.key === 'ArrowRight') {
        if (canGoForward) {
          event.preventDefault()
          goForward()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [canGoBack, canGoForward, goBack, goForward, unbound])

  const [paletteQuery, setPaletteQuery] = useState('')

  useEffect(() => {
    if (paletteMode === null || workspaceStamp === null) {
      if (paletteMode === null) {
        setQuickFiles(prev => (prev.length === 0 ? prev : []))
        setPaletteQuery(prev => (prev === '' ? prev : ''))
      }
      return
    }
    const isVirtual = (p: string): boolean => p.startsWith('wb:') || p.startsWith('folio:')
    const openPaths = allTabs(editor).filter(p => !isVirtual(p))
    const seed = new Map<string, QuickFileItem>()
    for (const p of [...recentFiles, ...openPaths]) {
      if (isVirtual(p)) continue
      seed.set(p, { path: p, name: basename(p) })
    }
    if (paletteQuery === '') setQuickFiles([...seed.values()])
    let cancelled = false
    const timer = window.setTimeout(() => {
      void client
        .request('files/suggest', {
          ...workspaceStamp,
          requestId: `qp-${Date.now()}`,
          q: paletteQuery,
          limit: 120,
          recentPaths: [...recentFiles],
          openPaths,
        })
        .then(
          res => {
            if (cancelled) return
            const next = new Map<string, QuickFileItem>(paletteQuery === '' ? seed : [])
            for (const row of res.rows) next.set(row.relativePath, { path: row.relativePath, name: basename(row.relativePath) })
            setQuickFiles([...next.values()])
          },
          () => undefined,
        )
    }, paletteQuery === '' ? 0 : 120)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [client, editor, paletteMode, paletteQuery, recentFiles, workspaceStamp])

  const quickHeadings = useMemo<QuickHeadingItem[]>(() => {
    if (paletteMode !== 'commands' || activeTab === null || activeTab.startsWith('wb:') || activeTab.startsWith('folio:')) return []
    if (fileKind(activeTab) !== 'markdown') return []
    const text = runtime.editors.liveEditors.get(activeTab)?.state.doc.toString() ?? docs.getText(activeTab) ?? ''
    return extractHeadings(text)
  }, [activeTab, docs, paletteMode, runtime.editors.liveEditors])

  const builtins: CommandItem[] = [
    { id: 'file.new', category: t('cmd.cat.file'), title: t('cmd.newNote'), shortcut: '', enabled: () => !unbound, disabledReason: t('cmd.needWorkspace'), run: () => { setShellView('workbench'); requestNewNote() } },
    { id: 'file.save', category: t('cmd.cat.file'), title: t('editor.saveAction'), shortcut: 'Ctrl+S', enabled: () => activeTab !== null, run: () => { if (activeTab) void saveTab(activeTab, 'manual') } },
    { id: 'file.quickOpen', category: t('cmd.cat.file'), title: t('cmd.quickOpen'), shortcut: 'Ctrl+P', enabled: () => !unbound, run: () => setPaletteMode('files') },
    { id: 'search.open', category: t('cmd.cat.view'), title: t('cmd.search'), shortcut: 'Ctrl+Shift+F', enabled: () => !unbound, run: () => { setShellView('workbench'); dispatchLayout({ type: 'showActivity', activity: 'search' }) } },
    { id: 'view.explorer', category: t('cmd.cat.view'), title: t('cmd.explorer'), enabled: () => !unbound, run: () => { setShellView('workbench'); dispatchLayout({ type: 'showActivity', activity: 'explorer' }) } },
    { id: 'view.library', category: t('cmd.cat.view'), title: t('cmd.library'), enabled: () => !unbound, run: () => { setShellView('workbench'); dispatchLayout({ type: 'showActivity', activity: 'library' }) } },
    { id: 'view.start', category: t('cmd.cat.view'), title: t('cmd.openStart'), run: () => setShellView('start') },
    { id: 'view.side', category: t('cmd.cat.view'), title: t('editor.keys.side'), shortcut: 'Ctrl+\\ / Ctrl+Shift+B', run: () => dispatchLayout({ type: 'toggleSide' }) },
    { id: 'view.agent', category: t('cmd.cat.view'), title: t('editor.keys.agent'), shortcut: 'Ctrl+Alt+B', run: () => dispatchLayout({ type: 'toggleAgent' }) },
    { id: 'view.split', category: t('cmd.cat.view'), title: editor.groups.length > 1 ? t('editor.unsplit') : t('editor.split'), enabled: () => !unbound, run: () => dispatchEditor({ type: editor.groups.length > 1 ? 'unsplit' : 'split' }) },
    { id: 'nav.back', category: t('cmd.cat.view'), title: t('cmd.goBack'), shortcut: 'Alt+←', enabled: () => canGoBack, run: goBack },
    { id: 'nav.forward', category: t('cmd.cat.view'), title: t('cmd.goForward'), shortcut: 'Alt+→', enabled: () => canGoForward, run: goForward },
    { id: 'settings.plugins', category: t('settings.title'), title: t('settings.section.plugins'), run: () => { app.setSettingsSection('plugins'); openSettings() } },
    { id: 'settings.shortcuts', category: t('settings.title'), title: t('settings.section.shortcuts'), run: () => { app.setSettingsSection('shortcuts'); openSettings() } },
    { id: 'settings.open', category: t('settings.title'), title: t('settings.title'), run: () => openSettings() },
  ]
  const fromPlugins: CommandItem[] = pluginSnapshot.commands.map(cmd => ({
    id: `plugin:${cmd.pluginId}:${cmd.commandId}`,
    category: t('settings.section.plugins'),
    title: cmd.title,
    ...(cmd.description === undefined ? {} : { description: `${cmd.description} (${cmd.pluginId})` }),
    ...(cmd.shortcut === undefined ? {} : { shortcut: cmd.shortcut }),
    run: () => {
      void pluginHost.runCommand(cmd.pluginId, cmd.commandId).catch(err => toast(describeError(err), 'error'))
    },
  }))
  const commands = [...builtins, ...fromPlugins]

  useLayoutEffect(() => {
    const node = main.current
    if (!node) return
    const measure = () => setWidth(node.getBoundingClientRect().width)
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    measure()
    return () => observer.disconnect()
  }, [])

  // Pause any active video playback when switching into Start page without losing playback timestamp.
  useEffect(() => {
    if (!onStart) return
    for (const video of document.querySelectorAll('video')) {
      if (!video.paused) video.pause()
    }
  }, [onStart])

  const openPicker = (next: { mode: 'open' } | { mode: 'relocate'; ws: WorkspaceHistoryEntry }) => {
    void client.request('workspace/pick', {}).then(
      result => {
        if (result.status === 'picked') {
          if (next.mode === 'open') {
            void openWorkspaceFromStart(result.path)
          } else {
            void client.request('history/list', { list: 'workspaces', order: 'recent', limit: 1 }).then(listed =>
              client.request('history/update', {
                op: 'relocate',
                baseRevision: listed.revision,
                requestId: `rel-${Date.now()}`,
                workspaceId: next.ws.workspaceId,
                validatedPath: result.path,
              }),
            ).then(
              () => toast(t('app.relocated', { name: next.ws.displayName }), 'success'),
              (error: unknown) => toast(describeError(error), 'error'),
            )
          }
        } else if (result.status === 'unavailable') {
          setNativeUnavailable(true)
          setPickerState(next)
        }
      },
      () => {
        setNativeUnavailable(true)
        setPickerState(next)
      },
    )
  }

  const geometry = splitGeometry(width, layout.splitRatio)
  const compact = editor.groups.length > 1 && !geometry.canFit
  return (
    <div className={styles['app']} data-narrow={narrow}>
      <TitleBar compact={compact} />
      <DraftRecovery />
      <div className={styles['body']}>
        {onStart && (
          <StartPage
            unbound={unbound}
            onReturn={() => setShellView('workbench')}
            onOpenWorkspacePath={(absPath, file) => void openWorkspaceFromStart(absPath, file)}
            onPickWorkspace={() => openPicker({ mode: 'open' })}
            onRelocateWorkspace={ws => openPicker({ mode: 'relocate', ws })}
            onOpenSampleWorkspace={() => {
              void client.request('workspace/createSample', { locale }).then(
                res => void openWorkspaceFromStart(res.path),
                (error: unknown) => toast(describeError(error), 'error'),
              )
            }}
            onNewNote={() => {
              if (unbound) {
                toast(t('cmd.needWorkspace'), 'info')
                openPicker({ mode: 'open' })
                return
              }
              setShellView('workbench')
              requestNewNote()
            }}
          />
        )}
        <div className={styles['workbenchBody']} style={{ display: onStart ? 'none' : 'flex' }} aria-hidden={onStart || undefined}>
          <SidePanel hidden={onStart || !layout.sideOpen} />
          <main ref={main} className={styles['main']} hidden={onStart}>
            <EditorArea geometry={geometry} />
            <DropImportHost hostRef={main} />
          </main>
          {!unbound && (
            <AgentPanel key={workspaceStamp && `${workspaceStamp.backendInstanceId}:${workspaceStamp.workspaceEpoch}:${workspaceStamp.workspaceId}`} />
          )}
        </div>
      </div>
      <StatusBar />
      <MermaidLightbox />
      {!unbound && <BackgroundTasksPopover />}
      <SettingsModal open={settingsOpen} onClose={closeSettings} />
        {paletteMode !== null && (
          <CommandPalette
            mode={paletteMode}
            commands={commands}
            files={quickFiles}
            headings={quickHeadings}
            onQueryChange={setPaletteQuery}
            onOpenFile={relPath => {
              setShellView('workbench')
              openFile(relPath, { focus: true })
            }}
            onJumpHeading={heading => {
              if (activeTab === null) return
              setShellView('workbench')
              openFile(activeTab, { focus: true, line: heading.line, column: 1 })
            }}
            onClose={() => setPaletteMode(null)}
          />
        )}
        {pickerState !== null && (
          <FolderDialog
            browse={path => client.request('workspace/browse', path === undefined ? {} : { path })}
            createFolder={(parent, name) => client.request('workspace/mkdir', { parent, name })}
            nativeUnavailable={nativeUnavailable}
            onSelect={selectedPath => {
              const mode = pickerState
              setPickerState(null)
              if (mode.mode === 'open') {
                void openWorkspaceFromStart(selectedPath)
              } else {
                void client.request('history/list', { list: 'workspaces', order: 'recent', limit: 1 }).then(listed =>
                  client.request('history/update', {
                    op: 'relocate',
                    baseRevision: listed.revision,
                    requestId: `rel-${Date.now()}`,
                    workspaceId: mode.ws.workspaceId,
                    validatedPath: selectedPath,
                  }),
                ).then(
                  () => toast(t('app.relocated', { name: mode.ws.displayName }), 'success'),
                  (error: unknown) => toast(describeError(error), 'error'),
                )
              }
            }}
            onClose={() => setPickerState(null)}
          />
        )}
    </div>
  )
}

export function App() {
  return (
    <ToastProvider>
      <ConfirmProvider>
        <AppProvider>
          <Shell />
        </AppProvider>
      </ConfirmProvider>
    </ToastProvider>
  )
}
