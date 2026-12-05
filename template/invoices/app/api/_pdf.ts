// A small PDF writer (crmrails add invoices): A4 pages of text and lines in Helvetica, no dependencies.
//   const pdf = new Pdf()
//   pdf.text(50, 790, 'Invoice INV-2026-0001', { size: 18, bold: true })
//   pdf.text(545, 790, '$1,234.56', { align: 'right' })
//   pdf.line(50, 760, 545, 760)
//   return new Response(pdf.bytes(), { headers: { 'content-type': 'application/pdf' } })
// Coordinates are points from the bottom left (A4 = 595 × 842). Text is drawn with the PDF's built-in fonts in the Windows
// Latin encoding: English, Spanish, German, Portuguese and French print as written, the euro sign too; Cyrillic letters
// are written in Latin letters (Счёт → Schyot); other characters become '?'. The printable HTML page shows every script.

export const PAGE = { width: 595, height: 842 }

type TextOptions = { size?: number; bold?: boolean; align?: 'left' | 'right' }

// Helvetica widths in thousandths of the font size (its metrics file) for the printable ASCII range, space to tilde.
const WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667,
  556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500,
  500, 334, 260, 334, 584,
]

// Windows Latin (WinAnsiEncoding) bytes 0x80–0x9F; 0xA0–0xFF are the same as Unicode.
const WIN: Record<string, number> = {
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e,
  '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f,
}
const CYRILLIC: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya', і: 'i', ї: 'yi', є: 'ye', ґ: 'g',
}

/** The text as WinAnsi bytes: spaces of every kind as a space, Cyrillic in Latin letters, anything else unknown as '?'. */
export function winAnsi(text: string): number[] {
  const out: number[] = []
  for (const ch of text.normalize('NFC')) {
    const code = ch.codePointAt(0) ?? 63
    if (code === 0x202f || code === 0x2009 || code === 0x2007) out.push(0xa0)
    else if (code >= 32 && code < 127) out.push(code)
    else if (code >= 0xa0 && code <= 0xff) out.push(code)
    else if (WIN[ch] !== undefined) out.push(WIN[ch])
    else if (CYRILLIC[ch.toLowerCase()] !== undefined) {
      const latin = CYRILLIC[ch.toLowerCase()]
      const cased = ch === ch.toLowerCase() ? latin : latin.charAt(0).toUpperCase() + latin.slice(1)
      for (const c of cased) out.push(c.charCodeAt(0))
    } else if (code === 0x2212) out.push(45)
    else out.push(63)
  }
  return out
}

/** The width of a text in points, near enough to right-align numbers and cut long descriptions. */
export function widthOf(text: string, size = 10, bold = false) {
  let units = 0
  for (const b of winAnsi(text)) units += b >= 32 && b < 127 ? WIDTHS[b - 32] : b === 0xa0 ? 278 : 556
  return (units * size * (bold ? 1.06 : 1)) / 1000
}

/** The text shortened with '…' to fit `width` points. */
export function fit(text: string, width: number, size = 10, bold = false) {
  if (widthOf(text, size, bold) <= width) return text
  let s = text
  while (s.length > 1 && widthOf(s + '…', size, bold) > width) s = s.slice(0, -1)
  return s.trimEnd() + '…'
}

/** A PDF string literal: (text) with \, ( and ) escaped and bytes outside ASCII as octal. */
function literal(text: string) {
  let s = '('
  for (const b of winAnsi(text)) {
    if (b === 0x5c || b === 0x28 || b === 0x29) s += '\\' + String.fromCharCode(b)
    else if (b < 32 || b > 126) s += '\\' + b.toString(8).padStart(3, '0')
    else s += String.fromCharCode(b)
  }
  return s + ')'
}

const num = (n: number) => (Math.round(n * 100) / 100).toString()

export class Pdf {
  private pages: string[][] = []

  constructor() {
    this.newPage()
  }

  /** Start a new page; later text and lines go on it. */
  newPage() {
    this.pages.push([])
  }

  private get ops() {
    return this.pages[this.pages.length - 1]
  }

  text(x: number, y: number, text: string, { size = 10, bold = false, align = 'left' }: TextOptions = {}) {
    if (!text) return
    const left = align === 'right' ? x - widthOf(text, size, bold) : x
    this.ops.push(`BT /${bold ? 'F2' : 'F1'} ${num(size)} Tf ${num(left)} ${num(y)} Td ${literal(text)} Tj ET`)
  }

  line(x1: number, y1: number, x2: number, y2: number, width = 0.5) {
    this.ops.push(`${num(width)} w ${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S`)
  }

  /** The finished file. */
  bytes(): Uint8Array {
    const objects: string[] = []
    const add = (body: string) => objects.push(body) // object n is objects[n - 1]
    add('<< /Type /Catalog /Pages 2 0 R >>')
    add('') // the page tree, filled in below
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>')
    const kids: number[] = []
    for (const ops of this.pages) {
      const content = ops.join('\n')
      add(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`)
      const contentId = objects.length
      add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`)
      kids.push(objects.length)
    }
    objects[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`
    let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'
    const offsets: number[] = []
    objects.forEach((body, i) => {
      offsets.push(Buffer.byteLength(out, 'latin1'))
      out += `${i + 1} 0 obj\n${body}\nendobj\n`
    })
    const xref = Buffer.byteLength(out, 'latin1')
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
    return new Uint8Array(Buffer.from(out, 'latin1'))
  }
}
