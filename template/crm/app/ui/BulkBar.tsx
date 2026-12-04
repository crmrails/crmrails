// Bulk edit on a list page (crmrails add bulk): what to do with the rows ticked in the list.
// The server (POST /api/<plural>/bulk) changes them only if every one is a row this person may change; else nothing.
import { useState } from 'react'
import { Button, Dialog, ErrorText, Icon } from './kit'
import { t } from '../i18n'

type Option = { value: string | number; label: string }

export function BulkBar({ count, statuses, owners, onAll, onClear, onStatus, onOwner, onDelete, error, busy }: {
  count: number
  /** The values the status may be set to; none when the rows have no status. */
  statuses?: Option[]
  /** People the rows may be handed to (admins only); none for everyone else. */
  owners?: Option[]
  onAll: () => void
  onClear: () => void
  onStatus?: (value: string) => void
  onOwner?: (id: number) => void
  onDelete: () => void
  error?: string | null
  busy?: boolean
}) {
  const [asking, setAsking] = useState(false)
  if (count === 0) {
    return (
      <div className="cr-row">
        <Button type="button" variant="ghost" size="sm" icon="check" onClick={onAll}>
          {t('Select the page')}
        </Button>
        <ErrorText error={error} />
      </div>
    )
  }
  const pick = (options: Option[], placeholder: string, on: (v: string) => void) => (
    <select className="cr-select cr-input--sm" style={{ width: 'auto', background: 'transparent', color: 'inherit', borderColor: 'rgba(127,127,127,.5)' }} value="" disabled={busy} aria-label={placeholder} onChange={(e) => e.target.value && on(e.target.value)}>
      {[{ value: '', label: placeholder }, ...options].map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  )
  return (
    <div className="cr-stack" style={{ gap: 'var(--space-2)' }}>
      <div className="cr-bulk" role="toolbar" aria-label={t('{n} selected', { n: count })}>
        <span>{t('{n} selected', { n: count })}</span>
        <span className="cr-bulk__sep" />
        <button type="button" className="cr-btn cr-btn--sm" onClick={onAll}>
          {t('Select the page')}
        </button>
        <button type="button" className="cr-btn cr-btn--sm" onClick={onClear}>
          <Icon name="x" />
          {t('Clear')}
        </button>
        {statuses && onStatus && pick(statuses, t('Set status…'), onStatus)}
        {owners && onOwner && pick(owners, t('Hand to…'), (v) => onOwner(Number(v)))}
        <span className="cr-bulk__sep" />
        <button type="button" className="cr-btn cr-btn--sm" disabled={busy} onClick={() => setAsking(true)}>
          <Icon name="trash-2" />
          {t('Delete')}
        </button>
      </div>
      <Dialog
        open={asking}
        danger
        title={t('Delete {n} rows?', { n: count })}
        onClose={() => setAsking(false)}
        actions={
          <>
            <Button type="button" variant="ghost" autoFocus onClick={() => setAsking(false)}>
              {t('Cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={() => {
                setAsking(false)
                onDelete()
              }}
            >
              {t('Delete')}
            </Button>
          </>
        }
      >
        {t('This cannot be undone.')}
      </Dialog>
      <ErrorText error={error} />
    </div>
  )
}
