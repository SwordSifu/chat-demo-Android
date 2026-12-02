import clsx from 'clsx'
import { clearWebViewCache, isAndroid, isSaveCancelled, saveBlob } from '../../platform/android.js'
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { clearDiagnostics, diagnosticArchive, diagnosticsEnabled, setDiagnosticLogging, subscribeDiagnostics } from '../../services/diagnostics.js'
import {
  IconDarkOutline16,
  IconDataOutline16,
  IconDownloadOutline16,
  IconFollowsystemOutline16,
  IconLightOutline16,
  IconLoadingOutline16,
  IconSettingsOutline16,
  IconUploadOutline14,
} from '../base/icons.js'
import {
  appendHistory,
  BackupError,
  clearHistory,
  exportHistory,
  importHistory,
  previewHistory,
  type HistoryPreview,
  type ImportProgress,
} from '../../services/chat/backup.js'
import { useIsMobile } from '../../app/viewport.js'
import { clearInactiveSessionCache, selectSession, useChatStore } from '../../services/chat/store.js'
import { regionCodes, getRegionName, provinces } from '../../services/location.js'
import {
  isChineseBrowser,
  setLocale,
  setLocation,
  setSafetyCheck,
  setThemePreference,
  setTtsVoice,
  useSettings,
  type ThemePreference,
} from '../../services/settings.js'
import { useTranslate, type TranslationKey, type TranslationMessage } from '../../i18n/index.js'
import { formatDate } from '../../utils/format.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { showToast } from '../base/toastState.js'
import { AccountSettings } from './AccountSettings.js'
import { ApiKeyConfirm, ApiKeyField, useApiKeyEditor } from './ApiKeyField.js'
import { closeSettings, useSettingsDialog, type SettingsSection } from './settingsDialogState.js'
import styles from './Settings.module.css'

/**
 * 设置弹窗：分「通用设置」（主题、语言、朗读音色、位置）与「数据管理」（API Key、导入、导出、清缓存、删除）。
 * 桌面端为居中弹窗、左侧导航；移动端为底部弹层、导航横排在内容上方
 */
export const SettingsDialog = () => {
  const open = useSettingsDialog((state) => state.open)
  // 关闭弹窗只卸载表单；同一次导入、取消句柄和后台完成结果仍归这里持有。
  const historyImport = useHistoryImport()
  return open ? <SettingsContent historyImport={historyImport} /> : null
}

const sections: { value: SettingsSection; label: TranslationKey; icon: ReactNode }[] = [
  {
    value: 'general',
    label: 'settingDialogAsideGeneralOptionLabel',
    icon: <IconSettingsOutline16 />,
  },
  { value: 'data', label: 'settingDialogAsideDataOptionLabel', icon: <IconDataOutline16 /> },
  { value: 'account', label: 'settingDialogAsideAccountOptionLabel', icon: null },
]

type HistoryImport = ReturnType<typeof useHistoryImport>

const SettingsContent = ({ historyImport }: { historyImport: HistoryImport }) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  // 打开时按调用方指定的分组选中，之后在弹窗内切换
  const [section, setSection] = useState(() => useSettingsDialog.getState().section)
  // 切换分组不丢失正在输入的 API Key
  const apiKeyEditor = useApiKeyEditor()
  const historyDelete = useHistoryDelete()
  const replacingHistory = useChatStore((state) => state.importingHistory)
  const historyBusy = historyImport.busy || historyImport.pending !== null || historyDelete.busy || replacingHistory
  const cacheCleanup = useCacheCleanup(historyBusy)
  const dataBusy = historyBusy || cacheCleanup.phase === 'running'
  return (
    <>
      <Modal
        title={t('settings')}
        closable
        className={styles.dialog}
        mainClassName={styles.dialogMain}
        onClose={() => {
          if (!historyImport.pending && !historyDelete.busy && cacheCleanup.canClose()) {
            historyImport.dismissResult()
            closeSettings()
          }
        }}
      >
        <div role="tablist" className={styles.navigation}>
          {sections.map((item) => (
            <button
              key={item.value}
              type="button"
              role="tab"
              aria-selected={section === item.value}
              className={clsx(styles.navItem, section === item.value && styles.navItemActive)}
              onClick={() => setSection(item.value)}
            >
              {item.icon}
              {t(item.label)}
            </button>
          ))}
        </div>
        <div role="tabpanel" className={styles.content}>
          {section === 'general' ? (
            <>
              <ThemeSetting />
              <LocaleSetting />
              <SafetyCheckSetting />
              <TtsVoiceSetting />
              <LocationSetting />
            </>
          ) : section === 'account' ? (
            <AccountSettings />
          ) : (
            <>
              <ApiKeyField editor={apiKeyEditor} />
              <ImportHistory mode="append" historyImport={historyImport} disabled={dataBusy} />
              <ExportHistory disabled={dataBusy} />
              <ImportHistory mode="replace" historyImport={historyImport} disabled={dataBusy} />
              <SettingCell
                label={t('cacheCleanupTitle')}
                description={t(cacheCleanup.android ? 'cacheCleanupAndroidScope' : 'cacheCleanupBrowserScope')}
                status={cacheCleanup.appStatus}
                secondaryStatus={cacheCleanup.nativeStatus}
                action={
                  <Button variant="outlined" size="m" className={styles.cellButton}
                    disabled={dataBusy || cacheCleanup.phase !== 'idle'} onClick={cacheCleanup.open}>
                    {t('cacheCleanupAction')}
                  </Button>
                }
              />
              <DiagnosticsSettings disabled={dataBusy} />
              <SettingCell
                label={t('deleteAllSessions')}
                status={null}
                action={
                  <Button
                    variant="dangerOutlined"
                    size="m"
                    className={styles.cellButton}
                    disabled={dataBusy}
                    onClick={historyDelete.open}
                  >
                    {t('delete')}
                  </Button>
                }
              />
              {isMobile ? <ApiKeyConfirm editor={apiKeyEditor} /> : null}
            </>
          )}
        </div>
      </Modal>
      {historyImport.pending?.mode === 'replace' ? (
        <ReplaceConfirm historyImport={historyImport} returnFocusTo={historyImport.pending.trigger} />
      ) : historyImport.pending ? (
        <AppendPreview file={historyImport.pending.file} returnFocusTo={historyImport.pending.trigger}
          onCancel={historyImport.dismissConfirm} onAppend={historyImport.confirmAppend} />
      ) : null}
      {historyDelete.opened ? <DeleteAllConfirm historyDelete={historyDelete} /> : null}
      {cacheCleanup.phase !== 'idle' ? <CacheCleanupConfirm cleanup={cacheCleanup} disabled={historyBusy} /> : null}
    </>
  )
}

const CacheCleanupConfirm = ({ cleanup, disabled }: {
  cleanup: ReturnType<typeof useCacheCleanup>
  disabled: boolean
}) => {
  const t = useTranslate()
  const busy = cleanup.phase === 'running'
  return (
    <Modal
      title={t('cacheCleanupConfirmTitle')}
      onClose={cleanup.cancel}
      footer={
        <div className={styles.deleteActions} aria-busy={busy}>
          <Button variant="outlined" autoFocus disabled={busy} onClick={cleanup.cancel}>
            {t('cancel')}
          </Button>
          <Button disabled={disabled || busy} onClick={() => void cleanup.confirm()}>
            {t(busy ? 'cacheCleanupRunning' : 'cacheCleanupAction')}
          </Button>
        </div>
      }
    >
      {t(cleanup.android ? 'cacheCleanupAndroidScope' : 'cacheCleanupBrowserScope')}{' '}
      {t('cacheCleanupPreservation')}
    </Modal>
  )
}

const useCacheCleanup = (historyBusy: boolean) => {
  type Phase = 'idle' | 'confirming' | 'running'
  const [phase, setPhase] = useState<Phase>('idle')
  const phaseRef = useRef<Phase>('idle')
  const [appStatus, setAppStatus] = useState<Status>(null)
  const [nativeStatus, setNativeStatus] = useState<Status>(null)
  const android = isAndroid()
  const transition = (next: Phase) => {
    phaseRef.current = next
    setPhase(next)
  }
  const blockedByHistory = () => historyBusy || useChatStore.getState().importingHistory

  const confirm = async () => {
    if (phaseRef.current !== 'confirming' || blockedByHistory()) {
      return
    }
    // Consume this confirmation before any store update or native RPC can run.
    transition('running')
    setAppStatus(null)
    setNativeStatus(null)
    try {
      const count = clearInactiveSessionCache()
      setAppStatus({ key: 'cacheCleanupAppResult', params: { count } })
      if (android) {
        try {
          await clearWebViewCache()
          setNativeStatus({ key: 'cacheCleanupNativeResult' })
        } catch {
          setNativeStatus({ key: 'cacheCleanupNativeError', error: true })
        }
      }
    } catch {
      setAppStatus({ key: 'cacheCleanupAppError', error: true })
    } finally {
      transition('idle')
    }
  }

  return {
    phase,
    android,
    appStatus,
    nativeStatus,
    canClose: () => phaseRef.current !== 'running',
    open: () => {
      if (phaseRef.current === 'idle' && !blockedByHistory()) {
        transition('confirming')
      }
    },
    cancel: () => {
      if (phaseRef.current === 'confirming') {
        transition('idle')
      }
    },
    confirm,
  }
}

/** 删除确认保留在设置之上；失败可重试，成功只关闭确认弹窗。 */
const DeleteAllConfirm = ({
  historyDelete,
}: {
  historyDelete: ReturnType<typeof useHistoryDelete>
}) => {
  const t = useTranslate()
  return (
    <Modal
      title={t('deleteAllSessionsModalTitle')}
      className={styles.deleteConfirm}
      onClose={historyDelete.cancel}
      footer={
        <div className={styles.deleteActions} aria-busy={historyDelete.busy}>
          <Button
            variant="outlined"
            autoFocus
            disabled={historyDelete.busy}
            onClick={historyDelete.cancel}
          >
            {t('cancel')}
          </Button>
          <Button
            variant="danger"
            disabled={historyDelete.busy}
            onClick={() => void historyDelete.confirm()}
          >
            {t(historyDelete.busy ? 'historyDeleting' : 'deleteAllSessions')}
          </Button>
        </div>
      }
    >
      {t('deleteAllSessionsModalDescription')}
    </Modal>
  )
}

const useHistoryDelete = () => {
  const [opened, setOpened] = useState(false)
  const [busy, setBusy] = useState(false)
  const deleting = useRef(false)

  const confirm = async () => {
    if (deleting.current) {
      return
    }
    deleting.current = true
    setBusy(true)
    try {
      await clearHistory()
      setOpened(false)
      showToast({ key: 'historyDeleted' })
    } catch {
      showToast({ key: 'historyDeleteFailed', type: 'error' })
    } finally {
      deleting.current = false
      setBusy(false)
    }
  }

  return {
    opened,
    busy,
    open: () => setOpened(true),
    cancel: () => {
      if (!deleting.current) {
        setOpened(false)
      }
    },
    confirm,
  }
}

const DiagnosticsSettings = ({ disabled }: { disabled: boolean }) => {
  const t = useTranslate()
  const enabled = useSyncExternalStore(subscribeDiagnostics, diagnosticsEnabled)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<Status>(null)
  const run = async (action: 'toggle' | 'export' | 'clear') => {
    if (busy) { return }
    setBusy(true)
    setStatus(null)
    try {
      if (action === 'toggle') {
        await setDiagnosticLogging(!enabled)
      } else if (action === 'clear') {
        await clearDiagnostics()
        setStatus({ key: 'diagnosticsCleared' })
      } else {
        const { blob, name } = await diagnosticArchive()
        await saveBlob(blob, name)
        setStatus({ key: 'diagnosticsExported' })
      }
    } catch (error) {
      if (!isSaveCancelled(error)) { setStatus({ key: 'diagnosticsFailed', error: true }) }
    } finally {
      setBusy(false)
    }
  }
  return <>
    <SettingCell label={t('diagnosticsLogging')} description={t('diagnosticsDescription')} status={null}
      action={<button type="button" role="switch" aria-checked={enabled}
        aria-label={t('diagnosticsLogging')} className={styles.safetySwitch} disabled={disabled || busy}
        onClick={() => void run('toggle')}><span className={styles.safetySwitchThumb} aria-hidden="true" /></button>} />
    <SettingCell label={t('diagnosticsTitle')} status={status}
      action={<div className={styles.diagnosticsActions}>
        <Button variant="outlined" size="m" disabled={disabled || busy} onClick={() => void run('export')}>{t('diagnosticsExport')}</Button>
        <Button variant="outlined" size="m" disabled={disabled || busy} onClick={() => void run('clear')}>{t('diagnosticsClear')}</Button>
      </div>} />
  </>
}

const SafetyCheckSetting = () => {
  const t = useTranslate()
  const enabled = useSettings((state) => state.safetyCheck)
  const descriptionId = useId()
  return (
    <SettingCell
      label={t('settingsSafetyCheck')}
      description={t('settingsSafetyCheckDescription')}
      descriptionId={descriptionId}
      status={null}
      action={
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={t('settingsSafetyCheck')}
          aria-describedby={descriptionId}
          className={styles.safetySwitch}
          onClick={() => setSafetyCheck(!enabled)}
        >
          <span className={styles.safetySwitchThumb} aria-hidden="true" />
        </button>
      }
    />
  )
}

const LocationSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const location = useSettings((state) => state.location)
  const province =
    location?.region === 'CN'
      ? provinces.find((item) => item.code === location.province)
      : undefined

  return (
    <SettingCell
      label={t('settingsLocation')}
      status={null}
      className={styles.locationCell}
      action={
        <div className={styles.locationSelectors}>
          {isChineseBrowser() ? (
            <>
              <Select
                ariaLabel={t('settingsLocationProvince')}
                className={styles.provinceSelect}
                value={province?.code ?? ''}
                placeholder={t('settingsLocationProvince')}
                options={provinces.map((item) => ({ value: item.code, label: item.name }))}
                onChange={(value) => {
                  if (value !== province?.code) {
                    setLocation({ region: 'CN', province: value })
                  }
                }}
              />
              <Select
                ariaLabel={t('settingsLocationCity')}
                className={styles.citySelect}
                value={province ? (location?.city ?? '') : ''}
                disabled={!province?.cities.length}
                placeholder={t('settingsLocationCity')}
                options={
                  province?.cities.map((item) => ({ value: item.code, label: item.name })) ?? []
                }
                onChange={(value) => {
                  if (province) {
                    setLocation({ region: 'CN', province: province.code, city: value })
                  }
                }}
              />
            </>
          ) : (
            <Select
              ariaLabel={t('settingsLocationRegion')}
              className={styles.regionSelect}
              value={location?.region ?? ''}
              placeholder={t('settingsLocationRegion')}
              options={regionCodes
                .map((code) => ({ value: code, label: getRegionName(code, locale) }))
                .sort((a, b) => a.label.localeCompare(b.label, locale))}
              onChange={(value) => setLocation({ region: value })}
            />
          )}
        </div>
      }
    />
  )
}

const LocaleSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  return (
    <SettingCell
      label={t('settingsLocalePreference')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsLocalePreference')}
          value={locale}
          options={[
            { value: 'zh-CN', label: t('settingsLocaleZhCN'), lang: 'zh-CN' },
            { value: 'en-US', label: t('settingsLocaleEnUS'), lang: 'en' },
          ]}
          onChange={setLocale}
        />
      }
    />
  )
}

/** 朗读音色：stella（海星，女声）/ tide（暗潮，男声） */
const TtsVoiceSetting = () => {
  const t = useTranslate()
  const ttsVoice = useSettings((state) => state.ttsVoice)
  return (
    <SettingCell
      label={t('settingsTtsVoice')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsTtsVoice')}
          value={ttsVoice}
          options={[
            { value: 'stella', label: t('settingsTtsVoiceStella') },
            { value: 'tide', label: t('settingsTtsVoiceTide') },
          ]}
          onChange={setTtsVoice}
        />
      }
    />
  )
}

const ReplaceConfirm = ({ historyImport, returnFocusTo }: { historyImport: HistoryImport; returnFocusTo?: HTMLElement }) => {
  const t = useTranslate()
  return (
    <Modal
      title={t('historyImportConfirmTitle')}
      className={styles.importConfirm}
      returnFocusTo={returnFocusTo}
      onClose={historyImport.dismissConfirm}
      footer={
        <>
          <Button variant="outlined" size="m" autoFocus onClick={historyImport.dismissConfirm}>
            {t('cancel')}
          </Button>
          <Button variant="dangerOutlined" size="m" onClick={historyImport.confirmReplace}>
            {t('historyImportConfirm')}
          </Button>
        </>
      }
    >
      <div className={styles.importConfirmText}>{t('historyImportConfirmDescription')}</div>
    </Modal>
  )
}

const PREVIEW_BATCH_SIZE = 100

const AppendPreview = ({ file, returnFocusTo, onCancel, onAppend }: {
  file: File
  returnFocusTo?: HTMLElement
  onCancel: () => void
  onAppend: (preview: HistoryPreview, ids: ReadonlySet<string>) => void
}) => {
  const t = useTranslate()
  const [preview, setPreview] = useState<HistoryPreview | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [visibleCount, setVisibleCount] = useState(PREVIEW_BATCH_SIZE)
  const [error, setError] = useState<Status>(null)

  useEffect(() => {
    const controller = new AbortController()
    void previewHistory(file, controller.signal).then((archive) => {
      if (!controller.signal.aborted) {
        setPreview(archive)
        setSelected(new Set(archive.sessions.map(({ id }) => id)))
      }
    }, (reason) => {
      if (!controller.signal.aborted) {
        setError(importErrorStatus(reason))
      }
    })
    return () => controller.abort()
  }, [file])

  const allSelected = selected.size === preview?.sessions.length
  return (
    <Modal
      title={t('historyAppendImport')}
      presentation="sheet"
      className={styles.appendPreview}
      returnFocusTo={returnFocusTo}
      onClose={onCancel}
      footer={
        <>
          <Button variant="outlined" size="m" autoFocus onClick={onCancel}>{t('cancel')}</Button>
          <Button size="m" disabled={!selected.size} onClick={() => {
            if (preview) {
              onAppend(preview, selected)
            }
          }}>
            {t('historyAppendConfirm')}
          </Button>
        </>
      }
    >
      {error ? (
        <div className={styles.error} role="alert">
          {t(error.key, error.reason ? { message: t(error.reason) } : error.params)}
        </div>
      ) : !preview ? (
        <div role="status">{t('historyImportChecking')}</div>
      ) : !preview.sessions.length ? (
        <div role="status">{t('historyPreviewEmpty')}</div>
      ) : (
        <>
          <div className={styles.previewActions}>
            <span role="status">{t('historySelectedCount', { count: selected.size })}</span>
            <Button variant="outlined" size="s" onClick={() => {
              setSelected(allSelected ? new Set() : new Set(preview.sessions.map(({ id }) => id)))
            }}>
              {t(allSelected ? 'historyDeselectAll' : 'historySelectAll')}
            </Button>
          </div>
          <ul className={styles.previewList}>
            {preview.sessions.slice(0, visibleCount).map((session) => {
              const title = session.title || t('untitledChat')
              const date = formatDate(session.updated_at)
              return (
                <li key={session.id}>
                  <label className={styles.previewRow}>
                    <input type="checkbox" aria-label={title} checked={selected.has(session.id)}
                      onChange={(event) => {
                        const checked = event.currentTarget.checked
                        setSelected((current) => {
                          const next = new Set(current)
                          if (checked) {
                            next.add(session.id)
                          } else {
                            next.delete(session.id)
                          }
                          return next
                        })
                      }} />
                    <span className={styles.previewDetail}>
                      <span className={styles.previewTitle} dir="auto" title={title}>{title}</span>
                      <span className={styles.description}>
                        {t('historyPreviewMessageCount', { count: session.message_count })}
                        {date ? <> · <time dateTime={session.updated_at}>{date}</time></> : null}
                        {session.pinned ? <> · {t('sessionHistoryPinned')}</> : null}
                      </span>
                    </span>
                  </label>
                </li>
              )
            })}
            {visibleCount < preview.sessions.length ? (
              <li className={styles.previewMore}>
                <Button variant="outlined" size="s" onClick={() => setVisibleCount((count) => count + PREVIEW_BATCH_SIZE)}>
                  {t('historyPreviewMore')}
                </Button>
              </li>
            ) : null}
          </ul>
        </>
      )}
    </Modal>
  )
}

/** 条目数表示实际读取进度；会话数只计已成功暂存的会话。正式保存不可中止。 */
const ImportProgressRow = ({ label, append, progress, cancelling, cancelImport }: {
  label: string
  append: boolean
  progress: ImportProgress
  cancelling: boolean
  cancelImport: () => void
}) => {
  const t = useTranslate()
  const progressId = useId()
  const reading = progress.phase === 'reading' ? progress : null
  const sessions = reading ? { completed: reading.sessionsCompleted, total: reading.sessionsTotal } : null
  const steps = append ? sessions : reading
  const progressText = cancelling
    ? t('historyImportCancelling')
    : steps
      ? t(append ? 'historyImportSessions' : 'historyImportReading', { completed: steps.completed, total: steps.total })
      : t(progress.phase === 'saving' ? 'historyImportSaving' : 'historyImportChecking')
  return (
    <div className={styles.importProgress} role="group" aria-label={label}>
      <div id={progressId} role="status">{progressText}</div>
      {!append && sessions && !cancelling && <span>{t('historyImportSessions', sessions)}</span>}
      <progress aria-labelledby={progressId} max={steps?.total}
        value={cancelling ? undefined : steps?.completed} />
      {progress.phase !== 'saving' && (
        <Button variant="outlined" size="m" className={styles.cellButton} disabled={cancelling} onClick={cancelImport}>
          {t('historyImportCancel')}
        </Button>
      )}
    </div>
  )
}

const themeOptions: { value: ThemePreference; label: TranslationKey; icon: ReactNode }[] = [
  {
    value: 'light',
    label: 'avatarMenuSettingsDialogThemeSelectLightOption',
    icon: <IconLightOutline16 />,
  },
  {
    value: 'dark',
    label: 'avatarMenuSettingsDialogThemeSelectDarkOption',
    icon: <IconDarkOutline16 />,
  },
  {
    value: 'system',
    label: 'avatarMenuSettingsDialogThemeSelectSystemOption',
    icon: <IconFollowsystemOutline16 />,
  },
]

/**
 * 主题项：标题下方浅色 / 深色 / 跟随系统三个选块。
 * 与下方语言选项连续排列。
 */
const ThemeSetting = () => {
  const t = useTranslate()
  const themePreference = useSettings((state) => state.themePreference)
  const label = t('avatarMenuSettingsDialogThemeItemLabel')
  return (
    <div className={styles.theme}>
      {label}
      <div role="radiogroup" aria-label={label} className={styles.themeOptions}>
        {themeOptions.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={themePreference === option.value}
            className={clsx(
              styles.themeOption,
              themePreference === option.value && styles.themeOptionSelected
            )}
            onClick={() => setThemePreference(option.value)}
          >
            {option.icon}
            {t(option.label)}
          </button>
        ))}
      </div>
    </div>
  )
}

/** `reason` 为失败原因的文案 key，展示时按当前语言翻译后填入 `message` 参数。 */
type StatusMessage = TranslationMessage & { error?: boolean; reason?: TranslationKey }
type Status = StatusMessage | null

const importErrorStatus = (error: unknown): StatusMessage => {
  if (error instanceof Error && error.name === 'QuotaExceededError') {
    return { key: 'historyImportQuota', error: true }
  }
  if (error instanceof BackupError) {
    return { key: 'historyImportBackupFailed', reason: error.key, error: true }
  }
  return { key: 'historyImportFailed', error: true }
}

/** 导出失败附带原因：预期的错误用对应文案作原因，其他错误用错误信息。 */
const errorStatus = (key: TranslationKey, error: unknown): Status => ({
  key,
  ...(error instanceof BackupError
    ? { reason: error.key }
    : { params: { message: error instanceof Error ? error.message : String(error) } }),
  error: true,
})

const SettingCell = ({
  label,
  description,
  descriptionId,
  status,
  secondaryStatus,
  statusAction,
  action,
  className,
}: {
  label: string
  description?: string
  descriptionId?: string
  status: Status
  secondaryStatus?: Status
  statusAction?: ReactNode
  action: ReactNode
  className?: string
}) => {
  const t = useTranslate()
  return (
    <div className={clsx(styles.cell, styles.row, className)}>
      <div className={styles.text}>
        <div className={styles.label}>{label}</div>
        {status || description ? (
          <div
            id={descriptionId}
            className={clsx(styles.description, status?.error && styles.error)}
            aria-live="polite"
          >
            {status
              ? t(status.key, status.reason ? { message: t(status.reason) } : status.params)
              : description}
          </div>
        ) : null}
        {secondaryStatus ? (
          <div className={clsx(styles.description, secondaryStatus.error && styles.error)} aria-live="polite">
            {t(secondaryStatus.key, secondaryStatus.params)}
          </div>
        ) : null}
        {statusAction}
      </div>
      {action}
    </div>
  )
}

type ImportMode = 'append' | 'replace'
type ImportCandidate = { mode: ImportMode; file: File; trigger?: HTMLElement }
type ImportOutcome = {
  mode: ImportMode
  status: StatusMessage
  notes?: TranslationMessage[]
  latestId?: string | null
}
type ImportOptions = NonNullable<Parameters<typeof importHistory>[1]>
type ImportResult = Awaited<ReturnType<typeof importHistory> | ReturnType<typeof appendHistory>>

const useHistoryImport = () => {
  const [pending, setPending] = useState<ImportCandidate | null>(null)
  const [progress, setProgress] = useState<{ mode: ImportMode; value: ImportProgress } | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [result, setResult] = useState<ImportOutcome | null>(null)
  const operation = useRef<{ controller: AbortController; saving: boolean } | null>(null)

  const runImport = async (mode: ImportMode, run: (options: ImportOptions) => Promise<ImportResult>) => {
    if (operation.current) {
      return
    }
    const controller = new AbortController()
    const current = { controller, saving: false }
    operation.current = current
    setPending(null)
    setProgress({ mode, value: { phase: 'checking' } })
    setResult(null)
    try {
      const imported = await run({
        signal: controller.signal,
        onProgress: (value) => {
          // Invalidate cancellation synchronously, before React paints the saving phase.
          current.saving = value.phase === 'saving'
          setProgress({ mode, value })
        },
      })
      const { count, latestId } = imported
      const notes: TranslationMessage[] = []
      if ('duplicates' in imported) {
        if (imported.duplicates) {
          notes.push({ key: 'historyAppendDuplicates', params: { count: imported.duplicates } })
        }
        if (imported.conflicts) {
          notes.push({ key: 'historyAppendConflicts', params: { count: imported.conflicts } })
        }
        if (imported.missingOriginals) {
          notes.push({ key: 'historyAppendMissingOriginals', params: { count: imported.missingOriginals } })
        }
      }
      const key = mode === 'append' ? 'historyAppended' : count === 1 ? 'historyImportedOne' : 'historyImported'
      setResult({ mode, status: { key, params: { count } }, notes, latestId })
    } catch (error) {
      const status = controller.signal.aborted && error instanceof Error && error.name === 'AbortError'
        ? { key: 'historyImportCancelled' } as const
        : importErrorStatus(error)
      setResult({ mode, status })
    } finally {
      operation.current = null
      setProgress(null)
      setCancelling(false)
    }
  }

  return {
    pending,
    busy: progress !== null,
    dismissResult: () => setResult(null),
    progress,
    cancelling,
    result,
    select: (next: ImportCandidate) => {
      if (!operation.current) {
        setPending((current) => current ?? next)
      }
    },
    dismissConfirm: () => setPending(null),
    cancelImport: () => {
      const current = operation.current
      if (current && !current.saving && !current.controller.signal.aborted) {
        setCancelling(true)
        current.controller.abort()
      }
    },
    confirmReplace: () => {
      if (pending?.mode === 'replace') {
        void runImport('replace', (options) => importHistory(pending.file, options))
      }
    },
    confirmAppend: (preview: HistoryPreview, ids: ReadonlySet<string>) => {
      void runImport('append', (options) => appendHistory(preview, ids, options))
    },
    viewImported: () => {
      if (result?.latestId) {
        selectSession(result.latestId)
        setResult(null)
        closeSettings()
      }
    },
  }
}

const ImportHistory = ({ mode, historyImport, disabled }: {
  mode: ImportMode
  historyImport: HistoryImport
  disabled: boolean
}) => {
  const t = useTranslate()
  const inputRef = useRef<HTMLInputElement>(null)
  const triggerRef = useRef<HTMLButtonElement>()
  const append = mode === 'append'
  const action = t(append ? 'historyAppendImport' : 'historyRestoreAll')
  const progressLabel = t(append ? 'historyAppendImport' : 'historyImport')
  const progress = historyImport.progress?.mode === mode ? historyImport.progress.value : null
  const result = historyImport.result?.mode === mode ? historyImport.result : null

  return (
    <SettingCell
      className={progress ? styles.importing : undefined}
      label={t(append ? 'historyAppendLabel' : 'historyRestoreLabel')}
      description={t(append ? 'historyAppendDescription' : 'historyImportDescription')}
      status={result?.status ?? null}
      statusAction={result ? (
        <>
          {result.notes?.length ? (
            <div className={styles.description} aria-live="polite">
              {result.notes.map(({ key, params }) => t(key, params)).join(' · ')}
            </div>
          ) : null}
          {result.latestId ? (
            <Button variant="outlined" size="m" className={styles.importViewButton} disabled={disabled}
              onClick={historyImport.viewImported}>
              {t('historyImportView')}
            </Button>
          ) : null}
        </>
      ) : null}
      action={
        <>
          <Button
            variant={append ? 'primary' : 'dangerOutlined'}
            size="m"
            className={clsx(styles.cellButton, styles.uploadButton)}
            aria-busy={Boolean(progress)}
            aria-label={progress ? progressLabel : undefined}
            disabled={disabled}
            onClick={(event) => {
              triggerRef.current = event.currentTarget
              inputRef.current?.click()
            }}
          >
            {progress ? <IconLoadingOutline16 /> : append ? <IconUploadOutline14 /> : null}
            {action}
          </Button>
          <input
            ref={inputRef}
            data-testid={`${mode}-history-input`}
            type="file"
            accept=".zip,application/zip,application/x-zip-compressed"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file && !disabled) {
                historyImport.select({ mode, file, trigger: triggerRef.current })
              }
            }}
          />
          {progress ? (
            <ImportProgressRow label={progressLabel} append={append} progress={progress} cancelling={historyImport.cancelling}
              cancelImport={historyImport.cancelImport} />
          ) : null}
        </>
      }
    />
  )
}

/** 将全部会话及图片导出为 ZIP 文件并下载 */
const ExportHistory = ({ disabled }: { disabled: boolean }) => {
  const t = useTranslate()
  const empty = useChatStore((state) => state.sessions.length === 0)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<Status>(null)

  const onExport = async () => {
    setBusy(true)
    setStatus(null)
    try {
      const { name, blob } = await exportHistory()
      await saveBlob(blob, name)
    } catch (error) {
      if (!isSaveCancelled(error)) {
        setStatus(error instanceof BackupError && error.key === 'backupSelectionTooLarge'
          ? { key: error.key, error: true }
          : errorStatus('historyExportFailed', error))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingCell
      label={t('exportAllLabel')}
      description={t('historyExportDescription')}
      status={status}
      action={
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={disabled || busy || empty}
          onClick={() => void onExport()}
        >
          <IconDownloadOutline16 />
          {t('exportAllDownload')}
        </Button>
      }
    />
  )
}
