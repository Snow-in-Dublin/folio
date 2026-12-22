import { DEFAULT_TOOL_POLICY } from '@folio/protocol'
import type { ToolAction, ToolPolicy } from '@folio/protocol'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { Icon } from '../ui/Icon.tsx'
import { SearchInput } from '../ui/SearchInput.tsx'
import { SegmentedControl } from '../ui/SegmentedControl.tsx'
import type { SegmentOption } from '../ui/SegmentedControl.tsx'
import { SettingsCard } from './SettingsView.tsx'
import styles from './SettingsView.module.css'

function actionLabel(action: ToolAction): string {
  return t(`approval.${action}` as MessageKey)
}

const TOOL_DESCRIPTIONS: Record<string, MessageKey> = {
  folio_reader_state: 'tool.desc.folio_reader_state',
  folio_material_list: 'tool.desc.folio_material_list',
  folio_material_search: 'tool.desc.folio_material_search',
  folio_material_read: 'tool.desc.folio_material_read',
  folio_capture_frame: 'tool.desc.folio_capture_frame',
  folio_render_page: 'tool.desc.folio_render_page',
  read: 'tool.desc.read',
  glob: 'tool.desc.glob',
  grep: 'tool.desc.grep',
  write: 'tool.desc.write',
  edit: 'tool.desc.edit',
  bash: 'tool.desc.bash',
}

const TOOL_LABEL_KEYS: Record<string, MessageKey> = {
  folio_reader_state: 'set2.tool.folio_reader_state',
  folio_material_list: 'set2.tool.folio_material_list',
  folio_material_search: 'set2.tool.folio_material_search',
  folio_material_read: 'set2.tool.folio_material_read',
  folio_capture_frame: 'set2.tool.folio_capture_frame',
  folio_note_read: 'set2.tool.folio_note_read',
  folio_note_search: 'set2.tool.folio_note_search',
  folio_book_read: 'set2.tool.folio_book_read',
  folio_propose_note_edit: 'set2.tool.folio_propose_note_edit',
  folio_render_page: 'set2.tool.folio_render_page',
  working_directory: 'set2.tool.working_directory',
  list_mcp_resources: 'set2.tool.list_mcp_resources',
  list_mcp_resource_templates: 'set2.tool.list_mcp_resource_templates',
  read_mcp_resource: 'set2.tool.read_mcp_resource',
}

const UNREGISTERED_TOOLS = new Set(['folio_render_page'])

const ACTION_OPTIONS: readonly SegmentOption<ToolAction>[] = [
  { value: 'allow', label: 'approval.allow', tone: 'success' },
  { value: 'ask', label: 'approval.ask', tone: 'warning' },
  { value: 'deny', label: 'approval.deny', tone: 'danger' },
]

/** Roving-tabindex radiogroup: single Tab stop per row, ArrowLeft/ArrowRight switches and focuses. */
export function PolicySegments({ tool, action, onChange, busy }: { tool: string; action: ToolAction; onChange: (next: ToolAction) => void; busy: boolean }) {
  const locale = useLocale()
  const options = useMemo(
    () => ACTION_OPTIONS.map(option => ({ ...option, label: t(option.label as MessageKey) })),
    [locale],
  )
  return (
    <SegmentedControl
      ariaLabel={t('approval.groupLabel', { tool })}
      options={options}
      value={action}
      disabled={busy}
      onChange={onChange}
    />
  )
}

type RowSaveState = 'saving' | 'saved' | 'rollback'

export function ApprovalCard({ selected }: { selected: boolean }) {
  const locale = useLocale()
  const { client, toast, connection } = useApp()
  const [policy, setPolicy] = useState<ToolPolicy>({ ...DEFAULT_TOOL_POLICY })
  const [userPolicy, setUserPolicy] = useState<Partial<ToolPolicy>>({})
  const [rowState, setRowState] = useState<Record<string, RowSaveState>>({})
  const [query, setQuery] = useState('')
  const toastRef = useRef(toast)
  toastRef.current = toast

  useEffect(() => {
    let cancelled = false
    void client.request('settings/get', {}).then(
      view => {
        if (cancelled) return
        setPolicy({ ...DEFAULT_TOOL_POLICY, ...view.effective.toolPolicy })
        setUserPolicy(view.user.toolPolicy ?? {})
      },
      (error: unknown) => {
        if (!cancelled) toastRef.current(describeError(error), 'error')
      },
    )
    return () => {
      cancelled = true
    }
  }, [client, connection])

  const choose = (tool: string, action: ToolAction): void => {
    const previous = policy[tool]
    const previousUser = userPolicy[tool]
    setPolicy(current => ({ ...current, [tool]: action }))
    setUserPolicy(current => ({ ...current, [tool]: action }))
    setRowState(current => ({ ...current, [tool]: 'saving' }))
    void client.request('settings/set', { scope: 'user', patch: { toolPolicy: { [tool]: action } } }).then(
      view => {
        setPolicy({ ...DEFAULT_TOOL_POLICY, ...view.effective.toolPolicy })
        setUserPolicy(view.user.toolPolicy ?? {})
        setRowState(current => ({ ...current, [tool]: 'saved' }))
      },
      (error: unknown) => {
        setPolicy(current => ({ ...current, [tool]: previous ?? 'ask' }))
        setUserPolicy(current => ({ ...current, [tool]: previousUser }))
        setRowState(current => ({ ...current, [tool]: 'rollback' }))
        toast(describeError(error), 'error')
      },
    )
  }

  const tools = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return Object.entries(DEFAULT_TOOL_POLICY).filter(([name]) => {
      if (name === '*' || name.startsWith('mcp__folio__') || UNREGISTERED_TOOLS.has(name)) return false
      if (needle === '') return true
      const label = TOOL_LABEL_KEYS[name] === undefined ? '' : t(TOOL_LABEL_KEYS[name]).toLowerCase()
      const desc = TOOL_DESCRIPTIONS[name] === undefined ? '' : t(TOOL_DESCRIPTIONS[name]).toLowerCase()
      return name.toLowerCase().includes(needle) || desc.includes(needle) || label.includes(needle)
    })
  }, [locale, query])

  const workbench = tools.filter(([name]) => name.startsWith('folio_'))
  const backend = tools.filter(([name]) => !name.startsWith('folio_'))

  const group = (title: MessageKey, entries: [string, ToolAction][]) => {
    if (entries.length === 0) return null
    return (
      <div className={styles['toolGroup']}>
        <h3 className={styles['toolGroupTitle']}>
          <Icon name="tool" size="xs" />
          {t(title)}
        </h3>
        {entries.map(([name, fallback]) => {
          const eff = policy[name] ?? fallback
          const aliasName = name.startsWith('folio_') ? `mcp__folio__${name}` : undefined
          const aliasAction = aliasName !== undefined ? policy[aliasName] : undefined
          const aliasMismatch = aliasAction !== undefined && aliasAction !== eff
          const unregistered = UNREGISTERED_TOOLS.has(name)
          const usr = userPolicy[name]
          const tightened = usr !== undefined && usr !== eff
          const st = rowState[name]
          const desc =
            TOOL_LABEL_KEYS[name] !== undefined
              ? t(TOOL_LABEL_KEYS[name])
              : TOOL_DESCRIPTIONS[name] === undefined
                ? name
                : t(TOOL_DESCRIPTIONS[name])
          return (
            <div key={name} className={styles['toolRow']} title={aliasName ? `${name} (${aliasName})` : name}>
              <span className={styles['toolDesc']}>{desc}</span>
              <div className={styles['toolControl']}>
                <PolicySegments tool={name} action={eff} busy={st === 'saving' || unregistered} onChange={next => choose(name, next)} />
                {st !== undefined && (
                  <span className={styles['rowSaveState']} data-state={st} role="status">
                    {t(`settings.approval.${st}` as MessageKey)}
                  </span>
                )}
              </div>
              {aliasMismatch && aliasName !== undefined && (
                <p className={styles['toolOverride']} role="status">
                  {t('set2.approval.aliasMismatch', {
                    name,
                    effective: actionLabel(eff),
                    alias: aliasName,
                    aliasAction: actionLabel(aliasAction),
                  })}
                </p>
              )}
              {tightened && (
                <p className={styles['toolOverride']}>
                  {t('settings.effective.workspaceTightened', { user: actionLabel(usr), effective: actionLabel(eff) })}
                </p>
              )}
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <SettingsCard id="settings-approval" title={t('settings.section.approval')} subtitle={t('set2.approval.subtitle')} selected={selected}>
      <SearchInput
        value={query}
        onChange={setQuery}
        placeholder={t('settings.approval.searchPlaceholder')}
        ariaLabel={t('settings.approval.searchPlaceholder')}
      />
      {tools.length === 0 ? (
        <p className={styles['hint']}>{t('settings.approval.noMatch')}</p>
      ) : (
        <>
          {group('approval.group.folio', workbench)}
          {group('approval.group.backend', backend)}
        </>
      )}
    </SettingsCard>
  )
}
