// Comments and history of one record (crmrails add comments): a box for a comment, then comments and changes, newest first.
// The record page loads the items from GET /api/<plural>/:id/timeline, which answers only whoever may see the record.
import { useState, type FormEvent } from 'react'
import { Avatar, Badge, Button, EmptyState, ErrorText, Icon, Skeleton, Textarea, dateTime, type IconName } from './kit'
import { t } from '../i18n'

export type TimelineItem = { key: string; kind: 'comment' | 'created' | 'updated' | 'deleted'; commentId: number | null; at: string; who: string | null; text: string; removable: boolean }
const TONE = { comment: 'neutral', created: 'good', updated: 'info', deleted: 'bad' } as const
const ICON: Record<TimelineItem['kind'], IconName> = { comment: 'message-square', created: 'plus', updated: 'pencil', deleted: 'trash-2' }

export function Timeline({ items, error, busy, onAdd, onRemove }: { items: TimelineItem[] | undefined; error?: string | null; busy?: boolean; onAdd: (text: string) => Promise<boolean>; onRemove: (commentId: number) => void }) {
  const [text, setText] = useState('')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (text.trim() && (await onAdd(text))) setText('')
  }
  return (
    <div className="cr-stack">
      <form onSubmit={submit} className="cr-col">
        <Textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('Write a comment')} aria-label={t('Write a comment')} />
        <div className="cr-row">
          <Button icon="message-square" busy={busy} disabled={!text.trim()}>
            {t('Comment')}
          </Button>
        </div>
      </form>
      <ErrorText error={error} />
      {!items ? (
        <Skeleton />
      ) : !items.length ? (
        <EmptyState icon="history" title={t('No comments or changes yet')} />
      ) : (
        <ul className="cr-tl">
          {items.map((i) => (
            <li key={i.key}>
              <span className="cr-tl__dot">{i.kind === 'comment' && i.who ? <Avatar name={i.who} size="sm" /> : <Icon name={ICON[i.kind]} size={14} />}</span>
              <div className="cr-tl__event">
                <b>{i.who ?? '—'}</b> {i.kind !== 'comment' && <Badge tone={TONE[i.kind]}>{t(i.kind)}</Badge>}
                <span className="cr-tl__time">{dateTime(i.at)}</span>
                <div className={i.kind === 'comment' ? 'cr-comment cr-tl__text' : 'cr-tl__text'} style={i.kind === 'comment' ? { padding: 'var(--space-2) var(--space-3)' } : undefined}>
                  {i.text}
                </div>
                {i.removable && i.commentId !== null && (
                  <div className="cr-tl__actions">
                    <Button type="button" variant="ghost" size="sm" icon="trash-2" onClick={() => onRemove(i.commentId as number)}>
                      {t('Delete')}
                    </Button>
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
