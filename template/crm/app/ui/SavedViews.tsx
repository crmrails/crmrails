// Saved views of a list page (crmrails add views): a person names the filters they set and picks them again later.
//   <SavedViews page="deals" filter={filter} empty={noFilter} onPick={(f) => { setFilter(f); setOffset(0) }} />
// Views live in the saved_views table (app/api/views.ts): only the person who saved one sees, uses or deletes it.
import { useState } from 'react'
import { client, call } from './api'
import { Button, ErrorText, Input, Select, useAction, useQuery } from './kit'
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
    <div className="row">
      <Select value={picked} onChange={(e) => pick(e.target.value)} options={[{ value: '', label: t('All rows') }, ...(views.data ?? []).map((v) => ({ value: v.id, label: v.name }))]} />
      {picked && (
        <Button type="button" variant="ghost" onClick={() => remove.run()}>
          {t('Delete view')}
        </Button>
      )}
      <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Name these filters')} />
      <Button type="button" variant="ghost" disabled={!name.trim() || save.busy} onClick={() => save.run()}>
        {t('Save view')}
      </Button>
      <ErrorText error={views.error ?? save.error ?? remove.error} />
    </div>
  )
}
