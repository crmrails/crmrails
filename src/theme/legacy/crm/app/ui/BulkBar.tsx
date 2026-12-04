// Bulk edit on a list page (crmrails add bulk): what to do with the rows ticked in the list.
// The server (POST /api/<plural>/bulk) changes them only if every one is a row this person may change; else nothing.
import { Button, ErrorText, Select } from './kit'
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
  return (
    <div className="row bulk-bar">
      <span className="muted">{t('{n} selected', { n: count })}</span>
      <Button type="button" variant="ghost" onClick={onAll}>
        {t('Select the page')}
      </Button>
      {count > 0 && (
        <>
          <Button type="button" variant="ghost" onClick={onClear}>
            {t('Clear')}
          </Button>
          {statuses && onStatus && <Select value="" disabled={busy} onChange={(e) => e.target.value && onStatus(e.target.value)} options={[{ value: '', label: t('Set status…') }, ...statuses]} />}
          {owners && onOwner && <Select value="" disabled={busy} onChange={(e) => e.target.value && onOwner(Number(e.target.value))} options={[{ value: '', label: t('Hand to…') }, ...owners]} />}
          <Button type="button" variant="danger" disabled={busy} onClick={() => window.confirm(t('Delete {n} rows?', { n: count })) && onDelete()}>
            {t('Delete')}
          </Button>
        </>
      )}
      <ErrorText error={error} />
    </div>
  )
}
