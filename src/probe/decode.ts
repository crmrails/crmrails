// What a response says, whatever its format: the probe searches every answer for planted marker text, so a PDF, a ZIP
// (an .xlsx is one), a gzip body and text inside them are opened first. Used by probe.ts for every call.
import { gunzipSync, inflateRawSync, inflateSync } from 'node:zlib'

const latin1 = (b: Uint8Array) => Buffer.from(b).toString('latin1')

/** The text of every string a PDF content stream draws: (literal) and <hex> strings, the parts of a TJ array joined. */
function pdfStrings(content: string): string {
  const out: string[] = []
  let line = ''
  let depth = 0
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]
    if (ch === '[') depth++
    else if (ch === ']') {
      depth = Math.max(0, depth - 1)
      if (!depth && line) out.push(line), (line = '')
    } else if (ch === '(') {
      let s = ''
      let nest = 1
      for (i++; i < content.length && nest; i++) {
        const c = content[i]
        if (c === '\\') {
          const n = content[++i]
          if (/[0-7]/.test(n)) {
            let oct = n
            while (oct.length < 3 && /[0-7]/.test(content[i + 1])) oct += content[++i]
            s += String.fromCharCode(parseInt(oct, 8))
          } else s += n === 'n' ? '\n' : n === 'r' ? '\r' : n === 't' ? '\t' : n === '\n' ? '' : n
          continue
        }
        if (c === '(') nest++
        if (c === ')' && !--nest) break
        s += c
      }
      if (depth) line += s
      else out.push(s)
    } else if (ch === '<' && content[i + 1] !== '<') {
      const end = content.indexOf('>', i)
      if (end < 0) break
      const hex = content.slice(i + 1, end).replace(/\s+/g, '')
      i = end
      if (!/^[0-9a-fA-F]*$/.test(hex)) continue
      const bytes = Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex')
      const s = bytes[0] === 0xfe && bytes[1] === 0xff ? bytes.subarray(2).swap16().toString('utf16le') : bytes.toString('latin1')
      if (depth) line += s
      else out.push(s)
    }
  }
  if (line) out.push(line)
  return out.join('\n')
}

/** Every stream of a PDF, inflated when it is compressed, with the strings it draws. */
function pdfText(buf: Uint8Array): string {
  const raw = latin1(buf)
  const out: string[] = []
  const re = /stream\r?\n/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length
    const end = raw.indexOf('endstream', start)
    if (end < 0) break
    const bytes = buf.subarray(start, end)
    let content = latin1(bytes)
    for (const inflate of [inflateSync, inflateRawSync]) {
      try {
        content = inflate(bytes).toString('latin1')
        break
      } catch {}
    }
    out.push(content, pdfStrings(content))
    re.lastIndex = end
  }
  return out.join('\n')
}

/** The files of a ZIP archive (stored or deflated), each decoded in turn. */
function zipText(buf: Uint8Array, depth: number): string {
  const b = Buffer.from(buf)
  let eocd = -1
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return ''
  const count = b.readUInt16LE(eocd + 10)
  let at = b.readUInt32LE(eocd + 16)
  const out: string[] = []
  for (let n = 0; n < count && at + 46 <= b.length && b.readUInt32LE(at) === 0x02014b50; n++) {
    const method = b.readUInt16LE(at + 10)
    const size = b.readUInt32LE(at + 20)
    const nameLen = b.readUInt16LE(at + 28)
    const local = b.readUInt32LE(at + 42)
    out.push(b.subarray(at + 46, at + 46 + nameLen).toString('utf8'))
    at += 46 + nameLen + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32)
    if (local + 30 > b.length || b.readUInt32LE(local) !== 0x04034b50) continue
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28)
    const data = b.subarray(start, start + size)
    try {
      out.push(decodeBody(method === 8 ? inflateRawSync(data) : data, depth + 1))
    } catch {}
  }
  return out.join('\n')
}

/** The body as text, with what a PDF, ZIP or gzip inside it says appended. */
export function decodeBody(buf: Uint8Array, depth = 0): string {
  const text = new TextDecoder().decode(buf)
  if (depth > 3 || buf.length < 4) return text
  const extra: string[] = []
  try {
    if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) extra.push(zipText(buf, depth))
    else if (buf[0] === 0x1f && buf[1] === 0x8b) extra.push(decodeBody(gunzipSync(buf), depth + 1))
    else if (text.startsWith('%PDF')) extra.push(pdfText(buf))
  } catch {}
  return extra.length ? `${text}\n${extra.join('\n')}` : text
}
