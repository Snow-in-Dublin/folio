import { Icon } from '../ui/Icon.tsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import type { ConversationListRow } from '@folio/protocol'
import { useApp } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { isImeComposing } from '../lib/keyboard.ts'
import { useConfirm } from '../ui/Confirm.tsx'
import { IconButton } from '../ui/IconButton.tsx'
import { StatusBadge } from '../ui/StatusBadge.tsx'
import { AgentPopover } from './AgentPopover.tsx'
import styles from './ConversationHistory.module.css'

export interface ActiveVideoTarget {
  materialId: string
  sourceVersion: string
  lastKnownPath?: string
  bindingRevision?: number | null
}

export interface ConversationHistoryProps {
  activeId: string | null
  draftIds: ReadonlySet<string>
  activeVideo?: ActiveVideoTarget | null
  onSelect(row: ConversationListRow): void
  onDeleted?(id: string): void
  onBack(): void
}

export function ConversationHistory({ activeId, draftIds, activeVideo, onSelect, onDeleted }: ConversationHistoryProps) {
  const { app, client, backend, workspaceStamp, toast } = useApp()
  useLocale()
  const confirm = useConfirm()
  const lastVideo = useStore(app.store, state => state.media.lastVideo)
  const materialsById = useStore(app.store, state => state.media.index.byId)
  const rootRef = useRef<HTMLDivElement>(null)
  const moreRefs = useRef(new Map<string, HTMLButtonElement>())
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'video' | 'ordinary'>('all')
  const [rows, setRows] = useState<ConversationListRow[]>([])
  const [revision, setRevision] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | undefined>()
  const [error, setError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftTitle, setDraftTitle] = useState('')
  const [menuId, setMenuId] = useState<string | null>(null)
  const [mutatingId, setMutatingId] = useState<string | null>(null)
  const reqSeqRef = useRef(0)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const bindingRevRef = useRef(new Map<string, number>())

  const effectiveVideo = useMemo<ActiveVideoTarget | null>(() => {
    if (activeVideo !== undefined) return activeVideo
    if (lastVideo === undefined) return null
    const sourceVersion = lastVideo.sourceVersion ?? materialsById.get(lastVideo.materialId)?.fingerprint
    if (sourceVersion === undefined || sourceVersion === '') return null
    return {
      materialId: lastVideo.materialId,
      sourceVersion,
      lastKnownPath: lastVideo.path,
    }
  }, [activeVideo, lastVideo, materialsById])

  const reload = useCallback(async (q: string, cursor?: string, append = false) => {
    if (workspaceStamp === null) return
    const seq = ++reqSeqRef.current
    try {
      const res = await client.request('conversation/list', {
        ...workspaceStamp,
        requestId: `cl-${seq}-${Date.now()}`,
        q: q.trim(),
        limit: 50,
        ...(cursor === undefined ? {} : { cursor }),
      })
      if (seq !== reqSeqRef.current) return
      for (const row of res.rows) {
        if (row.video !== undefined) bindingRevRef.current.set(row.video.materialId, row.video.revision)
      }
      setRevision(res.revision)
      setRows(prev => (append ? [...prev, ...res.rows] : [...res.rows]))
      setNextCursor(res.nextCursor)
      setError(null)
    } catch (cause) {
      if (seq !== reqSeqRef.current) return
      setError(describeError(cause))
    }
  }, [client, workspaceStamp])

  useEffect(() => () => { reqSeqRef.current += 1 }, [])

  const wsKey = workspaceStamp === null ? '' : `${workspaceStamp.workspaceId}:${workspaceStamp.workspaceEpoch}`
  useEffect(() => {
    bindingRevRef.current.clear()
  }, [wsKey])

  useEffect(() => {
    setEditingId(null)
    void reload(query)
  }, [query, reload])

  useEffect(() => {
    return client.subscribe(msg => {
      if (msg.type === 'conversation/changed') void reload(query)
    })
  }, [client, query, reload])

  useEffect(() => {
    if (editingId !== null) {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    }
  }, [editingId])

  const commitRename = async (row: ConversationListRow) => {
    if (workspaceStamp === null || mutatingId !== null) return
    const title = draftTitle.trim()
    if (title === '') {
      toast(t('agent2.history.emptyTitle'), 'error')
      return
    }
    if (title === row.conversation.title) {
      setEditingId(null)
      return
    }
    setMutatingId(row.conversation.id)
    try {
      await client.request('conversation/update', {
        ...workspaceStamp,
        conversationId: row.conversation.id,
        baseRevision: revision,
        requestId: `cr-${Date.now()}`,
        op: 'rename',
        title,
      })
      setEditingId(null)
      toast(t('agent2.history.renamed'), 'success')
      await reload(query)
    } catch (cause) {
      toast(describeError(cause), 'error')
      await reload(query)
    } finally {
      setMutatingId(null)
    }
  }

  const archiveRow = async (row: ConversationListRow) => {
    if (workspaceStamp === null || mutatingId !== null) return
    const choice = await confirm({
      title: t('agent2.history.archiveTitle', { title: row.conversation.title }),
      message: t('agent2.history.archiveMsg'),
      confirmLabel: t('agent2.history.archive'),
    })
    if (choice !== 'confirm') return
    setMutatingId(row.conversation.id)
    try {
      await client.request('conversation/update', {
        ...workspaceStamp,
        conversationId: row.conversation.id,
        baseRevision: revision,
        requestId: `ca-${Date.now()}`,
        op: 'archive',
      })
      toast(t('agent2.history.archivedToast'), 'success')
      await reload(query)
    } catch (cause) {
      toast(describeError(cause), 'error')
      await reload(query)
    } finally {
      setMutatingId(null)
    }
  }

  const unarchiveRow = async (row: ConversationListRow) => {
    if (workspaceStamp === null || mutatingId !== null) return
    setMutatingId(row.conversation.id)
    try {
      await client.request('conversation/update', {
        ...workspaceStamp,
        conversationId: row.conversation.id,
        baseRevision: revision,
        requestId: `cu-${Date.now()}`,
        op: 'unarchive',
      })
      toast(t('agent2.history.unarchivedToast'), 'success')
      await reload(query)
    } catch (cause) {
      toast(describeError(cause), 'error')
      await reload(query)
    } finally {
      setMutatingId(null)
    }
  }

  const bindVideo = async (row: ConversationListRow) => {
    if (workspaceStamp === null || effectiveVideo === null || mutatingId !== null) return
    const currentRowRev = rows.find(r => r.video?.materialId === effectiveVideo.materialId)?.video?.revision
    const expectedBindingRevision =
      effectiveVideo.bindingRevision !== undefined
        ? effectiveVideo.bindingRevision
        : currentRowRev ?? bindingRevRef.current.get(effectiveVideo.materialId) ?? null
    setMutatingId(row.conversation.id)
    try {
      await client.request('conversation/update', {
        ...workspaceStamp,
        conversationId: row.conversation.id,
        baseRevision: revision,
        requestId: `cb-${Date.now()}`,
        op: 'bind',
        materialId: effectiveVideo.materialId,
        sourceVersion: effectiveVideo.sourceVersion,
        ...(effectiveVideo.lastKnownPath === undefined ? {} : { lastKnownPath: effectiveVideo.lastKnownPath }),
        expectedBindingRevision,
      })
      toast(t('agent2.history.boundVideoToast'), 'success')
      await reload(query)
    } catch (cause) {
      toast(describeError(cause), 'error')
      await reload(query)
    } finally {
      setMutatingId(null)
    }
  }

  const deleteDisabledReason = useCallback((row: ConversationListRow): string | null => {
    if (row.conversation.sessionId === undefined) return null
    if (backend?.status !== 'running') return t('agent2.history.deleteDisabledOffline')
    const curDriver = backend.driverId === 'agy' ? 'agy' : 'codex'
    if (row.conversation.driverId !== curDriver) {
      return t('agent2.history.deleteDisabledDriver', { driver: row.conversation.driverId })
    }
    if (backend.features.acpRaw?.deleteSession !== true) {
      return t('agent2.history.deleteDisabledUnsupported')
    }
    return null
  }, [backend])

  const forgetLocal = async (row: ConversationListRow) => {
    if (workspaceStamp === null || mutatingId !== null) return
    const choice = await confirm({
      title: t('agent2.history.forgetTitle', { title: row.conversation.title }),
      message: t('agent2.history.forgetMsg'),
      confirmLabel: t('agent2.history.forgetLocal'),
    })
    if (choice !== 'confirm') return
    setMutatingId(row.conversation.id)
    try {
      await client.request('conversation/update', {
        ...workspaceStamp,
        conversationId: row.conversation.id,
        baseRevision: revision,
        requestId: `cf-${Date.now()}`,
        op: 'forgetLocal',
      })
      toast(t('agent2.history.forgotToast'), 'success')
      onDeleted?.(row.conversation.id)
      await reload(query)
    } catch (cause) {
      toast(describeError(cause), 'error')
      await reload(query)
    } finally {
      setMutatingId(null)
    }
  }

  const deleteRow = async (row: ConversationListRow) => {
    if (workspaceStamp === null || mutatingId !== null) return
    const disabledReason = deleteDisabledReason(row)
    if (disabledReason !== null) return
    const hasBackendSession = row.conversation.sessionId !== undefined
    const choice = await confirm({
      title: t('agent2.history.deleteTitle', { title: row.conversation.title }),
      message: hasBackendSession ? t('agent2.history.deleteMsg') : t('agent2.history.deleteMsgLocalOnly'),
      confirmLabel: t('agent2.history.delete'),
      danger: true,
    })
    if (choice !== 'confirm') return
    setMutatingId(row.conversation.id)
    try {
      await client.request('conversation/update', {
        ...workspaceStamp,
        conversationId: row.conversation.id,
        baseRevision: revision,
        requestId: `cd-${Date.now()}`,
        op: 'delete',
      })
      toast(t('agent2.history.deletedToast'), 'success')
      onDeleted?.(row.conversation.id)
      await reload(query)
    } catch (cause) {
      toast(describeError(cause), 'error')
      await reload(query)
    } finally {
      setMutatingId(null)
    }
  }

  const visibleRows = useMemo(() => {
    return rows.filter(r => {
      if (filter === 'video') return r.video !== undefined
      if (filter === 'ordinary') return r.video === undefined
      return true
    })
  }, [rows, filter])

  const menuRow = menuId !== null ? rows.find(r => r.conversation.id === menuId) : undefined
  const menuAnchorRef = useMemo(() => ({ current: menuId ? moreRefs.current.get(menuId) ?? null : null }), [menuId])

  return (
    <div ref={rootRef} className={styles['root']} data-testid="conversation-history">
      <div className={styles['top']}>
        <div className={styles['searchWrap']}>
          <Icon name="search" size="xs" className={styles['searchIcon']} />
          <input
            type="search"
            className={styles['search']}
            aria-label={t('agent2.history.searchPlaceholder')}
            placeholder={t('agent2.history.searchPlaceholder')}
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
        </div>
        <div className={styles['seg']} role="group" aria-label={t('agent2.history.filterAria')}>
          <button type="button" className={styles['segBtn']} data-active={filter === 'all'} onClick={() => setFilter('all')}>
            {t('agent2.history.filterAll')}
          </button>
          <button type="button" className={styles['segBtn']} data-active={filter === 'video'} onClick={() => setFilter('video')}>
            {t('agent2.history.filterVideo')}
          </button>
          <button type="button" className={styles['segBtn']} data-active={filter === 'ordinary'} onClick={() => setFilter('ordinary')}>
            {t('agent2.history.filterOrdinary')}
          </button>
        </div>
      </div>
      {error !== null && <p role="alert" className={styles['error']}>{error}</p>}
      <div className={styles['list']}>
        {visibleRows.map(row => {
          const isCurrent = row.conversation.id === activeId
          const hasDraft = draftIds.has(row.conversation.id)
          const isArchived = row.conversation.state === 'archived'
          const isEditing = editingId === row.conversation.id
          const busyRow = mutatingId === row.conversation.id

          if (isEditing) {
            return (
              <div key={row.conversation.id} className={styles['row']} data-active={isCurrent || undefined}>
                <div className={styles['editRow']}>
                  <input
                    ref={renameInputRef}
                    type="text"
                    className={styles['renameInput']}
                    aria-label={t('agent2.history.renameAria')}
                    value={draftTitle}
                    maxLength={200}
                    disabled={busyRow}
                    onChange={e => setDraftTitle(e.target.value)}
                    onKeyDown={e => {
                      if (isImeComposing(e)) return
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        void commitRename(row)
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        setEditingId(null)
                      }
                    }}
                  />
                  <IconButton label={t('agent2.history.saveRename')} disabled={busyRow} icon={<Icon name="check" size="xs" />} onClick={() => void commitRename(row)} />
                  <IconButton label={t('agent2.history.cancelRename')} disabled={busyRow} icon={<Icon name="close" size="xs" />} onClick={() => setEditingId(null)} />
                </div>
              </div>
            )
          }

          return (
            <div
              key={row.conversation.id}
              className={styles['row']}
              data-active={isCurrent || undefined}
              data-archived={isArchived || undefined}
            >
              <button type="button" className={styles['selectBtn']} onClick={() => onSelect(row)}>
                {row.video ? (
                  <Icon name="file-video" size="xs" className={styles['rowIcon']} />
                ) : (
                  <Icon name="chat" size="xs" className={styles['rowIcon']} />
                )}
                <span className={styles['rowText']}>
                  <span className={styles['rowTitle']} data-active={isCurrent || undefined}>
                    <span className={styles['rowTitleText']}>{row.conversation.title}</span>
                    {isArchived && <StatusBadge tone="neutral">{t('agent2.history.archivedBadge')}</StatusBadge>}
                  </span>
                  <small className={styles['rowSub']}>
                    {row.video ? t('agent2.history.videoMainSub', { path: row.video.lastKnownPath }) : t('agent2.history.ordinarySub')}
                    {hasDraft ? t('agent2.history.hasDraftSuffix') : ''}
                    {row.conversation.state === 'needs_attention' ? t('agent2.history.needsAttentionSuffix') : ''}
                  </small>
                </span>
              </button>
              <button
                ref={el => {
                  if (el) moreRefs.current.set(row.conversation.id, el)
                  else moreRefs.current.delete(row.conversation.id)
                }}
                type="button"
                className={styles['moreBtn']}
                data-open={menuId === row.conversation.id || undefined}
                aria-label={t('agent2.history.moreAria', { title: row.conversation.title })}
                disabled={busyRow}
                onClick={e => {
                  e.stopPropagation()
                  setMenuId(cur => (cur === row.conversation.id ? null : row.conversation.id))
                }}
              >
                <Icon name="more" size="xs" />
              </button>
            </div>
          )
        })}
        {visibleRows.length === 0 && error === null && (
          <p className={styles['empty']}>{t('agent2.history.empty')}</p>
        )}
        {nextCursor !== undefined && (
          <button type="button" className={styles['loadMore']} onClick={() => void reload(query, nextCursor, true)}>
            {t('agent2.history.loadMore')}
          </button>
        )}
      </div>

      <AgentPopover
        open={menuRow !== undefined}
        anchorRef={menuAnchorRef}
        boundaryRef={rootRef}
        width={172}
        align="end"
        side="auto"
        ariaLabel={t('agent2.history.menuAria')}
        onClose={() => setMenuId(null)}
      >
        {menuRow !== undefined && (() => {
          const isArchived = menuRow.conversation.state === 'archived'
          const isBoundToCurrent =
            effectiveVideo !== null &&
            menuRow.video?.materialId === effectiveVideo.materialId &&
            menuRow.video.state === 'bound'
          return (
            <>
              {effectiveVideo !== null && !isBoundToCurrent && !isArchived && (
                <button
                  type="button"
                  className={styles['menuItem']}
                  onClick={() => {
                    setMenuId(null)
                    void bindVideo(menuRow)
                  }}
                >
                  <Icon name="file-video" size="xs" />
                  <span>{t('agent2.history.bindToVideo')}</span>
                </button>
              )}
              <button
                type="button"
                className={styles['menuItem']}
                onClick={() => {
                  setMenuId(null)
                  setDraftTitle(menuRow.conversation.title)
                  setEditingId(menuRow.conversation.id)
                }}
              >
                <Icon name="edit" size="xs" />
                <span>{t('agent2.history.rename')}</span>
              </button>
              {isArchived ? (
                <button
                  type="button"
                  className={styles['menuItem']}
                  onClick={() => {
                    setMenuId(null)
                    void unarchiveRow(menuRow)
                  }}
                >
                  <Icon name="archive" size="xs" />
                  <span>{t('agent2.history.unarchive')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className={styles['menuItem']}
                  onClick={() => {
                    setMenuId(null)
                    void archiveRow(menuRow)
                  }}
                >
                  <Icon name="archive" size="xs" />
                  <span>{t('agent2.history.archive')}</span>
                </button>
              )}
              <div className={styles['menuDiv']} />
              <button
                type="button"
                className={styles['menuItem']}
                onClick={() => {
                  setMenuId(null)
                  void forgetLocal(menuRow)
                }}
              >
                <Icon name="close" size="xs" />
                <span>{t('agent2.history.forgetLocal')}</span>
              </button>
              {(() => {
                const disabledReason = deleteDisabledReason(menuRow)
                return (
                  <button
                    type="button"
                    className={styles['menuItem']}
                    data-danger="true"
                    disabled={disabledReason !== null}
                    title={disabledReason ?? undefined}
                    onClick={() => {
                      setMenuId(null)
                      void deleteRow(menuRow)
                    }}
                  >
                    <Icon name="trash" size="xs" />
                    <span>{t('agent2.history.delete')}</span>
                  </button>
                )
              })()}
            </>
          )
        })()}
      </AgentPopover>
    </div>
  )
}
