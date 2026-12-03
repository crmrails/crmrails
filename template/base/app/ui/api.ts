// Typed client for the server. Usage in a page:
//   const contacts = useQuery(() => call(client.api.contacts.$get({ query: {} })))
//   await call(client.api.contacts.$post({ json: { name } }))
import { hc, type ClientResponse } from 'hono/client'
import type { Api } from '../api'
import { translateError } from '../i18n'

export const client = hc<Api>('/')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyResponse = ClientResponse<any, any, any>
type Body<R> = R extends ClientResponse<infer T, any, any> ? T : never
/** Success body only: validation failures and { error } bodies are thrown, never returned. */
type Ok<R> = Exclude<Body<R>, { success: false } | { error: string }>

/** Await a client call; throws an Error with the server's message (translated, see app/i18n.ts) when the request failed. */
export async function call<R extends AnyResponse>(request: Promise<R>): Promise<Ok<R>> {
  const res = await request
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message = body?.error?.message ?? body?.error ?? `request failed (${res.status})`
    if (res.status === 401) window.dispatchEvent(new Event('crmrails:signed-out'))
    throw new Error(translateError(typeof message === 'string' ? message : 'invalid input'))
  }
  return body as Ok<R>
}
