// The contentmap mark, drawn as geometry rather than traced from a bitmap, so
// it stays crisp at any size and weighs under 3 KB.
//
// Three layers, bottom to top: raw Markdown (loose lines), the schema (an even
// grid of dots), and the typed module the build emits (a solid block). The
// concept came from an image-generation round; this file is the source of
// truth. Run `node scripts/brand.mjs` after changing it.
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'

const r = n => Math.round(n * 10) / 10
const rhombus = (cx, cy, w) => ({ top: [cx, cy - w / 2], right: [cx + w, cy], bottom: [cx, cy + w / 2], left: [cx - w, cy] })
// u runs top->right, v runs top->left.
const at = (s, u, v) => [s.top[0] + u * (s.right[0] - s.top[0]) + v * (s.left[0] - s.top[0]),
                         s.top[1] + u * (s.right[1] - s.top[1]) + v * (s.left[1] - s.top[1])]
const poly = pts => pts.map(p => `${r(p[0])},${r(p[1])}`).join(' ')
const inside = (pt, pts) => {
  let c = false
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j]
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c
  }
  return c
}

function mark({ detail = true, id }) {
  const W = 40, T = 9.6
  const block = rhombus(64, 37, 37.5)
  const mid = rhombus(64, 66, W)
  const low = rhombus(64, 88, W)
  const down = p => [p[0], p[1] + T]
  const silhouette = [block.top, block.right, down(block.right), down(block.bottom), down(block.left), block.left]
  const midShape = [mid.top, mid.right, mid.bottom, mid.left]
  const sw = detail ? 2.4 : 6
  const out = []
  out.push(`<defs>` +
    `<linearGradient id="${id}t" x1="0" y1=".5" x2="1" y2=".5"><stop offset="0" stop-color="#14B8A6"/><stop offset="1" stop-color="#6366F1"/></linearGradient>` +
    `<linearGradient id="${id}l" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#0D9488"/><stop offset="1" stop-color="#2563EB"/></linearGradient>` +
    `<linearGradient id="${id}r" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#4F46E5"/><stop offset="1" stop-color="#4338CA"/></linearGradient>` +
    `</defs>`)
  const sheet = s => `<polygon class="p i" points="${poly([s.top, s.right, s.bottom, s.left])}" stroke-width="${sw}" stroke-linejoin="round"/>`
  out.push(sheet(low))
  if (detail) {
    // Raw Markdown: three loose lines, horizontal on screen, inside the part the middle sheet leaves visible.
    const rows = [[89.5, 40, 88], [94, 45, 83], [98.5, 52, 76]]
    for (const [i, [y, x0, x1]] of rows.entries()) {
      const pts = []
      for (let k = 0; k <= 16; k++) {
        const x = x0 + ((x1 - x0) * k) / 16
        pts.push([x, y + 1.25 * Math.sin((k / 16) * Math.PI * 3 + i * 1.3)])
      }
      const d = 'M' + pts.map(p => `${r(p[0])} ${r(p[1])}`).join('L')
      out.push(`<path class="i" d="${d}" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>`)
    }
  }
  out.push(sheet(mid))
  if (detail) {
    // The schema: an even grid of dots wherever the block leaves the sheet visible.
    const dots = []
    const n = 7
    for (let a = 1; a < n; a++) for (let b = 1; b < n; b++) {
      const p = at(mid, a / n, b / n)
      const clear = [[0, -2.6], [2.6, 0], [-2.6, 0], [0, 0]].every(([dx, dy]) => !inside([p[0] + dx, p[1] + dy], silhouette))
      if (clear && inside(p, midShape)) dots.push(`<circle cx="${r(p[0])}" cy="${r(p[1])}" r="1.4"/>`)
    }
    out.push(`<g class="f">${dots.join('')}</g>`)
  }
  const b = block
  const seam = p => [p[0] + 0.6, p[1]]
  out.push(`<polygon points="${poly([b.left, seam(b.bottom), seam(down(b.bottom)), down(b.left)])}" fill="url(#${id}l)"/>`)
  out.push(`<polygon points="${poly([b.bottom, b.right, down(b.right), down(b.bottom)])}" fill="url(#${id}r)"/>`)
  out.push(`<polygon points="${poly([b.top, b.right, b.bottom, b.left])}" fill="url(#${id}t)"/>`)
  return out.join('')
}

const style = (ink, paper, dark) =>
  `<style>.i{stroke:${ink}}.p{fill:${paper}}.f{fill:${ink}}` +
  (dark ? `@media (prefers-color-scheme:dark){.i{stroke:${dark[0]}}.p{fill:${dark[1]}}.f{fill:${dark[0]}}}` : '') + `</style>`
const svg = (body, size, label = true) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="${size}" height="${size}"${label ? ' role="img" aria-label="contentmap"' : ''}>${body}</svg>\n`

const site = join(import.meta.dirname, '..')
const dir = join(site, 'public')
mkdirSync(dir, { recursive: true })
writeFileSync(`${dir}/logo-light.svg`, svg(style('#0B0B0F', '#FFFFFF') + mark({ id: 'a' }), 128))
writeFileSync(`${dir}/logo-dark.svg`, svg(style('#E8EAF0', '#0B0B0F') + mark({ id: 'b' }), 128))
// Follows the viewer's colour scheme: for GitHub's README and anywhere else one file must serve both.
writeFileSync(`${dir}/logo.svg`, svg(style('#0B0B0F', '#FFFFFF', ['#E8EAF0', '#0B0B0F']) + mark({ id: 'c' }), 128))
// Favicon: no inner detail (it is lost below 32px), heavier strokes, follows the tab's scheme.
writeFileSync(`${dir}/favicon.svg`, svg(style('#0B0B0F', '#FFFFFF', ['#E8EAF0', '#0B0B0F']) + mark({ id: 'f', detail: false }), 32, false))

// Raster fallbacks, through sharp: an iOS home-screen icon and the social card.
await sharp(Buffer.from(svg(style('#0B0B0F', '#FFFFFF') + mark({ id: 'h' }), 180, false)), { density: 300 })
  .resize(180, 180).flatten({ background: '#FFFFFF' }).png({ palette: true, compressionLevel: 9 })
  .toFile(`${dir}/apple-touch-icon.png`)

const card = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<defs><radialGradient id="glow" cx="0.82" cy="0.1" r="0.9"><stop offset="0" stop-color="#14B8A6" stop-opacity="0.28"/><stop offset="0.5" stop-color="#6366F1" stop-opacity="0.12"/><stop offset="1" stop-color="#0B0B0F" stop-opacity="0"/></radialGradient>
<linearGradient id="word" x1="0" x2="1"><stop offset="0" stop-color="#5EEAD4"/><stop offset="1" stop-color="#A5B4FC"/></linearGradient></defs>
<rect width="1200" height="630" fill="#0B0B0F"/><rect width="1200" height="630" fill="url(#glow)"/>
<g transform="translate(760 110) scale(3.2)">${style('#E8EAF0', '#0B0B0F') + mark({ id: 'o' })}</g>
<text x="88" y="250" font-family="Inter, Helvetica Neue, Arial, sans-serif" font-size="92" font-weight="700" fill="#F4F5F8" letter-spacing="-3">contentmap</text>
<text x="92" y="330" font-family="Inter, Helvetica Neue, Arial, sans-serif" font-size="40" font-weight="500" fill="url(#word)">Your Markdown, as typed</text>
<text x="92" y="384" font-family="Inter, Helvetica Neue, Arial, sans-serif" font-size="40" font-weight="500" fill="url(#word)">TypeScript modules.</text>
<text x="92" y="520" font-family="JetBrains Mono, Menlo, monospace" font-size="28" fill="#9BA1B0">npm i contentmap</text>
</svg>`
await sharp(Buffer.from(card)).png({ palette: true, colors: 128, compressionLevel: 9 }).toFile(`${dir}/og.png`)
console.log('brand assets written to public/')
