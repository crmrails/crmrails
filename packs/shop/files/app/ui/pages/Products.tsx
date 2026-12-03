// Catalog: /#/products. Everyone sees it; admins add and edit products, upload images and change stock.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { useUser } from '../App'
import { Badge, Button, Card, DEFAULT_CURRENCY, ErrorText, Field, Input, Table, date, money, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

const empty = { name: '', slug: '', description: '', price: '', active: true }

export function useCurrency() {
  return useQuery(() => call(client.api.shop.config.$get())).data?.currency ?? DEFAULT_CURRENCY
}

export function Products() {
  const user = useUser()
  const admin = user.role === 'admin'
  const currency = useCurrency()
  const rows = useQuery(() => call(client.api.products.$get()))
  const [editing, setEditing] = useState<number | null>(null)
  const [form, setForm] = useState(empty)
  const selected = rows.data?.find((p) => p.id === editing)

  const save = useAction(async () => {
    const json = { name: form.name, slug: form.slug || undefined, description: form.description || null, priceCents: Math.round(Number(form.price) * 100), active: form.active }
    if (editing) await call(client.api.products[':id'].$patch({ param: { id: String(editing) }, json }))
    else await call(client.api.products.$post({ json }))
    setForm(empty)
    setEditing(null)
    rows.reload()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.run()
  }
  const edit = (p: NonNullable<typeof rows.data>[number]) => {
    setEditing(p.id)
    setForm({ name: p.name, slug: p.slug, description: p.description ?? '', price: String(p.priceCents / 100), active: p.active })
  }

  return (
    <div className="stack">
      <Card title={t('Products')}>
        <ErrorText error={rows.error} />
        <Table
          rows={rows.data}
          empty={t('No products yet')}
          columns={[
            { key: 'name', title: t('Product'), render: (p) => (admin ? <a onClick={() => edit(p)}>{p.name}</a> : p.name) },
            { key: 'price', title: t('Price'), render: (p) => money(p.priceCents, currency) },
            { key: 'stock', title: t('Stock'), render: (p) => <Badge tone={p.stock > 0 ? 'good' : 'bad'}>{p.stock}</Badge> },
            { key: 'active', title: t('On sale'), render: (p) => (p.active ? t('yes') : t('no')) },
            { key: 'page', title: t('Shop page'), render: (p) => (p.active ? <a href={`/shop/p/${p.slug}`} target="_blank" rel="noreferrer">/shop/p/{p.slug}</a> : '—') },
          ]}
        />
      </Card>
      {admin && (
        <Card title={editing ? t('Edit {name}', { name: selected?.name ?? '' }) : t('New product')}>
          <form onSubmit={submit} className="grid">
            <Field label={t('Name')}>
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
            </Field>
            <Field label={t('Address (slug)')}>
              <Input value={form.slug} placeholder={t('made from the name')} onChange={(e) => setForm({ ...form, slug: e.target.value })} />
            </Field>
            <Field label={t('Price, {currency}', { currency })}>
              <Input type="number" step="0.01" min="0" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} required />
            </Field>
            <Field label={t('Description')}>
              <Input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </Field>
            <label className="row">
              <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} /> {t('On sale')}
            </label>
            <ErrorText error={save.error} />
            <div className="row">
              <Button disabled={save.busy}>{editing ? t('Save') : t('Add')}</Button>
              {editing && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setEditing(null)
                    setForm(empty)
                  }}
                >
                  {t('Cancel')}
                </Button>
              )}
            </div>
          </form>
        </Card>
      )}
      {admin && selected && <ProductExtras id={selected.id} images={selected.images} onChange={rows.reload} />}
    </div>
  )
}

/** Images, stock button and the stock movement log of one product (admins). */
function ProductExtras({ id, images, onChange }: { id: number; images: { id: number }[]; onChange: () => void }) {
  const moves = useQuery(() => call(client.api.products[':id'].moves.$get({ param: { id: String(id) } })), [id])
  const [file, setFile] = useState<File | null>(null)
  const [delta, setDelta] = useState('')
  const upload = useAction(async () => {
    if (!file) return
    const form = new FormData()
    form.set('file', file)
    await call(client.api.products[':id'].images.$post({ param: { id: String(id) } }, { init: { body: form } }))
    setFile(null)
    onChange()
  })
  const removeImage = useAction(async (imageId: number) => {
    await call(client.api.products[':id'].images[':imageId'].$delete({ param: { id: String(id), imageId: String(imageId) } }))
    onChange()
  })
  const stock = useAction(async (reason: 'restock' | 'adjust') => {
    await call(client.api.products[':id'].stock.$post({ param: { id: String(id) }, json: { delta: Number(delta), reason } }))
    setDelta('')
    moves.reload()
    onChange()
  })
  return (
    <>
      <Card title={t('Images')}>
        <div className="row">
          {images.map((img) => (
            <div key={img.id} className="stack">
              <img src={`/api/products/${id}/images/${img.id}`} alt="" width={120} height={120} style={{ objectFit: 'cover' }} />
              <Button variant="danger" onClick={() => removeImage.run(img.id)}>
                {t('Remove')}
              </Button>
            </div>
          ))}
        </div>
        <div className="row">
          <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <Button disabled={!file || upload.busy} onClick={() => upload.run()}>
            {t('Upload')}
          </Button>
        </div>
        <ErrorText error={upload.error ?? removeImage.error} />
      </Card>
      <Card title={t('Stock')}>
        <div className="row">
          <Input type="number" step="1" value={delta} placeholder={t('+10 or -2')} onChange={(e) => setDelta(e.target.value)} />
          <Button disabled={!Number(delta) || stock.busy} onClick={() => stock.run('restock')}>
            {t('Restock')}
          </Button>
          <Button variant="ghost" disabled={!Number(delta) || stock.busy} onClick={() => stock.run('adjust')}>
            {t('Adjust')}
          </Button>
        </div>
        <ErrorText error={stock.error} />
        <Table
          rows={moves.data}
          empty={t('No movements yet')}
          columns={[
            { key: 'when', title: t('When'), render: (m) => date(m.createdAt) },
            { key: 'delta', title: t('Change'), render: (m) => (m.delta > 0 ? `+${m.delta}` : m.delta) },
            { key: 'reason', title: t('Reason'), render: (m) => t(m.reason) },
            { key: 'order', title: t('Order'), render: (m) => (m.orderId ? <a href={`#/orders/${m.orderId}`}>#{m.orderId}</a> : (m.userName ?? '')) },
          ]}
        />
      </Card>
    </>
  )
}
