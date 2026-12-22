import { useEffect, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { GatewayRequestError } from '../gateway/types.ts'
import type { WorkspaceStamp } from '../gateway/types.ts'
import type { IsolatedDraft } from '../state/appStore.ts'
import { t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { basename } from '../lib/files.ts'
import { useConfirm } from '../ui/Confirm.tsx'
import styles from './DraftRecovery.module.css'

/**
 * Application-level bar shown when another window or stale operation isolated dirty drafts
 * from a previous workspace. Remains accessible regardless of which side panel is active.
 */
export function DraftRecovery() {
  useLocale()
  const { isolatedDrafts, workspaceStamp, discardIsolatedDraft, saveIsolatedDraftAs, switchBackToDraftWorkspace, toast } = useApp()
  const confirm = useConfirm()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [savingTarget, setSavingTarget] = useState<{ id: string; stamp: WorkspaceStamp } | null>(null)
  const [savePath, setSavePath] = useState('')

  // Close an open save-as form if the target workspace changed underneath.
  useEffect(() => {
    setSavingTarget(current => {
      if (current === null || workspaceStamp === null) return null
      if (
        current.stamp.workspaceId === workspaceStamp.workspaceId &&
        current.stamp.workspaceEpoch === workspaceStamp.workspaceEpoch &&
        current.stamp.backendInstanceId === workspaceStamp.backendInstanceId
      ) {
        return current
      }
      return null
    })
  }, [workspaceStamp])

  if (isolatedDrafts.length === 0) return null

  const startSaveAs = (draft: IsolatedDraft): void => {
    if (workspaceStamp === null) return
    setSavingTarget({ id: draft.id, stamp: workspaceStamp })
    setSavePath(draft.path)
  }

  const commitSaveAs = async (draft: IsolatedDraft): Promise<void> => {
    const trimmed = savePath.trim()
    if (trimmed === '' || busyId !== null || savingTarget === null || savingTarget.id !== draft.id) return
    setBusyId(draft.id)
    try {
      await saveIsolatedDraftAs(draft.id, trimmed, savingTarget.stamp)
      setSavingTarget(null)
    } catch (error) {
      if (error instanceof GatewayRequestError && error.code === 'exists') {
        toast(t('error.exists'), 'warning')
      } else {
        toast(describeError(error), 'error')
      }
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section className={styles['banner']} role="region" aria-label={t('workspace.drafts.title', { n: isolatedDrafts.length })} data-testid="draft-recovery">
      <div className={styles['header']}>
        <strong>{t('workspace.drafts.title', { n: isolatedDrafts.length })}</strong>
        <span className={styles['subtitle']}>{t('workspace.drafts.subtitle')}</span>
      </div>
      <ul className={styles['list']}>
        {isolatedDrafts.map(draft => {
          const busy = busyId === draft.id
          return (
            <li key={draft.id} className={styles['item']}>
              <div className={styles['meta']}>
                <span className={styles['name']}>{basename(draft.path)}</span>
                <span className={styles['origin']}>
                  {draft.workspaceName} ({draft.path})
                </span>
              </div>
              {savingTarget?.id === draft.id ? (
                <form
                  className={styles['saveForm']}
                  onSubmit={event => {
                    event.preventDefault()
                    void commitSaveAs(draft)
                  }}
                >
                  <input
                    className={styles['saveInput']}
                    value={savePath}
                    autoFocus
                    placeholder={t('ws2.drafts.placeholder')}
                    aria-label={t('workspace.drafts.promptName')}
                    disabled={busy}
                    onKeyDown={event => {
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        setSavingTarget(null)
                      }
                    }}
                    onChange={event => setSavePath(event.target.value)}
                  />
                  <button type="submit" className={styles['btnPrimary']} disabled={busy || savePath.trim() === ''}>
                    {t('editor.keys.save')}
                  </button>
                  <button type="button" className={styles['btn']} disabled={busy} onClick={() => setSavingTarget(null)}>
                    {t('common.cancel')}
                  </button>
                </form>
              ) : (
                <div className={styles['actions']}>
                  <button type="button" className={styles['btn']} disabled={busy || workspaceStamp === null} onClick={() => startSaveAs(draft)}>
                    {t('workspace.drafts.saveAs')}
                  </button>
                  <button
                    type="button"
                    className={styles['btn']}
                    disabled={busy || workspaceStamp === null}
                    onClick={() => {
                      setBusyId(draft.id)
                      void switchBackToDraftWorkspace(draft.id)
                        .catch((error: unknown) => toast(describeError(error), 'error'))
                        .finally(() => setBusyId(null))
                    }}
                  >
                    {t('workspace.drafts.switchBack')}
                  </button>
                  <button
                    type="button"
                    className={styles['btnDanger']}
                    disabled={busy}
                    onClick={() => {
                      void confirm({
                        title: t('ws2.drafts.discardTitle', { name: basename(draft.path) }),
                        message: t('ws2.drafts.discardMessage'),
                        confirmLabel: t('ws2.drafts.discardConfirm'),
                        danger: true,
                      }).then(choice => {
                        if (choice === 'confirm') discardIsolatedDraft(draft.id)
                      })
                    }}
                  >
                    {t('workspace.drafts.discard')}
                  </button>
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
