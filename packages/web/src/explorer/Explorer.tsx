import { Icon } from '../ui/Icon.tsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { sameStamp } from '../gateway/client.ts'
import { GatewayRequestError } from '../gateway/types.ts'
import type { FsEntry, WorkspaceStamp } from '../gateway/types.ts'
import { t, useLocale } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { basename, checkEntryName, dirname, fileKind, joinPath, withDefaultExtension } from '../lib/files.ts'
import type { NameProblem } from '../lib/files.ts'
import { isImeComposing } from '../lib/keyboard.ts'
import { FileIcon, FolderIcon, SymlinkIcon } from '../lib/icons.tsx'
import { ContextMenu } from '../ui/ContextMenu.tsx'
import type { MenuItem } from '../ui/ContextMenu.tsx'
import { useConfirm } from '../ui/Confirm.tsx'
import { IconButton } from '../ui/IconButton.tsx'
import { PanelHeader } from '../ui/PanelHeader.tsx'
import { SidebarFilterBar } from '../ui/SidebarFilterBar.tsx'
import { cx } from '../ui/cx.ts'
import styles from './Explorer.module.css'
import { namesIn, visibleRows } from './treeModel.ts'
import type { TreeRow } from './treeModel.ts'
import { useFileTree } from './useFileTree.ts'
import { FolderDialog } from '../workspace/FolderDialog.tsx'
import { createPreprocessSwitchHooks, switchWorkspace } from '../workspace/switchWorkspace.ts'
import { TrashModal } from '../workspace/TrashModal.tsx'
import { TrustDialog } from '../workspace/TrustDialog.tsx'
import { WorkspaceMenu } from '../workspace/WorkspaceMenu.tsx'
import type { RecentFolder } from '../workspace/WorkspaceMenu.tsx'

type Editing =
  | { mode: 'create-file' | 'create-folder'; dir: string; stamp: WorkspaceStamp }
  | { mode: 'rename'; path: string; stamp: WorkspaceStamp }

const INDENT_BASE = 12
const INDENT_STEP = 20

function rowIcon(entry: FsEntry, expanded: boolean) {
  if (entry.type === 'dir') return <FolderIcon open={expanded} />
  if (entry.type === 'symlink') return <SymlinkIcon />
  return <FileIcon kind={fileKind(entry.path)} />
}

interface NameInputProps {
  initial: string
  depth: number
  icon: ReactNode
  label: string
  placeholder: string
  targetHint?: string
  validate(raw: string): NameProblem | null
  onCommit(raw: string): Promise<NameProblem | null>
  onCancel(): void
}

/** The inline input row for new files, new folders and renaming. */
function NameInput({ initial, depth, icon, label, placeholder, targetHint, validate, onCommit, onCancel }: NameInputProps) {
  const [value, setValue] = useState(initial)
  const [problem, setProblem] = useState<NameProblem | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [blurredDraft, setBlurredDraft] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const element = input.current
    if (element === null) return
    element.focus()
    // Renaming selects the name without its extension.
    const dot = initial.lastIndexOf('.')
    element.setSelectionRange(0, dot > 0 ? dot : initial.length)
  }, [initial])

  const commit = (): void => {
    if (submitting) return
    const found = validate(value)
    if (found !== null) return setProblem(found)
    setSubmitting(true)
    void onCommit(value.trim()).then(serverProblem => {
      setSubmitting(false)
      if (serverProblem !== null) {
        setProblem(serverProblem)
      }
    })
  }

  // Re-focus after React clears `disabled={submitting}` on validation/server error.
  useEffect(() => {
    if (!submitting && problem !== null) {
      input.current?.focus()
    }
  }, [submitting, problem])

  return (
    <div className={styles['editRow']} style={{ paddingLeft: INDENT_BASE + depth * INDENT_STEP }}>
      <span className={styles['icon']}>{icon}</span>
      <input
        ref={input}
        className={styles['nameInput']}
        value={value}
        placeholder={placeholder}
        aria-label={label}
        aria-invalid={problem !== null}
        aria-describedby={problem === null ? undefined : 'explorer-name-problem'}
        disabled={submitting}
        spellCheck={false}
        autoComplete="off"
        onChange={event => {
          setValue(event.target.value)
          setProblem(null)
        }}
        onFocus={() => setBlurredDraft(false)}
        onKeyDown={event => {
          if (isImeComposing(event)) return
          if (event.key === 'Enter') {
            event.preventDefault()
            commit()
          } else if (event.key === 'Escape' && !submitting) {
            event.preventDefault()
            onCancel()
          }
        }}
        onBlur={() => {
          if (submitting) return
          if (value.trim() === '' || value === initial) onCancel()
          else setBlurredDraft(true)
        }}
      />
      {targetHint !== undefined && (
        <div className={styles['createHint']} data-testid="explorer-create-hint">
          {targetHint}
        </div>
      )}
      {blurredDraft && problem === null && (
        <div className={styles['draftActions']}>
          <span className={styles['draftHintText']}>{t('explorer.blurDraftHint')}</span>
          <button type="button" className={styles['inlineBtn']} onMouseDown={e => e.preventDefault()} onClick={commit}>
            {t('explorer.confirmName')}
          </button>
          <button type="button" className={styles['inlineBtn']} onMouseDown={e => e.preventDefault()} onClick={onCancel}>
            {t('common.cancel')}
          </button>
        </div>
      )}
      {problem !== null && (
        <div id="explorer-name-problem" role="alert" className={styles['problem']}>
          {t(`explorer.name.${problem}` as MessageKey)}
        </div>
      )}
    </div>
  )
}

export function Explorer() {
  useLocale()
  const app = useApp()
  const {
    client,
    connection,
    activeFile,
    openFile,
    renamePath,
    removePath,
    toast,
    docs,
    dispatchLayout,
    trust,
    workspaceId,
    workspacePath,
    workspaceStamp,
    registerTreeRefresh,
    refreshWorkspace,
    getEditor,
    markPlannedDiscard,
    clearPlannedDiscard,
    confirmPlannedDiscard,
    saveTab,
    revealTarget,
    clearReveal,
    explorerIntent,
    clearExplorerIntent,
  } = app
  const confirm = useConfirm()
  const { state, dispatch, loadDir, refreshAll, reload, expand, collapse, toggle } = useFileTree(client, connection, workspaceStamp)
  const [menuOpen, setMenuOpen] = useState(false)
  const [trashOpen, setTrashOpen] = useState(false)
  const [recent, setRecent] = useState<RecentFolder[]>([])
  const [recentError, setRecentError] = useState<string | undefined>()
  const [browsing, setBrowsing] = useState<false | 'fallback' | 'direct'>(false)
  const [askTrust, setAskTrust] = useState<{ path: string; stamp: WorkspaceStamp } | null>(null)
  const seenStampRef = useRef<WorkspaceStamp | null>(null)
  const activeStampRef = useRef<WorkspaceStamp | null>(workspaceStamp)
  activeStampRef.current = workspaceStamp
  const allRows = useMemo(() => visibleRows(state), [state])
  const [filterQuery, setFilterQuery] = useState('')
  const normalizedFilter = filterQuery.trim().toLowerCase()
  const rows = useMemo(() => {
    if (normalizedFilter === '') return allRows
    const includedPaths = new Set<string>()
    for (const row of allRows) {
      if (row.entry.name.toLowerCase().includes(normalizedFilter)) {
        includedPaths.add(row.entry.path)
        let parent = dirname(row.entry.path)
        while (parent !== '') {
          includedPaths.add(parent)
          parent = dirname(parent)
        }
      }
    }
    return allRows.filter(row => includedPaths.has(row.entry.path))
  }, [allRows, normalizedFilter])
  const hasExpanded = Object.keys(state.expanded).length > 0
  const collapseAll = (): void => {
    for (const dir of Object.keys(state.expanded)) collapse(dir)
  }
  const [focused, setFocused] = useState<string | null>(null)
  const [editing, setEditing] = useState<Editing | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; target: FsEntry | null; stamp: WorkspaceStamp } | null>(null)
  const rowElements = useRef(new Map<string, HTMLElement>())

  useEffect(() => {
    registerTreeRefresh(refreshAll)
    return () => registerTreeRefresh(null)
  }, [registerTreeRefresh, refreshAll])

  useEffect(() => {
    if (workspaceStamp === null) {
      setEditing(null)
      setMenu(null)
      setMenuOpen(false)
      setBrowsing(false)
      setAskTrust(null)
      return
    }
    const previous = seenStampRef.current
    if (previous !== null && sameStamp(previous, workspaceStamp)) return
    seenStampRef.current = workspaceStamp
    if (previous === null) return
    // Clear stale in-progress menus/inputs/dialogs whenever workspace binding changes.
    setEditing(null)
    setMenu(null)
    setMenuOpen(false)
    setBrowsing(false)
    if (previous.workspaceId !== workspaceStamp.workspaceId) {
      reload()
      if (trust === 'untrusted' && workspacePath !== null) {
        setAskTrust({ path: workspacePath, stamp: workspaceStamp })
      } else {
        setAskTrust(null)
      }
    }
  }, [workspaceStamp, trust, workspacePath, reload])

  const switchTo = async (path: string): Promise<void> => {
    setMenuOpen(false)
    const outcome = await switchWorkspace({
      client,
      targetPath: path,
      sourceStamp: workspaceStamp,
      currentWorkspaceId: workspaceId,
      getEditor,
      docs,
      confirm,
      saveTab,
      ...createPreprocessSwitchHooks({ client, media: app.media, toast }),
      beforeOpenFlush: () => app.pluginHost.flushSaveParticipants('workspace-switch'),
      onBeforeOpen: (discarded, sStamp, targetPath) => markPlannedDiscard(discarded, sStamp, targetPath),
      onOpenFailed: sStamp => clearPlannedDiscard(sStamp),
      onAfterOpen: () => {
        if (workspaceStamp !== null) confirmPlannedDiscard(workspaceStamp)
      },
    })
    if (outcome.status === 'aborted' && outcome.error !== undefined) {
      toast(describeError(outcome.error), 'error')
    }
  }

  const chooseFolder = async (): Promise<void> => {
    setMenuOpen(false)
    try {
      const picked = await client.request('workspace/pick', {})
      if (picked.status === 'picked') {
        void switchTo(picked.path)
        return
      }
      if (picked.status === 'busy') {
        toast(t('workspace.pick.busy'))
        return
      }
      if (picked.status === 'cancelled') return
    } catch (error) {
      toast(describeError(error), 'error')
      return
    }
    setBrowsing('fallback')
  }

  const showRecent = (): void => {
    setMenuOpen(true)
    void client.request('workspace/recent', {}).then(
      result => {
        setRecent(result.recent)
        setRecentError(result.errors?.[0])
      },
      (error: unknown) => setRecentError(describeError(error)),
    )
  }

  const focusable = rows.some(r => r.entry.path === focused) ? focused : (rows[0]?.entry.path ?? null)
  const focusRow = (path: string | undefined): void => {
    if (path === undefined) return
    setFocused(path)
    rowElements.current.get(path)?.focus()
  }

  /** Where "new file" goes: the focused folder, the folder of the focused file, or the root. */
  const targetDir = (): string => {
    const row = rows.find(r => r.entry.path === focusable)
    if (row === undefined) return ''
    return row.entry.type === 'dir' ? row.entry.path : dirname(row.entry.path)
  }

  const startCreate = (mode: 'create-file' | 'create-folder', dir = targetDir(), capturedStamp = activeStampRef.current): void => {
    if (capturedStamp === null) return
    if (dir !== '') expand(dir)
    setEditing({ mode, dir, stamp: capturedStamp })
  }

  const intentHandlers = useRef({ startCreate, chooseFolder })
  intentHandlers.current = { startCreate, chooseFolder }

  useEffect(() => {
    if (explorerIntent === null) return
    if (explorerIntent.kind === 'new-file') {
      if (workspaceStamp === null) return
      clearExplorerIntent(explorerIntent.seq)
      intentHandlers.current.startCreate('create-file', '', workspaceStamp)
      return
    }
    clearExplorerIntent(explorerIntent.seq)
    void intentHandlers.current.chooseFolder()
  }, [explorerIntent, workspaceStamp, clearExplorerIntent])

  const run = async (action: () => Promise<void>): Promise<void> => {
    try {
      await action()
    } catch (error) {
      toast(describeError(error), 'error')
    }
  }

  const commitCreate = async (mode: 'create-file' | 'create-folder', dir: string, stamp: WorkspaceStamp, raw: string): Promise<NameProblem | null> => {
    if (!sameStamp(activeStampRef.current, stamp) || !sameStamp(docs.workspaceStamp, stamp)) {
      setEditing(null)
      return null
    }
    const name = mode === 'create-file' ? withDefaultExtension(raw) : raw
    const path = joinPath(dir, name)
    try {
      if (mode === 'create-file') await client.request('fs/create', { ...stamp, path, content: '' })
      else await client.request('fs/mkdir', { ...stamp, path })
    } catch (error) {
      if (!sameStamp(activeStampRef.current, stamp)) return null
      if (error instanceof GatewayRequestError && error.code === 'exists') return 'exists'
      toast(describeError(error), 'error')
      setEditing(null)
      return null
    }
    setEditing(null)
    if (!sameStamp(activeStampRef.current, stamp)) return null
    await loadDir(dir)
    if (!sameStamp(activeStampRef.current, stamp)) return null
    if (mode === 'create-file') {
      app.openFile(path, { focus: true })
      setFocused(path)
    } else {
      expand(path)
    }
    return null
  }

  const commitRename = async (path: string, stamp: WorkspaceStamp, raw: string): Promise<NameProblem | null> => {
    if (!sameStamp(activeStampRef.current, stamp) || !sameStamp(docs.workspaceStamp, stamp)) {
      setEditing(null)
      return null
    }
    const trimmed = raw.trim()
    if (trimmed === path.slice(path.lastIndexOf('/') + 1)) {
      setEditing(null)
      return null
    }
    const to = joinPath(dirname(path), trimmed)
    try {
      await client.request('fs/rename', { ...stamp, from: path, to })
    } catch (error) {
      if (!sameStamp(activeStampRef.current, stamp)) {
        setEditing(null)
        return null
      }
      if (error instanceof GatewayRequestError && error.code === 'exists') return 'exists'
      toast(describeError(error), 'error')
      return null
    }
    setEditing(null)
    if (!sameStamp(activeStampRef.current, stamp)) return null
    renamePath(path, to)
    setFocused(to)
    await loadDir(dirname(path))
    return null
  }

  const askDelete = async (entry: FsEntry, stamp: WorkspaceStamp | null = activeStampRef.current): Promise<void> => {
    if (stamp === null) return
    const isDir = entry.type === 'dir'
    const dirty = !isDir && docs.get(entry.path)?.dirty === true
    const choice = await confirm({
      title: t(isDir ? 'explorer.deleteFolderTitle' : 'explorer.deleteFileTitle'),
      message: t(isDir ? 'explorer.deleteFolderMessage' : dirty ? 'explorer.deleteDirty' : 'explorer.deleteMessage', { name: entry.name }),
      confirmLabel: t('explorer.delete'),
      danger: true,
    })
    if (choice !== 'confirm' || !sameStamp(activeStampRef.current, stamp) || !sameStamp(docs.workspaceStamp, stamp)) return
    await run(async () => {
      await client.request('fs/delete', { ...stamp, path: entry.path, recursive: isDir })
      if (!sameStamp(activeStampRef.current, stamp)) return
      removePath(entry.path)
      dispatch({ type: 'drop', path: entry.path })
      await loadDir(dirname(entry.path))
    })
  }

  const addMaterial = (path: string): void => {
    if (!app.media.isCurrent()) return
    void client.request('materials/register', { path }).then(
      result => {
        if (!app.media.isCurrent()) return
        toast(t('explorer.added', { title: result.material.title }), 'success')
        dispatchLayout({ type: 'showActivity', activity: 'library' })
      },
      (error: unknown) => { if (app.media.isCurrent()) toast(describeError(error), 'error') },
    )
  }

  const menuItems = (target: FsEntry | null, stamp: WorkspaceStamp): MenuItem[] => {
    const dir = target === null ? '' : target.type === 'dir' ? target.path : dirname(target.path)
    const items: MenuItem[] = [
      { label: t('explorer.newFileHere'), onSelect: () => startCreate('create-file', dir, stamp) },
      { label: t('explorer.newFolderHere'), onSelect: () => startCreate('create-folder', dir, stamp) },
    ]
    if (target !== null && target.type !== 'dir' && fileKind(target.path) === 'video') {
      const registered = app.media.read().index.byPath.has(target.path)
      items.push({
        label: t(registered ? 'explorer.viewInLibrary' : 'explorer.addMaterial'),
        separator: true,
        onSelect: () => {
          if (registered) dispatchLayout({ type: 'showActivity', activity: 'library' })
          else addMaterial(target.path)
        },
      })
    }
    if (target !== null) {
      items.push(
        { label: t('explorer.rename'), shortcut: 'F2', onSelect: () => setEditing({ mode: 'rename', path: target.path, stamp }), separator: true },
        { label: t('explorer.delete'), shortcut: 'Delete', onSelect: () => void askDelete(target, stamp), danger: true },
      )
    }
    return items
  }

  const open = (entry: FsEntry, focus: boolean): void => {
    if (entry.type === 'dir') toggle(entry.path)
    else openFile(entry.path, { focus })
  }

  const onRowKeyDown = (event: KeyboardEvent<HTMLElement>, row: TreeRow, index: number): void => {
    const { entry } = row
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        return focusRow(rows[index + 1]?.entry.path)
      case 'ArrowUp':
        event.preventDefault()
        return focusRow(rows[index - 1]?.entry.path)
      case 'Home':
        event.preventDefault()
        return focusRow(rows[0]?.entry.path)
      case 'End':
        event.preventDefault()
        return focusRow(rows[rows.length - 1]?.entry.path)
      case 'ArrowRight':
        event.preventDefault()
        if (entry.type !== 'dir') return
        if (!row.expanded) return expand(entry.path)
        return focusRow(rows[index + 1]?.entry.path)
      case 'ArrowLeft':
        event.preventDefault()
        if (entry.type === 'dir' && row.expanded) return collapse(entry.path)
        return focusRow(rows.find(r => r.entry.path === dirname(entry.path))?.entry.path)
      case 'Enter':
      case ' ':
        event.preventDefault()
        return open(entry, true)
      case 'F2':
        event.preventDefault()
        if (activeStampRef.current !== null) setEditing({ mode: 'rename', path: entry.path, stamp: activeStampRef.current })
        return
      case 'Delete':
        event.preventDefault()
        return void askDelete(entry)
      case 'ContextMenu':
        event.preventDefault()
        return openMenuAt(event.currentTarget, entry)
      case 'F10':
        if (!event.shiftKey) return
        event.preventDefault()
        return openMenuAt(event.currentTarget, entry)
    }
  }

  const openMenuAt = (element: HTMLElement, target: FsEntry | null): void => {
    if (activeStampRef.current === null) return
    const rect = element.getBoundingClientRect()
    setMenu({ x: rect.left + 24, y: rect.bottom, target, stamp: activeStampRef.current })
  }

  const onContextMenu = (event: MouseEvent, target: FsEntry | null): void => {
    event.preventDefault()
    event.stopPropagation()
    if (activeStampRef.current === null) return
    if (target !== null) setFocused(target.path)
    setMenu({ x: event.clientX, y: event.clientY, target, stamp: activeStampRef.current })
  }

  const createRow = (dir: string, mode: 'create-file' | 'create-folder', stamp: WorkspaceStamp, depth: number) => {
    const dirLabel = dir === '' ? t('explorer.targetDirRoot') : dir
    return (
      <NameInput
        key={`create:${dir}:${mode}:${stamp.workspaceEpoch}`}
        initial=""
        depth={depth}
        icon={mode === 'create-file' ? <FileIcon kind="markdown" /> : <FolderIcon open={false} />}
        label={t(mode === 'create-file' ? 'explorer.newFile' : 'explorer.newFolder')}
        placeholder={t(mode === 'create-file' ? 'explorer.nameInput.file' : 'explorer.nameInput.folder')}
        targetHint={t(mode === 'create-file' ? 'explorer.targetHintFile' : 'explorer.targetHintFolder', { dir: dirLabel })}
        validate={raw => {
          const trimmed = raw.trim()
          if (trimmed === '') return 'empty'
          return checkEntryName(mode === 'create-file' ? withDefaultExtension(trimmed) : trimmed, namesIn(state, dir))
        }}
        onCommit={raw => commitCreate(mode, dir, stamp, raw)}
        onCancel={() => setEditing(null)}
      />
    )
  }

  useEffect(() => {
    if (revealTarget === null) return
    const parts = revealTarget.path.split('/')
    let waiting = false
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/')
      if (state.expanded[ancestor] !== true) {
        expand(ancestor)
        waiting = true
      } else if (state.listings[ancestor] === undefined && state.errors[ancestor] === undefined) {
        waiting = true
      }
    }
    setFocused(revealTarget.path)
    const element = rowElements.current.get(revealTarget.path)
    if (element !== undefined) {
      element.scrollIntoView({ block: 'nearest' })
      element.focus()
      clearReveal(revealTarget.seq)
    } else if (!waiting && state.listings[''] !== undefined) {
      clearReveal(revealTarget.seq)
    }
  }, [revealTarget, rows, state.expanded, state.listings, state.errors, expand, clearReveal])

  const rootError = state.errors['']
  const loadingRoot = state.listings[''] === undefined && state.errors[''] === undefined
  const empty = state.listings[''] !== undefined && allRows.length === 0 && editing === null
  const noFilterMatches = !empty && normalizedFilter !== '' && rows.length === 0

  return (
    <div className={styles['explorer']}>
      <PanelHeader
        title={t('explorer.title')}
        actions={
          <>
            <IconButton label={t('workspace.switch')} icon={<Icon name="folder-open" size="sm" />} onClick={showRecent} />
            <IconButton label={t('explorer.newFile')} icon={<Icon name="file-plus" size="sm" />} onClick={() => startCreate('create-file')} />
            <IconButton label={t('explorer.newFolder')} icon={<Icon name="folder-plus" size="sm" />} onClick={() => startCreate('create-folder')} />
          </>
        }
      />
      <SidebarFilterBar
        value={filterQuery}
        onChange={setFilterQuery}
        ariaLabel={t('ws2.explorer.filterLabel')}
        placeholder={t('ws2.explorer.filterPlaceholder')}
        clearLabel={t('ws2.explorer.clearFilter')}
        actions={
          <>
            <IconButton
              label={t('ws2.explorer.collapseAll')}
              disabled={!hasExpanded}
              icon={<Icon name="collapse-all" size="xs" />}
              onClick={collapseAll}
            />
            <IconButton label={t('explorer.refresh')} icon={<Icon name="refresh" size="xs" />} onClick={refreshWorkspace} />
          </>
        }
      />
      {menuOpen && (
        <WorkspaceMenu
          recent={recent}
          {...(recentError === undefined ? {} : { error: recentError })}
          onOpen={path => void switchTo(path)}
          onForget={path => {
            void client.request('workspace/forget', { path }).then(() => showRecent(), (error: unknown) => toast(describeError(error), 'error'))
          }}
          onRevokeTrust={path => {
            void client.request('workspace/untrust', { path }).then(() => showRecent(), (error: unknown) => toast(describeError(error), 'error'))
          }}
          onBrowse={() => void chooseFolder()}
          onClose={() => setMenuOpen(false)}
        />
      )}
      {browsing !== false && (
        <FolderDialog
          browse={path => client.request('workspace/browse', path === undefined ? {} : { path })}
          createFolder={(parent, name) => client.request('workspace/mkdir', { parent, name })}
          nativeUnavailable={browsing === 'fallback'}
          onSelect={path => {
            setBrowsing(false)
            void switchTo(path)
          }}
          onClose={() => setBrowsing(false)}
        />
      )}
      {askTrust !== null && (
        <TrustDialog
          path={askTrust.path}
          onTrust={() => {
            const target = askTrust
            setAskTrust(null)
            if (!sameStamp(activeStampRef.current, target.stamp) || !sameStamp(docs.workspaceStamp, target.stamp)) return
            void client.request('workspace/trust', { ...target.stamp, trusted: true }).catch((error: unknown) => toast(describeError(error), 'error'))
          }}
          onDecline={() => setAskTrust(null)}
        />
      )}
      <div
        className={styles['scroll']}
        onContextMenu={event => onContextMenu(event, null)}
      >
        {rootError !== undefined && (
          <div className={styles['errorBox']}>
            <p className={styles['message']}>{t('explorer.loadFailed', { message: rootError })}</p>
            <button type="button" className={styles['retryButton']} onClick={() => void loadDir('')}>
              {t('common.retry')}
            </button>
          </div>
        )}
        {loadingRoot && rootError === undefined && <p className={styles['message']}>{t('explorer.loading')}</p>}
        {empty && (
          <div className={styles['empty']}>
            <p>{t('explorer.empty')}</p>
            <div className={styles['emptyActions']}>
              <button type="button" className={styles['emptyButton']} data-testid="empty-new-file" onClick={() => startCreate('create-file')}>
                {t('explorer.newFile')}
              </button>
              <button type="button" className={styles['emptyButton']} data-testid="empty-open-folder" onClick={() => void chooseFolder()}>
                {t('explorer.openFolder')}
              </button>
            </div>
          </div>
        )}
        {noFilterMatches && <p className={styles['message']}>{t('ws2.explorer.noMatches')}</p>}
        <div role="tree" aria-label={t('explorer.treeLabel')} className={styles['tree']}>
          {editing !== null && editing.mode !== 'rename' && editing.dir === '' && createRow('', editing.mode, editing.stamp, 0)}
          {rows.map((row, index) => {
            const { entry } = row
            const isDir = entry.type === 'dir'
            if (editing?.mode === 'rename' && editing.path === entry.path) {
              return (
                <NameInput
                  key={`rename:${entry.path}:${editing.stamp.workspaceEpoch}`}
                  initial={entry.name}
                  depth={row.depth}
                  icon={rowIcon(entry, row.expanded)}
                  label={t('explorer.rename')}
                  placeholder={t('explorer.nameInput.rename')}
                  validate={raw => checkEntryName(raw.trim(), namesIn(state, dirname(entry.path)), entry.name)}
                  onCommit={raw => commitRename(entry.path, editing.stamp, raw)}
                  onCancel={() => setEditing(null)}
                />
              )
            }
            return (
              <div key={entry.path}>
                <div
                  ref={element => {
                    if (element === null) rowElements.current.delete(entry.path)
                    else rowElements.current.set(entry.path, element)
                  }}
                  role="treeitem"
                  aria-level={row.depth + 1}
                  aria-selected={entry.path === activeFile}
                  aria-expanded={isDir ? row.expanded : undefined}
                  tabIndex={entry.path === focusable ? 0 : -1}
                  className={cx(styles['row'], entry.path === activeFile && styles['selected'])}
                  style={{ paddingLeft: INDENT_BASE + row.depth * INDENT_STEP }}
                  title={entry.path}
                  draggable
                  onDragStart={event => {
                    event.dataTransfer.setData('application/x-folio-path', entry.path)
                    event.dataTransfer.effectAllowed = 'move'
                  }}
                  onDragOver={event => {
                    if (!isDir) return
                    if (event.dataTransfer.types.includes('application/x-folio-path')) {
                      event.preventDefault()
                      event.dataTransfer.dropEffect = 'move'
                    }
                  }}
                  onDrop={event => {
                    if (!isDir) return
                    const sourcePath = event.dataTransfer.getData('application/x-folio-path')
                    if (!sourcePath || sourcePath === entry.path || entry.path.startsWith(`${sourcePath}/`)) return
                    event.preventDefault()
                    const destPath = joinPath(entry.path, basename(sourcePath))
                    if (destPath === sourcePath || workspaceStamp === null) return
                    void client
                      .request('fs/rename', { ...workspaceStamp, from: sourcePath, to: destPath })
                      .then(
                        () => {
                          renamePath(sourcePath, destPath)
                          void loadDir(dirname(sourcePath))
                          void loadDir(entry.path)
                          toast(t('ws2.explorer.movedTo', { path: entry.path }), 'success')
                        },
                        (error: unknown) => toast(describeError(error), 'error'),
                      )
                  }}
                  onClick={() => {
                    setFocused(entry.path)
                    open(entry, false)
                  }}
                  onFocus={() => setFocused(entry.path)}
                  onKeyDown={event => onRowKeyDown(event, row, index)}
                  onContextMenu={event => onContextMenu(event, entry)}
                >
                  <span className={styles['icon']}>{rowIcon(entry, row.expanded)}</span>
                  <span className={styles['name']}>{entry.name}</span>
                </div>
                {isDir && editing !== null && editing.mode !== 'rename' && editing.dir === entry.path && row.expanded && createRow(entry.path, editing.mode, editing.stamp, row.depth + 1)}
                {isDir && row.expanded && state.errors[entry.path] !== undefined && (
                  <div className={styles['rowError']} style={{ paddingLeft: INDENT_BASE + (row.depth + 1) * INDENT_STEP }}>
                    <span>{t('explorer.loadFailed', { message: state.errors[entry.path] ?? '' })}</span>
                    <button type="button" className={styles['retryButton']} onClick={() => void loadDir(entry.path)}>
                      {t('common.retry')}
                    </button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
        {state.listings['']?.truncated === true && <p className={styles['message']}>{t('explorer.truncated')}</p>}
      </div>
      <div className={styles['trashFooter']}>
        <button
          type="button"
          className={styles['trashBtn']}
          data-testid="explorer-trash-btn"
          onClick={() => setTrashOpen(true)}
        >
          <Icon name="trash" size="xs" />
          <span>{t('ws2.trash.title')}</span>
        </button>
      </div>
      {trashOpen && (
        <TrashModal
          onRestored={() => void loadDir('')}
          onClose={() => setTrashOpen(false)}
        />
      )}
      {menu !== null && (
        <ContextMenu x={menu.x} y={menu.y} label={t('explorer.menu')} items={menuItems(menu.target, menu.stamp)} onClose={() => setMenu(null)} />
      )}
    </div>
  )
}
