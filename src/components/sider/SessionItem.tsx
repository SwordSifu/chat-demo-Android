import clsx from 'clsx'
import { memo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { IconEditOutline16, IconEllipsisOutline16, IconTrashOutline16 } from '../base/icons.js'
import { renameSession, selectSession, setSessionPinned } from '../../services/chat/store.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { IconButton } from '../base/IconButton.js'
import { Menu } from '../base/Menu.js'
import { showToast } from '../base/toastState.js'
import { closeMobileSider } from './mobileSiderState.js'
import styles from './SessionItem.module.css'

const PinIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M16 3H8m7 0v5l4 5v2H5v-2l4-5V3m3 12v7" />
  </svg>
)

export const SessionItem = memo(function SessionItem({
  session,
  active,
  choice,
  onDelete,
}: {
  session: SessionSummary
  active: boolean
  choice?: { checked: boolean; onChange: (checked: boolean) => void }
  onDelete: () => void
}) {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const displayTitle = session.title || t('untitledChat')

  if (choice) {
    return (
      <label className={clsx(styles.item, styles.choice, choice.checked && styles.checked)}>
        <input type="checkbox" checked={choice.checked} onChange={(event) => choice.onChange(event.target.checked)} />
        <span className={styles.title}>{displayTitle}</span>
      </label>
    )
  }

  if (editing) {
    const finish = (title: string) => {
      setEditing(false)
      if (title.trim() && title.trim() !== displayTitle) {
        renameSession(session.id, title.trim())
      }
    }
    return (
      <input
        className={styles.renameInput}
        defaultValue={displayTitle}
        autoFocus
        onFocus={(event) => event.target.select()}
        onBlur={(event) => finish(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            finish(event.currentTarget.value)
          } else if (event.key === 'Escape') {
            setEditing(false)
          }
        }}
      />
    )
  }

  return (
    <div className={clsx(styles.item, active && styles.active)}>
      <button type="button" className={clsx(styles.title, styles.openSession)} aria-current={active || undefined}
        onClick={() => {
          selectSession(session.id)
          closeMobileSider()
        }}>
        {displayTitle}
      </button>
      <div className={styles.action}>
        <Menu
          options={[
            {
              key: 'pin',
              label: t(session.pinned ? 'sessionItemUnpin' : 'sessionItemPin'),
              icon: <PinIcon />,
              onSelect: async () => {
                if (!await setSessionPinned(session.id, !session.pinned)) {
                  showToast({ key: 'sessionPinFailed', type: 'error' })
                }
              },
            },
            {
              key: 'rename',
              label: t('sessionItemMenuRenameOption'),
              icon: <IconEditOutline16 />,
              onSelect: () => setEditing(true),
            },
            {
              key: 'delete',
              label: t('delete'),
              icon: <IconTrashOutline16 />,
              danger: true,
              onSelect: onDelete,
            },
          ]}
        >
          {({ open, toggle }) => (
            <IconButton icon={<IconEllipsisOutline16 />} aria-label={t('more')} aria-haspopup="menu"
              aria-expanded={open} onClick={toggle} />
          )}
        </Menu>
      </div>
    </div>
  )
})
