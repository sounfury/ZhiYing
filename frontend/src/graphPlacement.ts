/** 势力块内人物位置的纯计算细化：同组同环换座、拓扑松弛及节点 / 名字避碰；不负责区块装箱、路由或连线标签。 */
import type { GraphEdge } from './api/graph'
import type { Point } from './graphLayout'

export type PlacementNode = {
  id: string
  radius: number
  /** 名字实际或保守估算的完整宽高；名字居中放在节点下方。 */
  nameWidth: number
  nameHeight: number
  nameGap?: number
}

export type RefinePlacementInput = {
  positions: ReadonlyMap<string, Point>
  nodes: readonly PlacementNode[]
  edges: readonly Pick<GraphEdge, 'person_a' | 'person_b'>[]
  /** 只有同组人物换座、相互吸引；跨组边由路由层处理。 */
  groups: ReadonlyMap<string, string>
  /** 固定在输入坐标；势力块逐块调用时传核心人物。 */
  fixedCenter?: string | null
}

type Box = { left: number; top: number; right: number; bottom: number }
type Item = PlacementNode & { seed: Point; point: Point; group: string; fixed: boolean }
type Link = { a: Item; b: Item; ai: number; bi: number }
const GAP = 8
const HALF_GAP = GAP / 2
const RELAX_STEPS = 80
const SWAP_BUDGET = 256
// 总几何工作量也限额，避免大图 / 稠密图在主线程跑满所有迭代。
const SWAP_WORK = 300000
const RELAX_WORK = 600000
const compareId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function footprints(n: PlacementNode, p: Point): Box[] {
  const r = n.radius + 2
  const boxes: Box[] = [{ left: p.x - r, top: p.y - r, right: p.x + r, bottom: p.y + r }]
  if (n.nameWidth > 0 && n.nameHeight > 0) {
    const top = p.y + n.radius + (n.nameGap ?? 3)
    const halfW = n.nameWidth / 2 + 3
    boxes.push({ left: p.x - halfW, top, right: p.x + halfW, bottom: top + n.nameHeight + 3 })
  }
  return boxes
}

function overlapMin(a: Box, b: Box): number {
  const x = (a.right < b.right ? a.right : b.right) - (a.left > b.left ? a.left : b.left) + GAP
  if (x <= 0) return 0
  const y = (a.bottom < b.bottom ? a.bottom : b.bottom) - (a.top > b.top ? a.top : b.top) + GAP
  if (y <= 0) return 0
  return x < y ? x : y
}

function overlap(a: Box, b: Box): Point | null {
  const x = (a.right < b.right ? a.right : b.right) - (a.left > b.left ? a.left : b.left) + GAP
  if (x <= 0) return null
  const y = (a.bottom < b.bottom ? a.bottom : b.bottom) - (a.top > b.top ? a.top : b.top) + GAP
  return y > 0 ? { x, y } : null
}

function constrain(item: Item, p: Point): Point {
  return item.fixed ? { x: item.seed.x, y: item.seed.y } : p
}

function crosses(a: Link, b: Link): boolean {
  if (a.a === b.a || a.a === b.b || a.b === b.a || a.b === b.b) return false
  const p1 = a.a.point
  const p2 = a.b.point
  const p3 = b.a.point
  const p4 = b.b.point
  if (
    (p1.x > p2.x ? p1.x : p2.x) < (p3.x < p4.x ? p3.x : p4.x) ||
    (p3.x > p4.x ? p3.x : p4.x) < (p1.x < p2.x ? p1.x : p2.x) ||
    (p1.y > p2.y ? p1.y : p2.y) < (p3.y < p4.y ? p3.y : p4.y) ||
    (p3.y > p4.y ? p3.y : p4.y) < (p1.y < p2.y ? p1.y : p2.y)
  ) {
    return false
  }
  const abx = p2.x - p1.x
  const aby = p2.y - p1.y
  const c1 = abx * (p3.y - p1.y) - aby * (p3.x - p1.x)
  const c2 = abx * (p4.y - p1.y) - aby * (p4.x - p1.x)
  if (c1 * c2 >= -1e-6) return false
  const cdx = p4.x - p3.x
  const cdy = p4.y - p3.y
  const c3 = cdx * (p1.y - p3.y) - cdy * (p1.x - p3.x)
  const c4 = cdx * (p2.y - p3.y) - cdy * (p2.x - p3.x)
  return c3 * c4 < -1e-6
}

/** 线段与扩展矩形的内部相交，包含共线遮挡，但不把共用端点当成遮挡。 */
function through(a: Point, b: Point, box: Box): boolean {
  const ax = a.x
  const ay = a.y
  const bx = b.x
  const by = b.y
  const left = box.left - HALF_GAP
  const right = box.right + HALF_GAP
  const top = box.top - HALF_GAP
  const bottom = box.bottom + HALF_GAP
  if ((ax <= left && bx <= left) || (ax >= right && bx >= right) || (ay <= top && by <= top) || (ay >= bottom && by >= bottom)) {
    return false
  }
  let lo = 0
  let hi = 1
  const dx = bx - ax
  const dy = by - ay
  if (dx > 1e-9) {
    const t1 = (left - ax) / dx
    const t2 = (right - ax) / dx
    if (t1 > lo) lo = t1
    if (t2 < hi) hi = t2
    if (lo >= hi) return false
  } else if (dx < -1e-9) {
    const t1 = (left - ax) / dx
    const t2 = (right - ax) / dx
    if (t2 > lo) lo = t2
    if (t1 < hi) hi = t1
    if (lo >= hi) return false
  } else if (ax <= left || ax >= right) {
    return false
  }
  if (dy > 1e-9) {
    const t1 = (top - ay) / dy
    const t2 = (bottom - ay) / dy
    if (t1 > lo) lo = t1
    if (t2 < hi) hi = t2
  } else if (dy < -1e-9) {
    const t1 = (top - ay) / dy
    const t2 = (bottom - ay) / dy
    if (t2 > lo) lo = t2
    if (t1 < hi) hi = t1
  } else if (ay <= top || ay >= bottom) {
    return false
  }
  return lo < hi && hi > 0 && lo < 1
}

function cost(items: Item[], links: Link[]): number {
  const n = items.length
  const boxes: Box[][] = new Array(n)
  let value = 0
  for (let i = 0; i < n; i++) {
    const item = items[i]
    boxes[i] = footprints(item, item.point)
    const dx = item.point.x - item.seed.x
    const dy = item.point.y - item.seed.y
    value += 0.015 * (dx * dx + dy * dy)
  }
  for (let i = 0; i < n; i++) {
    const bi = boxes[i]
    for (let j = i + 1; j < n; j++) {
      const bj = boxes[j]
      for (let ai = 0; ai < bi.length; ai++) {
        for (let bji = 0; bji < bj.length; bji++) {
          const m = overlapMin(bi[ai], bj[bji])
          if (m > 0) value += 100000 + 50 * m * m
        }
      }
    }
  }
  const m = links.length
  for (let i = 0; i < m; i++) {
    const e = links[i]
    const dx = e.a.point.x - e.b.point.x
    const dy = e.a.point.y - e.b.point.y
    value += 0.02 * (dx * dx + dy * dy)
    for (let j = i + 1; j < m; j++) {
      if (crosses(e, links[j])) value += 20000
    }
    for (let j = 0; j < n; j++) {
      if (items[j] === e.a || items[j] === e.b) continue
      const bj = boxes[j]
      for (let k = 0; k < bj.length; k++) {
        if (through(e.a.point, e.b.point, bj[k])) {
          value += 12000
          break
        }
      }
    }
  }
  return value
}

/** 只交换同组、近似同半径的座位，不把远亲换进内环。 */
function reorder(items: Item[], links: Link[]) {
  const groups = new Map<string, Item[]>()
  for (const n of items) {
    let list = groups.get(n.group)
    if (!list) {
      list = []
      groups.set(n.group, list)
    }
    list.push(n)
  }
  for (const members of groups.values()) {
    if (members.length < 3) continue
    const fixed = members.find((n) => n.fixed)
    const origin = fixed?.seed ?? {
      x: members.reduce((s, n) => s + n.seed.x, 0) / members.length,
      y: members.reduce((s, n) => s + n.seed.y, 0) / members.length,
    }
    const radii = members.map((n) => {
      const dx = n.seed.x - origin.x
      const dy = n.seed.y - origin.y
      return Math.sqrt(dx * dx + dy * dy)
    })
    const localLinks = links.filter((e) => e.a.group === members[0].group)
    const work = members.length ** 2 + localLinks.length ** 2 + members.length * localLinks.length
    const budget = Math.min(SWAP_BUDGET, Math.floor(SWAP_WORK / work))
    if (!budget) continue
    let best = cost(members, localLinks)
    let tries = 0
    for (let pass = 0; pass < 3 && tries < budget; pass++) {
      let changed = false
      for (let i = 0; i < members.length && tries < budget; i++) {
        const a = members[i]
        if (a.fixed) continue
        const ra = radii[i]
        for (let j = i + 1; j < members.length && tries < budget; j++) {
          const b = members[j]
          if (b.fixed || Math.abs(ra - radii[j]) > 24) continue
          const pa = a.point
          const pb = b.point
          tries++
          a.point = { x: pb.x, y: pb.y }
          b.point = { x: pa.x, y: pa.y }
          const next = cost(members, localLinks)
          if (next < best - 1e-6) {
            best = next
            changed = true
          } else {
            a.point = pa
            b.point = pb
          }
        }
      }
      if (!changed) break
    }
  }
}

function separate(items: Item[]) {
  const n = items.length
  const cache: Box[][] = new Array(n)
  for (let i = 0; i < n; i++) cache[i] = footprints(items[i], items[i].point)
  for (let i = 0; i < n; i++) {
    const a = items[i]
    for (let j = i + 1; j < n; j++) {
      const b = items[j]
      if (a.fixed && b.fixed) continue
      let aBoxes = cache[i]
      let bBoxes = cache[j]
      for (let ai = 0; ai < aBoxes.length; ai++) {
        for (let bi = 0; bi < bBoxes.length; bi++) {
          const ab = aBoxes[ai]
          const bb = bBoxes[bi]
          const d = overlap(ab, bb)
          if (!d) continue
          const horizontal = d.x < d.y
          const sign = horizontal
            ? ab.left + ab.right <= bb.left + bb.right
              ? -1
              : 1
            : ab.top + ab.bottom <= bb.top + bb.bottom
              ? -1
              : 1
          const shift = sign * ((horizontal ? d.x : d.y) + 0.5)
          const dx = horizontal ? shift : 0
          const dy = horizontal ? 0 : shift
          const share = a.fixed ? 0 : b.fixed ? 1 : 0.5
          a.point = constrain(a, { x: a.point.x + dx * share, y: a.point.y + dy * share })
          b.point = constrain(b, { x: b.point.x - dx * (1 - share), y: b.point.y - dy * (1 - share) })
          aBoxes = footprints(a, a.point)
          bBoxes = footprints(b, b.point)
          cache[i] = aBoxes
          cache[j] = bBoxes
        }
      }
    }
  }
}

function relax(items: Item[], links: Link[]) {
  const n = items.length
  let best = cost(items, links)
  let saved = items.map((item) => ({ x: item.point.x, y: item.point.y }))
  const work = n * n + n * links.length + links.length * links.length
  const steps = Math.max(8, Math.min(RELAX_STEPS, Math.floor(RELAX_WORK / work)))
  const fx = new Float64Array(n)
  const fy = new Float64Array(n)
  const boxes: Box[][] = new Array(n)

  for (let step = 0; step < steps; step++) {
    for (let i = 0; i < n; i++) {
      const item = items[i]
      fx[i] = (item.seed.x - item.point.x) * 0.025
      fy[i] = (item.seed.y - item.point.y) * 0.025
      boxes[i] = footprints(item, item.point)
    }
    for (let i = 0; i < n; i++) {
      const pa = items[i].point
      for (let j = i + 1; j < n; j++) {
        const pb = items[j].point
        const dx = pa.x - pb.x
        const dy = pa.y - pb.y
        const d2 = dx * dx + dy * dy
        if (d2 < 1e-12) continue // 重合点由矩形投影确定性分开。
        const d = Math.sqrt(d2)
        const push = Math.min(2, 2400 / d2) / d
        const px = dx * push
        const py = dy * push
        fx[i] += px
        fy[i] += py
        fx[j] -= px
        fy[j] -= py
      }
    }
    for (let li = 0; li < links.length; li++) {
      const e = links[li]
      const pa = e.a.point
      const pb = e.b.point
      const dx = pb.x - pa.x
      const dy = pb.y - pa.y
      const d = Math.sqrt(dx * dx + dy * dy)
      if (d < 1e-6) continue
      const pull = ((d - Math.max(100, e.a.radius + e.b.radius + 50)) * 0.035) / d
      fx[e.ai] += dx * pull
      fy[e.ai] += dy * pull
      fx[e.bi] -= dx * pull
      fy[e.bi] -= dy * pull
      const nx = -dy / d
      const ny = dx / d
      for (let ni = 0; ni < n; ni++) {
        if (ni === e.ai || ni === e.bi) continue
        const nBoxes = boxes[ni]
        for (let k = 0; k < nBoxes.length; k++) {
          const box = nBoxes[k]
          if (!through(pa, pb, box)) continue
          const cx = (box.left + box.right) / 2
          const cy = (box.top + box.bottom) / 2
          const side = (cx - pa.x) * nx + (cy - pa.y) * ny
          const half = (Math.abs(nx) * (box.right - box.left)) / 2 + (Math.abs(ny) * (box.bottom - box.top)) / 2
          // 完全共线也要选定一侧，否则三角形永远不能展开。
          const sign = Math.abs(side) > 1e-6 ? Math.sign(side) : compareId(items[ni].id, e.a.id) < 0 ? -1 : 1
          const push = sign * Math.min(10, Math.max(2, (half + GAP - Math.abs(side)) * 0.35))
          fx[ni] += nx * push
          fy[ni] += ny * push
          fx[e.ai] -= (nx * push) / 4
          fy[e.ai] -= (ny * push) / 4
          fx[e.bi] -= (nx * push) / 4
          fy[e.bi] -= (ny * push) / 4
        }
      }
    }
    for (let i = 0; i < n; i++) {
      const item = items[i]
      const mag = Math.sqrt(fx[i] * fx[i] + fy[i] * fy[i]) || 1
      const scale = mag > 10 ? 10 / mag : 1
      item.point = constrain(item, { x: item.point.x + fx[i] * scale, y: item.point.y + fy[i] * scale })
    }
    separate(items)
    if (step % 8 === 7 || step === steps - 1) {
      const next = cost(items, links)
      if (next < best) {
        best = next
        saved = items.map((item) => ({ x: item.point.x, y: item.point.y }))
      }
    }
  }
  for (let i = 0; i < n; i++) items[i].point = saved[i]
}

/** 剩余的接触逐个修复；至少存在一个外侧候选，长名字无需无限迭代。 */
function clearRemaining(items: Item[]) {
  const occupied: Box[] = []
  const order = [...items].sort((a, b) => Number(b.fixed) - Number(a.fixed) || compareId(a.id, b.id))
  for (const n of order) {
    const clear = (p: Point) => {
      const own = footprints(n, p)
      for (let i = 0; i < own.length; i++) {
        for (let j = 0; j < occupied.length; j++) {
          if (overlapMin(own[i], occupied[j]) > 0) return false
        }
      }
      return true
    }
    if (!n.fixed && !clear(n.point)) {
      const original = n.point
      const own = footprints(n, original)
      const candidates: Point[] = []
      for (const a of own) {
        for (const b of occupied) {
          candidates.push(
            { x: original.x + b.left - a.right - GAP - 1, y: original.y },
            { x: original.x + b.right - a.left + GAP + 1, y: original.y },
            { x: original.x, y: original.y + b.top - a.bottom - GAP - 1 },
            { x: original.x, y: original.y + b.bottom - a.top + GAP + 1 },
          )
        }
      }
      let best = Infinity
      for (const candidate of candidates) {
        const p = constrain(n, candidate)
        const dist2 = (p.x - original.x) ** 2 + (p.y - original.y) ** 2
        if (dist2 < best && clear(p)) {
          best = dist2
          n.point = p
        }
      }
    }
    for (const box of footprints(n, n.point)) occupied.push(box)
  }
}

/**
 * 有限、确定性的细化，输入不变，返回新 Map / Point；节点必须有有限输入坐标和非负尺寸。
 * 势力布局：每块在局部坐标中单独调用（固定 hub），随后按实际节点 + 名字边界装箱。
 * 多块不能以重叠的局部坐标同时调用；装箱后的块也不能沿用细化前的包围盒。
 * 清除全部足迹碰撞。
 */
export function refinePlacement(input: RefinePlacementInput): Map<string, Point> {
  const out = new Map([...input.positions].map(([id, p]) => [id, { ...p }]))
  const items: Item[] = [...input.nodes]
    .sort((a, b) => compareId(a.id, b.id))
    .filter((n) => out.has(n.id))
    .map((n) => ({
      ...n,
      seed: { ...out.get(n.id)! },
      point: { ...out.get(n.id)! },
      group: input.groups.get(n.id) ?? n.id,
      fixed: n.id === input.fixedCenter,
    }))
  const indexById = new Map(items.map((n, i) => [n.id, i]))
  const pairs = new Map<string, Link>()
  for (const edge of input.edges) {
    const aId = compareId(edge.person_a, edge.person_b) <= 0 ? edge.person_a : edge.person_b
    const bId = compareId(edge.person_a, edge.person_b) <= 0 ? edge.person_b : edge.person_a
    const ai = indexById.get(aId)
    const bi = indexById.get(bId)
    if (ai !== undefined && bi !== undefined && ai !== bi && items[ai].group === items[bi].group) {
      pairs.set(JSON.stringify([aId, bId]), { a: items[ai], b: items[bi], ai, bi })
    }
  }
  const links = [...pairs.entries()].sort(([a], [b]) => compareId(a, b)).map(([, e]) => e)
  if (items.length > 1) {
    reorder(items, links)
    relax(items, links)
    clearRemaining(items)
  }
  for (const n of items) out.set(n.id, { ...n.point })
  return out
}
