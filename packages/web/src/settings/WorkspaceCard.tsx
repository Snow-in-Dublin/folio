import { useEffect, useMemo, useState } from 'react'
import type { StartupMode } from '@folio/protocol'
import { COMPLETION_CUSTOM_TOKENS_MAX, COMPLETION_CUSTOM_TOKENS_MIN } from '@folio/shared'
import { useApp } from '../app/AppContext.tsx'
import { setLocale, t, useLocale } from '../i18n/index.ts'
import type { Locale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { Button } from '../ui/Button.tsx'
import { Input } from '../ui/Input.tsx'
import { Select } from '../ui/Select.tsx'
import { Switch } from '../ui/Switch.tsx'
import styles from './SettingsView.module.css'

/** User-scope interface language, startup mode, video conversation follow toggle, autosave, and Whisper ASR API config. */
export function WorkspaceCard({ selected }: { selected: boolean }) {
  const { client, toast, setVideoChatAutoSwitch, setAutoSaveMode, completionSettings, updateCompletionSettings } = useApp()
  const locale = useLocale()
  const languageOptions = useMemo(
    () => [
      { value: 'zh-CN', label: t('settings.workspace.languageZh') },
      { value: 'en-US', label: t('settings.workspace.languageEn') },
    ],
    [locale],
  )
  const startupOptions = useMemo(
    () => [
      { value: 'resume', label: t('settings.workspace.startupResume') },
      { value: 'home', label: t('settings.workspace.startupHome') },
    ],
    [locale],
  )
  const autosaveOptions = useMemo(
    () => [
      { value: '1s', label: t('settings.workspace.autosave1s') },
      { value: '3s', label: t('settings.workspace.autosave3s') },
      { value: 'blur', label: t('settings.workspace.autosaveBlur') },
      { value: 'off', label: t('settings.workspace.autosaveOff') },
    ],
    [locale],
  )
  const [startupMode, setStartupMode] = useState<StartupMode>('resume')
  const [autoSwitchVideoChat, setAutoSwitchVideoChat] = useState(true)
  const [autoSave, setAutoSave] = useState<'1s' | '3s' | 'blur' | 'off'>('1s')
  const [asrBaseUrl, setAsrBaseUrl] = useState('')
  const [asrApiKey, setAsrApiKey] = useState('')
  const [asrKeyConfigured, setAsrKeyConfigured] = useState(false)
  const [asrModel, setAsrModel] = useState('whisper-1')
  const [asrLanguage, setAsrLanguage] = useState('')
  const [savingAsr, setSavingAsr] = useState(false)
  const [customTokensDraft, setCustomTokensDraft] = useState(() => String(completionSettings.customMaxTokens ?? 384))

  useEffect(() => {
    setCustomTokensDraft(String(completionSettings.customMaxTokens ?? 384))
  }, [completionSettings.customMaxTokens])

  const commitCustomTokens = (raw: string): void => {
    const parsed = Number(raw)
    const clamped = Number.isFinite(parsed)
      ? Math.max(COMPLETION_CUSTOM_TOKENS_MIN, Math.min(COMPLETION_CUSTOM_TOKENS_MAX, Math.round(parsed)))
      : (completionSettings.customMaxTokens ?? 384)
    setCustomTokensDraft(String(clamped))
    if (clamped !== completionSettings.customMaxTokens) {
      updateCompletionSettings({ customMaxTokens: clamped })
    }
  }

  useEffect(() => {
    void client.request('settings/get', {}).then(
      view => {
        setStartupMode(view.user.startup?.mode === 'home' ? 'home' : 'resume')
        setAutoSwitchVideoChat(view.user.videoChat?.autoSwitch !== false)
        setAutoSave(view.user.editor?.autoSave ?? '1s')
        setAsrBaseUrl(view.user.asr?.baseUrl ?? '')
        setAsrApiKey('')
        setAsrKeyConfigured(view.asrApiKeyConfigured === true)
        setAsrModel(view.user.asr?.model ?? 'whisper-1')
        setAsrLanguage(view.user.asr?.language ?? '')
      },
      () => undefined,
    )
  }, [client])

  const changeStartup = (next: StartupMode): void => {
    const prev = startupMode
    setStartupMode(next)
    void client.request('settings/set', { scope: 'user', patch: { startup: { mode: next } } }).catch((error: unknown) => {
      setStartupMode(prev)
      toast(describeError(error), 'error')
    })
  }

  const toggleAutoSwitch = (): void => {
    const next = !autoSwitchVideoChat
    setAutoSwitchVideoChat(next)
    setVideoChatAutoSwitch(next)
    void client.request('settings/set', { scope: 'user', patch: { videoChat: { autoSwitch: next } } }).catch((error: unknown) => {
      setAutoSwitchVideoChat(!next)
      setVideoChatAutoSwitch(!next)
      toast(describeError(error), 'error')
    })
  }

  const changeAutoSave = (next: '1s' | '3s' | 'blur' | 'off'): void => {
    const prev = autoSave
    setAutoSave(next)
    setAutoSaveMode(next)
    void client.request('settings/set', { scope: 'user', patch: { editor: { autoSave: next } } }).catch((error: unknown) => {
      setAutoSave(prev)
      setAutoSaveMode(prev)
      toast(describeError(error), 'error')
    })
  }

  return (
    <section id="settings-workspace" className={styles['sectionPage']} data-selected={selected} aria-labelledby="settings-workspace-title">
      <header className={styles['sectionHeader']}>
        <div>
          <h2 id="settings-workspace-title" className={styles['sectionTitle']}>
            {t('settings.section.workspace')}
          </h2>
          <p className={styles['sectionSubtitle']}>{t('settings.workspace.subtitleFull')}</p>
        </div>
      </header>
      <div className={styles['flatForm']}>
        <div className={styles['dividerRow']}>
          <div className={styles['rowMeta']}>
            <span className={styles['metaTitle']}>{t('settings.workspace.language')}</span>
            <span className={styles['metaSub']}>{t('settings.workspace.languageHint')}</span>
          </div>
          <div className={styles['rowControl']}>
            <Select
              variant="field"
              ariaLabel={t('settings.workspace.language')}
              testId="interface-language-select"
              value={locale}
              options={languageOptions}
              onChange={v => setLocale((v === 'en-US' ? 'en-US' : 'zh-CN') as Locale)}
            />
          </div>
        </div>
        <div className={styles['dividerRow']}>
          <div className={styles['rowMeta']}>
            <span className={styles['metaTitle']}>{t('settings.workspace.startup')}</span>
            <span className={styles['metaSub']}>{t('settings.workspace.startupHint')}</span>
          </div>
          <div className={styles['rowControl']}>
            <Select
              variant="field"
              ariaLabel={t('settings.workspace.startup')}
              testId="startup-mode-select"
              value={startupMode}
              options={startupOptions}
              onChange={v => changeStartup(v === 'home' ? 'home' : 'resume')}
            />
          </div>
        </div>
        <div className={styles['dividerRow']}>
          <div className={styles['rowMeta']}>
            <span className={styles['metaTitle']}>{t('settings.workspace.videoChat')}</span>
            <span className={styles['metaSub']}>{t('settings.workspace.videoChatHint')}</span>
          </div>
          <div className={styles['rowControl']}>
            <label className={styles['toggleLabel']}>
              <Switch
                checked={autoSwitchVideoChat}
                testId="video-chat-auto-switch"
                onCheckedChange={() => toggleAutoSwitch()}
              />
              <span>{t('settings.workspace.videoChatAuto')}</span>
            </label>
          </div>
        </div>
        <div className={styles['dividerRow']}>
          <div className={styles['rowMeta']}>
            <span className={styles['metaTitle']}>{t('settings.workspace.autosave')}</span>
            <span className={styles['metaSub']}>{t('settings.workspace.autosaveHint')}</span>
          </div>
          <div className={styles['rowControl']}>
              <Select
                variant="field"
                ariaLabel={t('settings.workspace.autosave')}
                testId="editor-autosave-select"
                value={autoSave}
                options={autosaveOptions}
                onChange={v => changeAutoSave((v === '3s' || v === 'blur' || v === 'off') ? v : '1s')}
              />
          </div>
        </div>
        <div className={styles['dividerRow']}>
          <div className={styles['rowMeta']}>
            <span className={styles['metaTitle']}>{t('settings.workspace.completion')}</span>
            <span className={styles['metaSub']}>{t('settings.workspace.completionHint')}</span>
          </div>
          <div className={styles['rowControl']}>
            <div className={styles['verifyCol']}>
              <label className={styles['toggleLabel']}>
                <Switch
                  checked={completionSettings.enabled}
                  testId="settings-completion-enabled"
                  onCheckedChange={checked => updateCompletionSettings({ enabled: checked })}
                />
                <span>{t('settings.workspace.completionEnable')}</span>
              </label>
              <Select
                variant="field"
                ariaLabel={t('completion.triggerMode')}
                testId="settings-completion-mode"
                value={completionSettings.mode}
                options={[
                  { value: 'manual', label: t('settings.workspace.completionModeManual') },
                  { value: 'auto', label: t('settings.workspace.completionModeAuto') },
                ]}
                onChange={v => updateCompletionSettings({ mode: v === 'auto' ? 'auto' : 'manual' })}
              />
              <Select
                variant="field"
                ariaLabel={t('completion.scope')}
                testId="settings-completion-scope"
                value={completionSettings.scope}
                options={[
                  { value: 'note', label: t('completion.scope.note') },
                  { value: 'study', label: t('completion.scope.studyDefault') },
                  { value: 'linked', label: t('completion.scope.linked') },
                  { value: 'workspace', label: t('completion.scope.workspace') },
                ]}
                onChange={v =>
                  updateCompletionSettings({
                    scope: v === 'note' || v === 'linked' || v === 'workspace' ? v : 'study',
                  })
                }
              />
              <div className={styles['inlineRow']}>
                <Select
                  variant="field"
                  ariaLabel={t('settings.workspace.completionLength')}
                  testId="settings-completion-length"
                  value={completionSettings.length}
                  options={[
                    { value: 'short', label: t('settings.workspace.completionLengthShort') },
                    { value: 'medium', label: t('settings.workspace.completionLengthMedium') },
                    { value: 'long', label: t('settings.workspace.completionLengthLong') },
                    { value: 'custom', label: t('settings.workspace.completionLengthCustom') },
                  ]}
                  onChange={v => {
                    const nextLength = v === 'medium' || v === 'long' || v === 'custom' ? v : 'short'
                    updateCompletionSettings({
                      length: nextLength,
                      ...(nextLength === 'custom' && completionSettings.customMaxTokens === undefined
                        ? { customMaxTokens: 384 }
                        : {}),
                    })
                  }}
                />
                <Select
                  variant="field"
                  ariaLabel={t('settings.workspace.completionDebounce')}
                  testId="settings-completion-debounce"
                  value={String(completionSettings.debounceMs)}
                  options={[
                    { value: '250', label: '250ms' },
                    { value: '450', label: t('settings.workspace.completionDebounceDefault') },
                    { value: '700', label: '700ms' },
                    { value: '1000', label: '1000ms' },
                  ]}
                  onChange={v => updateCompletionSettings({ debounceMs: Number(v) || 450 })}
                />
              </div>
              {completionSettings.length === 'custom' && (
                <Input
                  type="number"
                  min={COMPLETION_CUSTOM_TOKENS_MIN}
                  max={COMPLETION_CUSTOM_TOKENS_MAX}
                  step={32}
                  aria-label={t('settings.workspace.completionCustomTokens')}
                  placeholder={t('settings.workspace.completionCustomTokensPlaceholder')}
                  value={customTokensDraft}
                  data-testid="settings-completion-custom-tokens"
                  onChange={e => {
                    const val = e.target.value
                    setCustomTokensDraft(val)
                    const parsed = Number(val)
                    if (
                      val.trim() !== '' &&
                      Number.isFinite(parsed) &&
                      parsed >= COMPLETION_CUSTOM_TOKENS_MIN &&
                      parsed <= COMPLETION_CUSTOM_TOKENS_MAX
                    ) {
                      updateCompletionSettings({ customMaxTokens: Math.round(parsed) })
                    }
                  }}
                  onBlur={e => commitCustomTokens(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') commitCustomTokens(e.currentTarget.value)
                  }}
                />
              )}
              <label className={styles['toggleLabel']}>
                <Switch
                  checked={completionSettings.inMathAndCode}
                  testId="settings-completion-math-code"
                  onCheckedChange={checked => updateCompletionSettings({ inMathAndCode: checked })}
                />
                <span>{t('settings.workspace.completionMathCode')}</span>
              </label>
            </div>
          </div>
        </div>
        <div className={styles['dividerRow']}>
          <div className={styles['rowMeta']}>
            <span className={styles['metaTitle']}>{t('settings.workspace.asr')}</span>
            <span className={styles['metaSub']}>{t('settings.workspace.asrHint')}</span>
          </div>
          <div className={styles['rowControl']}>
            <div className={styles['verifyCol']}>
              <Input
                type="url"
                placeholder={t('settings.workspace.asrBaseUrl')}
                value={asrBaseUrl}
                onChange={e => setAsrBaseUrl(e.target.value)}
                data-testid="asr-base-url"
              />
              <Input
                type="password"
                placeholder={asrKeyConfigured ? t('settings.workspace.asrKeySaved') : t('settings.workspace.asrKeyPlaceholder')}
                value={asrApiKey}
                onChange={e => setAsrApiKey(e.target.value)}
                data-testid="asr-api-key"
              />
              <div className={styles['inlineRow']}>
                <Input
                  type="text"
                  placeholder={t('settings.workspace.asrModel')}
                  value={asrModel}
                  onChange={e => setAsrModel(e.target.value)}
                />
                <Input
                  type="text"
                  placeholder={t('settings.workspace.asrLanguage')}
                  value={asrLanguage}
                  onChange={e => setAsrLanguage(e.target.value)}
                />
              </div>
              <div className={styles['asrActions']}>
                <Button
                  variant="secondary"
                  busy={savingAsr}
                  disabled={savingAsr}
                  onClick={() => {
                    const trimmedKey = asrApiKey.trim()
                    const asrPatch: {
                      baseUrl: string
                      apiKey?: string
                      model: string
                      language: string
                    } = {
                      baseUrl: asrBaseUrl.trim(),
                      model: asrModel.trim() || 'whisper-1',
                      language: asrLanguage.trim(),
                    }
                    if (trimmedKey !== '') asrPatch.apiKey = trimmedKey
                    setSavingAsr(true)
                    void client
                      .request('settings/set', {
                        scope: 'user',
                        patch: {
                          asr: asrPatch,
                        },
                      })
                      .then(
                        view => {
                          setAsrApiKey('')
                          setAsrKeyConfigured(view.asrApiKeyConfigured === true)
                          toast(t('settings.workspace.asrSaved'), 'success')
                        },
                        (error: unknown) => toast(describeError(error), 'error'),
                      )
                      .finally(() => setSavingAsr(false))
                  }}
                >
                  {savingAsr ? t('settings.workspace.asrSaving') : t('settings.workspace.asrSave')}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
