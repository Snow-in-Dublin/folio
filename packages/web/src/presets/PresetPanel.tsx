import { Icon } from '../ui/Icon.tsx'
import { useCallback, useEffect, useState } from 'react'
import { useStore } from 'zustand'
import { SECTION_SYSTEM_PROMPT, findSection, presetFile, tryParsePreset } from '@folio/shared'
import type { PresetInfo } from '@folio/protocol'
import { useApp } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { presetTabId } from '../state/editorGroups.ts'
import { useConfirm } from '../ui/Confirm.tsx'
import { IconButton } from '../ui/IconButton.tsx'
import { SearchInput } from '../ui/SearchInput.tsx'
import styles from './PresetPanel.module.css'

interface ListedPreset {
  info: PresetInfo
  overridden: boolean
}

async function checkPresetStatus(
  client: ReturnType<typeof useApp>['client'],
  info: PresetInfo,
): Promise<ListedPreset> {
  const path = presetFile('chat', info.id)
  let workspaceText: string | null = null
  try {
    const file = await client.request('fs/read', { path })
    workspaceText = file.encoding === 'utf8' ? file.content : null
  } catch {
    workspaceText = null
  }
  const workspace = workspaceText === null ? undefined : tryParsePreset(workspaceText, { kind: 'chat', name: info.name })
  const section = workspace === undefined ? undefined : findSection(workspace, SECTION_SYSTEM_PROMPT)
  const overridden = workspace !== undefined && workspace.frontmatter.kind === 'chat' && (section?.body.trim() ?? '') !== ''
  return { info, overridden }
}

/** Lists chat presets, distinguishing "编辑预设" from "新会话使用" and syncing live DocumentStore override/draft badges. */
export function PresetPanel({ embedded = false }: { embedded?: boolean } = {}) {
  useLocale()
  const { app, client, connection, backend, workspaceStamp, dispatchEditor, layout, dispatchLayout, docs, toast } = useApp()
  const confirm = useConfirm()
  const documents = useStore(app.store, state => state.documents)
  const [presets, setPresets] = useState<ListedPreset[]>([])
  const [query, setQuery] = useState('')
  const [newName, setNewName] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const running = connection === 'open'

  const reload = useCallback(async (): Promise<void> => {
    if (!running) return
    try {
      const listed = await client.request('learning/presets/list', { kind: 'chat' })
      const loaded = await Promise.all(listed.presets.map(info => checkPresetStatus(client, info)))
      setPresets(loaded)
      setError(null)
    } catch (cause) {
      setError(describeError(cause))
    }
  }, [client, running])

  useEffect(() => {
    void reload()
  }, [reload, backend?.starts])

  useEffect(() => {
    if (!running) return
    return client.subscribe(message => {
      if (message.type !== 'fs/changed') return
      if (message.changes.some(change => change.path.startsWith('.folio/presets/chat/'))) {
        void reload()
      }
    })
  }, [client, running, reload])

  const openPreset = (id: string): void => {
    docs.openPreset(id)
    dispatchEditor({ type: 'open', tab: presetTabId(id) })
  }

  const useInNewSession = (id: string): void => {
    if (!layout.agentOpen) dispatchLayout({ type: 'toggleAgent' })
    app.newSession(app.chat, id)
  }

  const createCustomPreset = async (): Promise<void> => {
    const name = newName.trim()
    if (!name || workspaceStamp === null) return
    const slug = name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-+|-+$/g, '') || `preset-${Date.now()}`
    if (presets.some(p => p.info.id === slug || p.info.name === name)) {
      toast(t('set2.presets.exists'), 'warning')
      return
    }
    const content = `---\nkind: chat\nname: ${name}\n---\n\n## ${SECTION_SYSTEM_PROMPT}\n\n${t('set2.presets.defaultPrompt')}\n`
    try {
      await client.request('fs/create', {
        ...workspaceStamp,
        path: presetFile('chat', slug),
        content,
        encoding: 'utf8',
        createDirs: true,
      })
      setNewName('')
      setCreating(false)
      await reload()
      openPreset(slug)
    } catch (cause) {
      toast(describeError(cause), 'error')
    }
  }

  const deleteCustomPreset = async (preset: ListedPreset): Promise<void> => {
    if (workspaceStamp === null) return
    const choice = await confirm({
      title: t('set2.presets.deleteTitle', { name: preset.info.name }),
      message: t('set2.presets.deleteMessage', { id: preset.info.id }),
      confirmLabel: t('set2.presets.deleteConfirm'),
      danger: true,
    })
    if (choice !== 'confirm') return
    try {
      await client.request('fs/delete', { ...workspaceStamp, path: presetFile('chat', preset.info.id) })
      await reload()
    } catch (cause) {
      toast(describeError(cause), 'error')
    }
  }

  const filtered = presets.filter(p => {
    const q = query.trim().toLowerCase()
    return q === '' || p.info.name.toLowerCase().includes(q) || p.info.id.toLowerCase().includes(q)
  })

  return (
    <div className={styles['panel']} data-embedded={embedded || undefined}>
      {!embedded && (
        <div className={styles['headerRow']}>
          <h2 className={styles['title']}>{t('activity.presets')}</h2>
          {running && (
            <IconButton
              label={t('set2.presets.createLabel')}
              data-testid="preset-create-toggle"
              icon={<Icon name="plus" size="sm" />}
              onClick={() => setCreating(v => !v)}
            />
          )}
        </div>
      )}
      {running && (
        <div className={styles['filterRow']}>
          <SearchInput
            size={embedded ? 'md' : 'sm'}
            value={query}
            onChange={setQuery}
            ariaLabel={t('set2.presets.filterLabel')}
            placeholder={t('set2.presets.filterPlaceholder')}
          />
          {embedded && (
            <IconButton
              label={t('set2.presets.createLabel')}
              data-testid="preset-create-toggle"
              icon={<Icon name="plus" size="sm" />}
              onClick={() => setCreating(v => !v)}
            />
          )}
        </div>
      )}
      {creating && (
        <form
          className={styles['createForm']}
          onSubmit={e => {
            e.preventDefault()
            void createCustomPreset()
          }}
        >
          <input
            type="text"
            placeholder={t('set2.presets.newNamePlaceholder')}
            value={newName}
            onChange={e => setNewName(e.target.value)}
            className={styles['createInput']}
          />
          <button type="submit" className={styles['useButton']}>{t('set2.presets.createBtn')}</button>
        </form>
      )}
      {!running ? (
        <p className={styles['hint']}>{t('presets.backendOff')}</p>
      ) : error !== null ? (
        <p className={styles['hint']} role="alert">{error}</p>
      ) : (
        <ul className={styles['list']}>
          {filtered.map(preset => {
            const tabKey = presetTabId(preset.info.id)
            const doc = documents.get(tabKey)
            const liveMeta = docs.getPreset(preset.info.id)
            const overridden = liveMeta !== undefined ? liveMeta.overridden : preset.overridden
            const dirty = doc?.dirty === true
            return (
              <li key={preset.info.id} className={styles['item']}>
                <div className={styles['rowWrap']}>
                  <button
                    type="button"
                    className={styles['row']}
                    onClick={() => openPreset(preset.info.id)}
                  >
                    <Icon name="sliders" size="sm" />
                    <span className={styles['name']}>{preset.info.name}</span>
                    <span className={styles['actionTag']}>{t('presets.editAction')}</span>
                    {dirty ? (
                      <span className={styles['badgeDirty']}>{t('presets.unsavedDraft')}</span>
                    ) : overridden ? (
                      <span className={styles['badge']}>{t('presets.overridden')}</span>
                    ) : (
                      <span className={styles['badgeMuted']}>{t('presets.builtin')}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    className={styles['useButton']}
                    onClick={() => useInNewSession(preset.info.id)}
                  >
                    {t('presets.useInNewSession')}
                  </button>
                  {preset.overridden && (
                    <IconButton
                      label={t('set2.presets.deleteOverrideLabel', { name: preset.info.name })}
                      icon={<Icon name="trash" size="xs" />}
                      onClick={() => void deleteCustomPreset(preset)}
                    />
                  )}
                </div>
                {preset.info.description !== undefined && <p className={styles['desc']}>{preset.info.description}</p>}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export interface PresetEditorProps {
  id: string
}

/**
 * Edits the system-prompt section of one chat preset.
 * Drafts live in `DocumentStore` under `wb:preset:<id>` so switching tabs preserves edits,
 * `Ctrl+S` saves, closing prompts on unsaved drafts, and both save & restore verify file version.
 */
export function PresetEditor({ id }: PresetEditorProps) {
  useLocale()
  const { app, backend, docs, workspaceStamp, layout, dispatchLayout } = useApp()
  const documents = useStore(app.store, state => state.documents)
  const tabKey = presetTabId(id)
  const entry = documents.get(tabKey)
  const meta = docs.getPreset(id)
  const [notice, setNotice] = useState<string | null>(null)
  const [conflictKind, setConflictKind] = useState<'save' | 'restore' | null>(null)

  useEffect(() => {
    if (workspaceStamp === null) return
    docs.openPreset(id)
  }, [backend?.starts, docs, id, workspaceStamp])

  const liveText = entry?.draftOverride ?? entry?.text ?? ''
  const dirty = entry?.dirty === true
  const busy = entry?.saving === true
  const overridden = meta?.overridden === true
  const diskPath = meta?.diskPath ?? presetFile('chat', id)
  const hasConflict = entry?.external === 'modified' || conflictKind !== null

  const save = async (force = false): Promise<void> => {
    if (entry === undefined || liveText.trim() === '' || workspaceStamp === null) return
    setConflictKind(null)
    const outcome = await docs.save(tabKey, force)
    if (outcome.result === 'saved') {
      setNotice(t('presets.saved'))
    } else if (outcome.result === 'conflict') {
      setConflictKind('save')
      setNotice(t('presets.conflictMessage'))
    } else if (outcome.result === 'error') {
      setNotice(describeError(outcome.error))
    }
  }

  const restore = async (force = false): Promise<void> => {
    if (entry === undefined || workspaceStamp === null) return
    setConflictKind(null)
    const outcome = await docs.restorePreset(id, force)
    if (outcome.result === 'saved') {
      setNotice(t('presets.restored'))
    } else if (outcome.result === 'conflict') {
      setConflictKind('restore')
      setNotice(t('presets.conflictMessage'))
    } else if (outcome.result === 'error') {
      setNotice(describeError(outcome.error))
    }
  }

  const reloadDisk = async (): Promise<void> => {
    setConflictKind(null)
    const ok = await docs.reload(tabKey)
    if (ok) setNotice(null)
  }

  const startNewSession = (): void => {
    if (!layout.agentOpen) dispatchLayout({ type: 'toggleAgent' })
    app.newSession(app.chat, id)
  }

  if (entry === undefined || entry.status === 'loading') {
    return <p className={styles['hint']}>{notice ?? t('explorer.loading')}</p>
  }

  if (entry.status === 'error' || meta === undefined) {
    return (
      <div className={styles['editor']}>
        <p className={styles['hint']} role="alert">
          {entry.errorMessage ?? t('presets.missing')}
        </p>
      </div>
    )
  }

  return (
    <div className={styles['editor']} data-testid="preset-editor">
      <header className={styles['editorHeader']}>
        <h2>{meta.info.name}</h2>
        {dirty && <span className={styles['badgeDirty']}>{t('presets.unsavedDraft')}</span>}
        {overridden ? (
          <span className={styles['badge']}>{t('presets.overridden')}</span>
        ) : (
          <span className={styles['badgeMuted']}>{t('presets.builtin')}</span>
        )}
      </header>
      <p className={styles['hint']}>
        {overridden ? t('presets.layerWorkspace', { path: diskPath }) : t('presets.layerBuiltin', { path: diskPath })}
      </p>
      {meta.info.description !== undefined && <p className={styles['desc']}>{meta.info.description}</p>}
      <p className={styles['hint']}>{t('presets.promptLanguage')}</p>

      {hasConflict && (
        <div className={styles['conflictBar']} role="alert" data-testid="preset-conflict">
          <p className={styles['conflictText']}>{t('presets.conflictMessage')}</p>
          <div className={styles['conflictActions']}>
            <button type="button" disabled={busy} onClick={() => void reloadDisk()}>
              {t('presets.conflictReload')}
            </button>
            {conflictKind === 'restore' ? (
              <button type="button" disabled={busy} onClick={() => void restore(true)}>
                {t('presets.conflictForceRestore')}
              </button>
            ) : (
              <button type="button" disabled={busy} onClick={() => void save(true)}>
                {t('presets.conflictForceSave')}
              </button>
            )}
          </div>
        </div>
      )}

      <label className={styles['field']}>
        <span>{t('presets.systemPrompt')}</span>
        <textarea
          className={styles['area']}
          value={liveText}
          spellCheck={false}
          aria-label={t('presets.systemPrompt')}
          onChange={event => docs.setPresetDraft(id, event.target.value)}
        />
      </label>
      <div className={styles['actions']}>
        <button
          type="button"
          className={styles['primary']}
          disabled={busy || liveText.trim() === '' || workspaceStamp === null}
          onClick={() => void save(false)}
        >
          {t('presets.save')}
        </button>
        <button
          type="button"
          disabled={busy || !overridden || workspaceStamp === null}
          onClick={() => void restore(false)}
        >
          {t('presets.restore')}
        </button>
        <button type="button" onClick={startNewSession}>
          {t('presets.useInNewSession')}
        </button>
      </div>
      {overridden && <p className={styles['hint']}>{t('presets.restoreLayerHint', { path: diskPath })}</p>}
      {notice !== null && (
        <p className={styles['notice']} role="status">
          {notice}
          <button type="button" onClick={startNewSession}>
            {t('presets.newSession')}
          </button>
        </p>
      )}
      <p className={styles['hint']}>{t('presets.scope')}</p>
    </div>
  )
}
