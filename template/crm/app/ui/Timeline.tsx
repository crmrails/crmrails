// Comments and history of one record (crmrails add comments): a box for a comment, then comments and changes, newest first.
// The record page loads the items from GET /api/<plural>/:id/timeline, which answers only whoever may see the record.
import { useState, type FormEvent } from 'react'
import { Badge, Button, ErrorText, dateTime } from './kit'
import { t } from '../i18n'

export type TimelineItem = { key: string; kind: 'comment' | 'created' | 'updated' | 'deleted'; commentId: number | null; at: string; who: string | null; text: string; removable: boolean }
const TONE = { comment: 'neutral', created: 'good', updated: 'info', deleted: 'bad' } as const

export function Timeline({ items, error, busy, onAdd, onRemove }: { items: TimelineItem[] | undefined; error?: string | null; busy?: boolean; onAdd: (text: string) => Promise<boolean>; onRemove: (commentId: number) => void }) {
  const [text, setText] = useState('')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (text.trim() && (await onAdd(text))) setText('')
  }
  return (
    <div className="stack">
      <form onSubmit={submit} className="stack">
        <textarea className="input" rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('Write a comment')} />
        <div className="row">
          <Button disabled={busy || !text.trim()}>{t('Comment')}</Button>
        </div>
      </form>
      <ErrorText error={error} />
      {!items ? (
        <p className="muted">{t('Loading…')}</p>
      ) : !items.length ? (
        <p className="muted">{t('No comments or changes yet')}</p>
      ) : (
        <ul className="timeline">
          {items.map((i) => (
            <li key={i.key} className={i.kind === 'comment' ? 'timeline-comment' : ''}>
              <div className="row muted">
                <span>{dateTime(i.at)}</span>
                <span>{i.who ?? '—'}</span>
                {i.kind !== 'comment' && <Badge tone={TONE[i.kind]}>{t(i.kind)}</Badge>}
              </div>
              <div className="timeline-text">{i.text}</div>
              {i.removable && i.commentId !== null && (
                <Button type="button" variant="ghost" onClick={() => onRemove(i.commentId as number)}>
                  {t('Delete')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
