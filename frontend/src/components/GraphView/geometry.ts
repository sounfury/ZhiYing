/** 图谱共享几何：文字尺寸缓存、零分配矩形避让、连线包围盒与累计弧长缓存及相交判断。 */
export type Point = { x: number; y: number }
export type Box = { x1: number; y1: number; x2: number; y2: number }
export const EDGE_LABEL_FONT = 11.5
export const nameFontSize = (importance: string) => (importance === 'main' ? 15 : importance === 'supporting' ? 13 : 11.5)
/** 亲疏档名字号：缩小时反向放大，画布与 PNG 导出（zoom=1）共用 */
export const ringLabelFont = (zoom: number) => 12 * Math.min(2.6, Math.max(1, 0.8 / zoom))

let context: CanvasRenderingContext2D | null = null
let lastFont = ''
const widthCache = new Map<string, number>()

/** 字体晚到加载完成后清空测量缓存，避免沿用回退字体的宽度。 */
export function clearTextWidthCache(): void {
  widthCache.clear()
  lastFont = ''
}

export function textWidth(text: string, size: number, family = 'serif', weight = 400): number {
  const key = `${weight}|${size}|${family}|${text}`
  const cached = widthCache.get(key)
  if (cached !== undefined) return cached
  if (!context && typeof document !== 'undefined') context = document.createElement('canvas').getContext('2d')
  let width: number
  if (context) {
    const font = `${weight} ${size}px ${family}`
    if (font !== lastFont) {
      context.font = font
      lastFont = font
    }
    width = context.measureText(text).width
  } else {
    let units = 0
    for (let i = 0; i < text.length; i++) {
      const cp = text.codePointAt(i)!
      if (cp > 0xffff) i++
      units += cp <= 0xff ? 0.58 : 1
    }
    width = units * size
  }
  if (widthCache.size > 4096) widthCache.clear()
  widthCache.set(key, width)
  return width
}

export function boxAt(p: Point, w: number, h: number): Box {
  return { x1: p.x - w / 2, y1: p.y - h / 2, x2: p.x + w / 2, y2: p.y + h / 2 }
}

export function expand(b: Box, pad: number): Box {
  return { x1: b.x1 - pad, y1: b.y1 - pad, x2: b.x2 + pad, y2: b.y2 + pad }
}

export function overlaps(a: Box, b: Box): boolean {
  return a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1
}

export const distance = (a: Point, b: Point): number => {
  const dx = a.x - b.x
  const dy = a.y - b.y
  return Math.sqrt(dx * dx + dy * dy)
}

/** Liang–Barsky 裁剪（零临时对象分配）；沿矩形边界通过视为不进入内部。 */
export function segmentHitsBox(a: Point, b: Point, box: Box): boolean {
  const ax = a.x
  const ay = a.y
  const bx = b.x
  const by = b.y
  const x1 = box.x1
  const y1 = box.y1
  const x2 = box.x2
  const y2 = box.y2
  if ((ax <= x1 && bx <= x1) || (ax >= x2 && bx >= x2) || (ay <= y1 && by <= y1) || (ay >= y2 && by >= y2)) {
    return false
  }
  const ix1 = x1 + 0.1
  const iy1 = y1 + 0.1
  const ix2 = x2 - 0.1
  const iy2 = y2 - 0.1
  let lo = 0
  let hi = 1
  const dx = bx - ax
  const dy = by - ay
  if (dx > 1e-9) {
    const r1 = (ix1 - ax) / dx
    const r2 = (ix2 - ax) / dx
    if (r1 > lo) lo = r1
    if (r2 < hi) hi = r2
    if (lo > hi) return false
  } else if (dx < -1e-9) {
    const r1 = (ix1 - ax) / dx
    const r2 = (ix2 - ax) / dx
    if (r2 > lo) lo = r2
    if (r1 < hi) hi = r1
    if (lo > hi) return false
  } else if (ax < ix1 || ax > ix2) {
    return false
  }
  if (dy > 1e-9) {
    const r1 = (iy1 - ay) / dy
    const r2 = (iy2 - ay) / dy
    if (r1 > lo) lo = r1
    if (r2 < hi) hi = r2
    if (lo > hi) return false
  } else if (dy < -1e-9) {
    const r1 = (iy1 - ay) / dy
    const r2 = (iy2 - ay) / dy
    if (r2 > lo) lo = r2
    if (r1 < hi) hi = r1
    if (lo > hi) return false
  } else if (ay < iy1 || ay > iy2) {
    return false
  }
  return hi > 0 && lo < 1
}

const boundsCache = new WeakMap<Point[], Box>()
const chunksCache = new WeakMap<Point[], Float64Array>()
const lengthsCache = new WeakMap<Point[], Float64Array>()
const CHUNK_SEGMENTS = 8

/** 计算并缓存路径的轴对齐包围盒（用于布线与排字的 O(1) 粗筛）。 */
export function pathBounds(path: Point[]): Box {
  const cached = boundsCache.get(path)
  if (cached) return cached
  const n = path.length
  let x1 = Infinity
  let y1 = Infinity
  let x2 = -Infinity
  let y2 = -Infinity
  for (let i = 0; i < n; i++) {
    const p = path[i]
    if (p.x < x1) x1 = p.x
    if (p.x > x2) x2 = p.x
    if (p.y < y1) y1 = p.y
    if (p.y > y2) y2 = p.y
  }
  const box = { x1, y1, x2, y2 }
  boundsCache.set(path, box)
  return box
}

function getPathChunks(path: Point[]): Float64Array {
  const cached = chunksCache.get(path)
  if (cached) return cached
  const segCount = path.length - 1
  const chunkCount = Math.ceil(segCount / CHUNK_SEGMENTS)
  const chunks = new Float64Array(chunkCount * 4)
  for (let c = 0; c < chunkCount; c++) {
    const start = c * CHUNK_SEGMENTS
    const end = Math.min(start + CHUNK_SEGMENTS, segCount)
    let cx1 = Infinity
    let cy1 = Infinity
    let cx2 = -Infinity
    let cy2 = -Infinity
    for (let i = start; i <= end; i++) {
      const p = path[i]
      if (p.x < cx1) cx1 = p.x
      if (p.x > cx2) cx2 = p.x
      if (p.y < cy1) cy1 = p.y
      if (p.y > cy2) cy2 = p.y
    }
    const off = c * 4
    chunks[off] = cx1
    chunks[off + 1] = cy1
    chunks[off + 2] = cx2
    chunks[off + 3] = cy2
  }
  chunksCache.set(path, chunks)
  return chunks
}

function pathCumulativeLengths(path: Point[]): Float64Array {
  const cached = lengthsCache.get(path)
  if (cached) return cached
  const n = path.length
  const lens = new Float64Array(n)
  let total = 0
  for (let i = 1; i < n; i++) {
    const dx = path[i].x - path[i - 1].x
    const dy = path[i].y - path[i - 1].y
    total += Math.sqrt(dx * dx + dy * dy)
    lens[i] = total
  }
  lengthsCache.set(path, lens)
  return lens
}

export function pathHitsBox(path: Point[], box: Box): boolean {
  const n = path.length
  if (n < 2) return false
  const bbox = pathBounds(path)
  const bx1 = box.x1
  const by1 = box.y1
  const bx2 = box.x2
  const by2 = box.y2
  if (bbox.x2 <= bx1 || bbox.x1 >= bx2 || bbox.y2 <= by1 || bbox.y1 >= by2) return false
  if (n >= CHUNK_SEGMENTS * 3) {
    const chunks = getPathChunks(path)
    const segCount = n - 1
    const chunkCount = chunks.length >> 2
    for (let c = 0; c < chunkCount; c++) {
      const off = c * 4
      if (chunks[off + 2] <= bx1 || chunks[off] >= bx2 || chunks[off + 3] <= by1 || chunks[off + 1] >= by2) continue
      const start = c * CHUNK_SEGMENTS + 1
      const end = Math.min(start + CHUNK_SEGMENTS - 1, segCount)
      for (let i = start; i <= end; i++) {
        if (segmentHitsBox(path[i - 1], path[i], box)) return true
      }
    }
    return false
  }
  for (let i = 1; i < n; i++) {
    if (segmentHitsBox(path[i - 1], path[i], box)) return true
  }
  return false
}

export function pathLength(path: Point[]): number {
  if (path.length < 2) return 0
  const lens = pathCumulativeLengths(path)
  return lens[lens.length - 1]
}

export function pathPoint(path: Point[], ratio: number): Point {
  const n = path.length
  if (n === 0) return { x: 0, y: 0 }
  if (n === 1) return path[0]
  if (n === 2) {
    return {
      x: path[0].x + (path[1].x - path[0].x) * ratio,
      y: path[0].y + (path[1].y - path[0].y) * ratio,
    }
  }
  const lens = pathCumulativeLengths(path)
  const target = lens[n - 1] * ratio
  let lo = 1
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (lens[mid] < target) lo = mid + 1
    else hi = mid
  }
  const prevLen = lens[lo - 1]
  const segLen = lens[lo] - prevLen
  if (segLen <= 0) return path[lo]
  const t = (target - prevLen) / segLen
  const p0 = path[lo - 1]
  const p1 = path[lo]
  return { x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t }
}

export function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
  const ax = a.x
  const ay = a.y
  const bx = b.x
  const by = b.y
  const cx = c.x
  const cy = c.y
  const dx = d.x
  const dy = d.y
  if (
    (ax > bx ? ax : bx) < (cx < dx ? cx : dx) ||
    (cx > dx ? cx : dx) < (ax < bx ? ax : bx) ||
    (ay > by ? ay : by) < (cy < dy ? cy : dy) ||
    (cy > dy ? cy : dy) < (ay < by ? ay : by)
  ) {
    return false
  }
  const abx = bx - ax
  const aby = by - ay
  const c1 = abx * (cy - ay) - aby * (cx - ax)
  const c2 = abx * (dy - ay) - aby * (dx - ax)
  if (c1 * c2 >= -1e-6) return false
  const cdx = dx - cx
  const cdy = dy - cy
  const c3 = cdx * (ay - cy) - cdy * (ax - cx)
  const c4 = cdx * (by - cy) - cdy * (bx - cx)
  return c3 * c4 < -1e-6
}

/** 相近且同向的路段共享了多少长度；普通交叉只在一点相遇，不算重叠。 */
export function sharedLength(a: Point, b: Point, c: Point, d: Point): number {
  const ax = a.x
  const ay = a.y
  const bx = b.x
  const by = b.y
  const cx = c.x
  const cy = c.y
  const dx = d.x
  const dy = d.y
  if (
    (ax > bx ? ax : bx) + 9 < (cx < dx ? cx : dx) ||
    (cx > dx ? cx : dx) + 9 < (ax < bx ? ax : bx) ||
    (ay > by ? ay : by) + 9 < (cy < dy ? cy : dy) ||
    (cy > dy ? cy : dy) + 9 < (ay < by ? ay : by)
  ) {
    return 0
  }
  const abx = bx - ax
  const aby = by - ay
  const cdx = dx - cx
  const cdy = dy - cy
  const len = Math.sqrt(abx * abx + aby * aby)
  const other = Math.sqrt(cdx * cdx + cdy * cdy)
  if (!len || !other) return 0
  const ux = abx / len
  const uy = aby / len
  const alignment = Math.abs((ux * cdx + uy * cdy) / other)
  if (alignment < 0.985) return 0
  const normalC = Math.abs(ux * (cy - ay) - uy * (cx - ax))
  const normalD = Math.abs(ux * (dy - ay) - uy * (dx - ax))
  if (normalC > 9 || normalD > 9) return 0
  const t1 = ux * (cx - ax) + uy * (cy - ay)
  const t2 = ux * (dx - ax) + uy * (dy - ay)
  const lo = t1 < t2 ? t1 : t2
  const hi = t1 > t2 ? t1 : t2
  const start = lo > 0 ? lo : 0
  const end = hi < len ? hi : len
  return end > start ? end - start : 0
}
