// Saved views of a list page (crmrails add views): a person names the filters they set and picks them again later.
//   <SavedViews page="deals" filter={filter} empty={noFilter} onPick={(f) => { setFilter(f); setOffset(0) }} />
// Views live in the saved_views table (app/api/views.ts): only the person who saved one sees, uses or deletes it.
import { useState } from 'react'
import { client, call } from './api'
import { Button, ErrorText, Icon, useAction, useQuery } from './kit'
import { t } from '../i18n'

export function SavedViews<F extends Record<string, string>>({ page, filter, empty, onPick }: { page: string; filter: F; empty: F; onPick: (filter: F) => void }) {
  const views = useQuery(() => call(client.api.views.$get({ query: { page } })), [page])
  const [picked, setPicked] = useState('')
  const [name, setName] = useState('')
  const pick = (id: string) => {
    setPicked(id)
    const view = views.data?.find((v) => String(v.id) === id)
    // Keys the page no longer has are skipped; keys the view lacks go back to empty.
    const next: Record<string, string> = { ...empty }
    for (const [k, v] of Object.entries(view?.filters ?? {})) if (k in empty && typeof v === 'string') next[k] = v
    onPick((view ? next : empty) as F)
  }
  const save = useAction(async () => {
    // Only what is set: an empty filter is the default anyway.
    const filters = Object.fromEntries(Object.entries(filter).filter(([, v]) => v !== ''))
    const saved = await call(client.api.views.$post({ json: { page, name, filters } }))
    setName('')
    setPicked(String(saved.id))
    views.reload()
  })
  const remove = useAction(async () => {
    await call(client.api.views[':id'].$delete({ param: { id: picked } }))
    setPicked('')
    views.reload()
  })
  return (
    <div className="cr-row" style={{ width: '100%' }}>
      <div className="cr-views" role="group" aria-label={t('Saved views')}>
        {[{ id: '', name: t('All rows') }, ...(views.data ?? [])].map((v) => (
          <button key={v.id} type="button" aria-pressed={picked === String(v.id)} onClick={() => pick(String(v.id))}>
            {v.name}
          </button>
        ))}
      </div>
      {picked && (
        <Button type="button" variant="ghost" size="sm" icon="trash-2" onClick={() => remove.run()}>
          {t('Delete view')}
        </Button>
      )}
      <span className="cr-row" style={{ marginLeft: 'auto', gap: 'var(--space-1)' }}>
        <input className="cr-input cr-input--sm" style={{ width: 180 }} value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Name these filters')} aria-label={t('Name these filters')} />
        <Button type="button" variant="secondary" size="sm" disabled={!name.trim() || save.busy} onClick={() => save.run()}>
          <Icon name="plus" />
          {t('Save view')}
        </Button>
      </span>
      <ErrorText error={views.error ?? save.error ?? remove.error} />
    </div>
  )
}
