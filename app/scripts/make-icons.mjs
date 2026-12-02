// The app icons, drawn from one geometry with no third-party assets or packages: a euro sign
// (an open ring with two bars) in white on the accent of src/styles/tokens.css (#3b5bdb), the
// same as the in-app LogoMark. Writes public/icon.svg (any size, rounded),
// public/icon-maskable.svg, and PNGs rasterised here with 8×8 supersampling and encoded with
// node:zlib: icon-192.png, icon-512.png (rounded, transparent corners), icon-maskable-512.png
// (full bleed, the sign inside the 80% safe circle) and apple-touch-icon.png (180, full bleed;
// iOS rounds it). Run: npm run icons
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public')
const INK = [0x3b, 0x5b, 0xdb] // --color-accent
const PAPER = [0xff, 0xff, 0xff] // --color-on-accent

// The sign on a 512 canvas at scale 1: a ring open to the right and two bars through its left.
const RING = { r: 128, w: 46, gap: 42 } // centre-line radius, stroke, half the opening in degrees
const BAR = { h: 32, dy: 34, left: -190, right: 40 } // relative to the ring's centre
function sign(scale) {
  const rOut = (RING.r + RING.w / 2) * scale
  const rIn = (RING.r - RING.w / 2) * scale
  const gap = (RING.gap * Math.PI) / 180
  const bar = { h: BAR.h * scale, dy: BAR.dy * scale, left: BAR.left * scale, right: BAR.right * scale }
  // centre the drawing's bounding box on the canvas
  const minX = Math.min(bar.left, -rOut)
  const maxX = Math.max(bar.right, rOut * Math.cos(gap))
  const cx = 256 - (minX + maxX) / 2
  const cy = 256
  return { cx, cy, rOut, rIn, gap, bar }
}

function inSign(s, x, y) {
  const dx = x - s.cx
  const dy = y - s.cy
  const d = Math.hypot(dx, dy)
  if (d >= s.rIn && d <= s.rOut && Math.abs(Math.atan2(dy, dx)) >= s.gap) return true
  const bx = dx >= s.bar.left && dx <= s.bar.right
  return bx && (Math.abs(dy + s.bar.dy) <= s.bar.h / 2 || Math.abs(dy - s.bar.dy) <= s.bar.h / 2)
}

function inRoundedRect(x, y, size, radius) {
  if (x < 0 || y < 0 || x > size || y > size) return false
  const qx = Math.min(x, size - x)
  const qy = Math.min(y, size - y)
  if (qx >= radius || qy >= radius) return true
  return Math.hypot(radius - qx, radius - qy) <= radius
}

function svg(s, radius) {
  const p = (a, r) => `${(s.cx + r * Math.cos(a)).toFixed(2)} ${(s.cy + r * Math.sin(a)).toFixed(2)}`
  const ring = `M${p(-s.gap, s.rOut)}A${s.rOut.toFixed(2)} ${s.rOut.toFixed(2)} 0 1 0 ${p(s.gap, s.rOut)}` +
    `L${p(s.gap, s.rIn)}A${s.rIn.toFixed(2)} ${s.rIn.toFixed(2)} 0 1 1 ${p(-s.gap, s.rIn)}Z`
  const bar = (dy) => `<rect x="${(s.cx + s.bar.left).toFixed(2)}" y="${(s.cy + dy - s.bar.h / 2).toFixed(2)}" ` +
    `width="${(s.bar.right - s.bar.left).toFixed(2)}" height="${s.bar.h.toFixed(2)}"/>`
  const hex = (c) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512"${radius ? ` rx="${radius}"` : ''} fill="${hex(INK)}"/>` +
    `<g fill="${hex(PAPER)}"><path d="${ring}"/>${bar(-s.bar.dy)}${bar(s.bar.dy)}</g></svg>\n`
}

function raster(px, s, radius) {
  const N = 8
  const k = 512 / px
  const rgba = Buffer.alloc(px * px * 4)
  for (let j = 0; j < px; j++) {
    for (let i = 0; i < px; i++) {
      let inBg = 0
      let inFg = 0
      for (let sj = 0; sj < N; sj++) {
        for (let si = 0; si < N; si++) {
          const x = (i + (si + 0.5) / N) * k
          const y = (j + (sj + 0.5) / N) * k
          if (!inRoundedRect(x, y, 512, radius)) continue
          inBg++
          if (inSign(s, x, y)) inFg++
        }
      }
      const o = (j * px + i) * 4
      if (inBg === 0) continue
      const f = inFg / inBg
      for (let c = 0; c < 3; c++) rgba[o + c] = Math.round(INK[c] * (1 - f) + PAPER[c] * f)
      rgba[o + 3] = Math.round((255 * inBg) / (N * N))
    }
  }
  return png(px, rgba)
}

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'ascii')
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, tail])
}
function png(px, rgba) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(px, 0)
  ihdr.writeUInt32BE(px, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const rows = Buffer.alloc(px * (px * 4 + 1))
  for (let j = 0; j < px; j++) rgba.copy(rows, j * (px * 4 + 1) + 1, j * px * 4, (j + 1) * px * 4) // filter 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ])
}

const RADIUS = 112
const full = sign(1)
const safe = sign(0.72) // the maskable safe zone is a circle of 40% of the size around the centre
writeFileSync(join(OUT, 'icon.svg'), svg(full, RADIUS))
writeFileSync(join(OUT, 'icon-maskable.svg'), svg(safe, 0))
writeFileSync(join(OUT, 'icon-192.png'), raster(192, full, RADIUS))
writeFileSync(join(OUT, 'icon-512.png'), raster(512, full, RADIUS))
writeFileSync(join(OUT, 'icon-maskable-512.png'), raster(512, safe, 0))
writeFileSync(join(OUT, 'apple-touch-icon.png'), raster(180, sign(0.86), 0))
console.log('icons written to', OUT)
