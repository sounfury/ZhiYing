/**
 * 为关系边选择可辨认的路径：优先直线；穿过沿途人物或与同一对人物的另一条线重叠时才曲线绕行。
 * 姓名只是软障碍：小弯能让开就让，否则保持直线，由 labels.ts 把姓名挪到没线的一侧。
 */
import type { SceneEdge, SceneNode } from './types'
import { graphLabel } from '../personUtils'
import {
  boxAt,
  distance,
  expand,
  nameFontSize,
  overlaps,
  pathBounds,
  pathHitsBox,
  pathLength,
  segmentHitsBox,
  segmentsCross,
  sharedLength,
  textWidth,
  type Box,
  type Point,
} from './geometry'
import { sampleCurve } from './curveGeometry'

type Obstacle = { owner: string; box: Box; name: boolean }
type RoutedEntry = { source: string; target: string; path: Point[]; bbox: Box }

/** 压过一个别人的姓名，相当于多绕这么长的路：只值得用平缓的弯去换。 */
const NAME_COST = 60
const HARDNESS_ORDER = { hard: 0, medium: 1, soft: 2 } as const

export function nodeObstacles(nodes: SceneNode[]): Obstacle[] {
  return nodes.flatMap((n) => {
    const fs = nameFontSize(n.node.importance)
    return [
      { owner: n.id, box: boxAt(n, n.r * 2 + 20, n.r * 2 + 20), name: false },
      {
        owner: n.id,
        box: boxAt({ x: n.x, y: n.y + n.r + 3 + fs / 2 }, textWidth(graphLabel(n.node), fs) + 16, fs + 14),
        name: true,
      },
    ]
  })
}

/** 与渲染端使用同一条平滑曲线，避免文字定位和避障检查偏离画出来的线。 */
function renderedPath(vertices: Point[], source: SceneNode, target: SceneNode): Point[] {
  const clip = (n: SceneNode, toward: Point): Point => {
    const len = distance(n, toward) || 1
    return { x: n.x + ((toward.x - n.x) * n.r) / len, y: n.y + ((toward.y - n.y) * n.r) / len }
  }
  const path = vertices.slice()
  path[0] = clip(source, vertices[1])
  path[path.length - 1] = clip(target, vertices[vertices.length - 2])
  return sampleCurve(path)
}

function buildSkeleton(path: Point[]): Point[] {
  const n = path.length
  if (n <= 2) return path
  const out: Point[] = []
  for (let i = 0; i < n; i++) {
    if (i === 0 || i === n - 1 || i % 6 === 0) out.push(path[i])
  }
  return out
}

function pointInsideSorted(p: Point, boxes: Box[]): boolean {
  const x = p.x
  const y = p.y
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i]
    if (box.x1 >= x) break
    if (x < box.x2 && y > box.y1 && y < box.y2) return true
  }
  return false
}

/** boxes 按 x1 升序，扫描到 box.x1 >= segMaxX 即提前终止。 */
function segmentBlockedSorted(a: Point, b: Point, boxes: Box[]): boolean {
  const maxX = a.x > b.x ? a.x : b.x
  const minX = a.x < b.x ? a.x : b.x
  const maxY = a.y > b.y ? a.y : b.y
  const minY = a.y < b.y ? a.y : b.y
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i]
    if (box.x1 >= maxX) break
    if (box.x2 <= minX || box.y2 <= minY || box.y1 >= maxY) continue
    if (segmentHitsBox(a, b, box)) return true
  }
  return false
}

/** 无对象分配的最小二叉堆，供 Lazy Visibility A* 使用（确定性按 f → to → from 排序）。 */
class EdgeHeap {
  f: number[] = []
  g: number[] = []
  from: number[] = []
  to: number[] = []
  size = 0

  private less(i: number, j: number): boolean {
    const df = this.f[i] - this.f[j]
    if (df !== 0) return df < 0
    const dt = this.to[i] - this.to[j]
    return dt !== 0 ? dt < 0 : this.from[i] < this.from[j]
  }

  private swap(i: number, j: number): void {
    const tf = this.f[i]; this.f[i] = this.f[j]; this.f[j] = tf
    const tg = this.g[i]; this.g[i] = this.g[j]; this.g[j] = tg
    const tfr = this.from[i]; this.from[i] = this.from[j]; this.from[j] = tfr
    const tto = this.to[i]; this.to[i] = this.to[j]; this.to[j] = tto
  }

  push(f: number, g: number, from: number, to: number): void {
    let i = this.size++
    this.f[i] = f
    this.g[i] = g
    this.from[i] = from
    this.to[i] = to
    while (i > 0) {
      const p = (i - 1) >> 1
      if (!this.less(i, p)) break
      this.swap(i, p)
      i = p
    }
  }

  popInto(out: { f: number; g: number; from: number; to: number }): boolean {
    if (this.size === 0) return false
    out.f = this.f[0]
    out.g = this.g[0]
    out.from = this.from[0]
    out.to = this.to[0]
    const last = --this.size
    if (last > 0) {
      this.f[0] = this.f[last]
      this.g[0] = this.g[last]
      this.from[0] = this.from[last]
      this.to[0] = this.to[last]
      let i = 0
      while (true) {
        const l = i * 2 + 1
        const r = l + 1
        let smallest = i
        if (l < last && this.less(l, smallest)) smallest = l
        if (r < last && this.less(r, smallest)) smallest = r
        if (smallest === i) break
        this.swap(i, smallest)
        i = smallest
      }
    }
    return true
  }
}

/** 仅在简单绕行均被挡住时，沿障碍物角点用 Lazy Visibility A* 寻找最短可见路径（出队时才做碰撞检测）。 */
function visibilityRoute(a: Point, b: Point, boxes: Box[], clearance: number): Point[] | null {
  const corridor = expand(
    { x1: Math.min(a.x, b.x), y1: Math.min(a.y, b.y), x2: Math.max(a.x, b.x), y2: Math.max(a.y, b.y) },
    200,
  )
  const checkCorridor = expand(corridor, clearance + 2)
  const local: Box[] = []
  const checkBoxes: Box[] = []
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i]
    if (overlaps(checkCorridor, box)) {
      checkBoxes.push(box)
      if (overlaps(corridor, box)) local.push(box)
    }
  }
  checkBoxes.sort((u, v) => u.x1 - v.x1)

  const points: Point[] = [a, b]
  for (let i = 0; i < local.length; i++) {
    const box = local[i]
    const c1 = { x: box.x1 - clearance, y: box.y1 - clearance }
    const c2 = { x: box.x2 + clearance, y: box.y1 - clearance }
    const c3 = { x: box.x1 - clearance, y: box.y2 + clearance }
    const c4 = { x: box.x2 + clearance, y: box.y2 + clearance }
    if (!pointInsideSorted(c1, checkBoxes)) points.push(c1)
    if (!pointInsideSorted(c2, checkBoxes)) points.push(c2)
    if (!pointInsideSorted(c3, checkBoxes)) points.push(c3)
    if (!pointInsideSorted(c4, checkBoxes)) points.push(c4)
  }

  const count = points.length
  const heuristic = new Float64Array(count)
  for (let i = 0; i < count; i++) {
    heuristic[i] = i === 1 ? 0 : distance(points[i], b)
  }
  const previous = new Int32Array(count).fill(-1)
  const closed = new Uint8Array(count)
  const heap = new EdgeHeap()
  const cur = { f: 0, g: 0, from: 0, to: 0 }

  closed[0] = 1
  for (let i = 1; i < count; i++) {
    const g = distance(a, points[i]) + 8
    heap.push(g + heuristic[i], g, 0, i)
  }

  while (heap.popInto(cur)) {
    const { g, from, to } = cur
    if (closed[to]) continue
    if (segmentBlockedSorted(points[from], points[to], checkBoxes)) continue
    closed[to] = 1
    previous[to] = from
    if (to === 1) {
      const path = [b]
      for (let at = previous[1]; at >= 0; at = previous[at]) path.unshift(points[at])
      return path
    }
    const fromPt = points[to]
    for (let i = 1; i < count; i++) {
      if (closed[i]) continue
      const ng = g + distance(fromPt, points[i]) + 8
      heap.push(ng + heuristic[i], ng, to, i)
    }
  }
  return null
}

function countHitsBounded(
  path: Point[],
  bbox: Box,
  obs: Obstacle[],
  sourceId: string,
  targetId: string,
  unitCost: number,
  baseScore: number,
  best: number,
): number {
  let count = 0
  let score = baseScore
  for (let i = 0; i < obs.length; i++) {
    const o = obs[i]
    if (o.owner === sourceId || o.owner === targetId) continue
    if (!overlaps(bbox, o.box)) continue
    if (pathHitsBox(path, o.box)) {
      count++
      score += unitCost
      if (score >= best) return -1
    }
  }
  return count
}

function scorePriorOverlaps(
  skeleton: Point[],
  expanded: Box,
  routed: RoutedEntry[],
  sourceId: string,
  targetId: string,
  scoreSoFar: number,
  best: number,
): { score: number; shared: number } | null {
  let score = scoreSoFar
  let shared = 0
  for (let r = 0; r < routed.length; r++) {
    const prior = routed[r]
    // 只共用一个端点的线必然在端点附近靠拢，不算重叠；同一对人物的线才需要拆开。
    const shareSource = prior.source === sourceId || prior.target === sourceId
    const shareTarget = prior.source === targetId || prior.target === targetId
    if (shareSource !== shareTarget) continue
    const pb = prior.bbox
    if (!overlaps(expanded, pb)) continue
    const pPath = prior.path
    for (let i = 1; i < skeleton.length; i++) {
      const s0 = skeleton[i - 1]
      const s1 = skeleton[i]
      const sMinX = s0.x < s1.x ? s0.x : s1.x
      const sMaxX = s0.x > s1.x ? s0.x : s1.x
      const sMinY = s0.y < s1.y ? s0.y : s1.y
      const sMaxY = s0.y > s1.y ? s0.y : s1.y
      // 单段骨架不接近 prior 整体包围盒时跳过整条 prior
      if (sMaxX + 9 < pb.x1 || sMinX - 9 > pb.x2 || sMaxY + 9 < pb.y1 || sMinY - 9 > pb.y2) continue
      for (let j = 1; j < pPath.length; j++) {
        const p0 = pPath[j - 1]
        const p1 = pPath[j]
        const pMinX = p0.x < p1.x ? p0.x : p1.x
        const pMaxX = p0.x > p1.x ? p0.x : p1.x
        const pMinY = p0.y < p1.y ? p0.y : p1.y
        const pMaxY = p0.y > p1.y ? p0.y : p1.y
        if (sMaxX + 9 < pMinX || pMaxX + 9 < sMinX || sMaxY + 9 < pMinY || pMaxY + 9 < sMinY) continue
        const sLen = sharedLength(s0, s1, p0, p1)
        if (sLen > 0) {
          shared += sLen
          score += sLen * 16
        }
        if (sMaxX >= pMinX && pMaxX >= sMinX && sMaxY >= pMinY && pMaxY >= sMinY && segmentsCross(s0, s1, p0, p1)) {
          score += 4
        }
        if (score >= best) return null
      }
    }
  }
  return { score, shared }
}

export function routeEdges(nodes: SceneNode[], edges: SceneEdge[]): void {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]))
  const obstacles = nodeObstacles(nodes)
  const nodeObs: Obstacle[] = []
  const nameObs: Obstacle[] = []
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i]
    if (o.name) nameObs.push(o)
    else nodeObs.push(o)
  }
  const routed: RoutedEntry[] = []

  // 先给重要关系留出直观路径；相同输入始终得到相同结果。
  // 平时隐藏的辐条最后排，免得看不见的线把可见的线挤弯。
  const ordered = [...edges].sort(
    (a, b) =>
      Number(!!a.spoke) - Number(!!b.spoke) ||
      HARDNESS_ORDER[a.hardness] - HARDNESS_ORDER[b.hardness] ||
      a.id.localeCompare(b.id),
  )

  for (const edge of ordered) {
    const source = nodeMap.get(edge.source)!
    const target = nodeMap.get(edge.target)!
    const a = { x: source.x, y: source.y }
    const b = { x: target.x, y: target.y }
    const len = distance(a, b) || 1
    const nx = (b.y - a.y) / len
    const ny = -(b.x - a.x) / len
    const straightBase = Math.max(1, len - source.r - target.r)
    const shift = (ratio: number, offset: number): Point => ({
      x: a.x + (b.x - a.x) * ratio + nx * offset,
      y: a.y + (b.y - a.y) * ratio + ny * offset,
    })

    let winner: Point[] = [a, b]
    let winnerPath: Point[] = []
    let winnerSkeleton: Point[] = []
    let best = Infinity
    let winnerHits = Infinity
    let winnerClean = false

    const consider = (vertices: Point[]) => {
      const path = renderedPath(vertices, source, target)
      const length = pathLength(path)
      const detour = Math.max(0, length - straightBase)
      const geomCost = length + detour * 1.5 + (detour * detour) / len + (vertices.length - 2) * 8
      if (geomCost >= best) return

      const bbox = pathBounds(path)
      const hits = countHitsBounded(path, bbox, nodeObs, source.id, target.id, 1_000_000, geomCost, best)
      if (hits < 0) return

      const scoreAfterNodes = hits * 1_000_000 + geomCost
      const nameHits = countHitsBounded(path, bbox, nameObs, source.id, target.id, NAME_COST, scoreAfterNodes, best)
      if (nameHits < 0) return

      // 按曲线自身衡量交叉和重叠，控制多边形不是屏幕上显示的路径。
      const skeleton = buildSkeleton(path)
      const overlapRes = scorePriorOverlaps(
        skeleton,
        expand(bbox, 9),
        routed,
        source.id,
        target.id,
        scoreAfterNodes + nameHits * NAME_COST,
        best,
      )
      if (!overlapRes) return

      best = overlapRes.score
      winner = vertices
      winnerPath = path
      winnerSkeleton = skeleton
      winnerHits = hits
      winnerClean = !hits && !nameHits && !overlapRes.shared
    }

    consider([a, b])
    // 直线可读时直接保留；遮挡或共线重叠时才尝试曲线。绕姓名的弯不超过线长的三分之一，穿过人物时才放开。
    if (!winnerClean) {
      const endpointRatio = Math.min(0.25, 48 / len)
      for (const offset of [-12, 12, -24, 24, -40, 40, -64, 64, -96, 96]) {
        if (!winnerHits && Math.abs(offset) > len / 3) break
        consider([a, shift(0.5, offset), b])
        consider([a, shift(endpointRatio, offset), shift(1 - endpointRatio, offset), b])
      }
    }
    if (winnerHits) {
      const boxes: Box[] = []
      for (let i = 0; i < nodeObs.length; i++) {
        const o = nodeObs[i]
        if (o.owner !== source.id && o.owner !== target.id) boxes.push(o.box)
      }
      for (const clearance of [20, 40, 72, 112]) {
        const detour = visibilityRoute(a, b, boxes, clearance)
        if (detour) consider(detour)
        if (!winnerHits) break
      }
    }
    edge.controlPoints = winner.slice(1, -1)
    edge.path = winnerPath
    routed.push({
      source: source.id,
      target: target.id,
      path: winnerSkeleton,
      bbox: pathBounds(winnerSkeleton),
    })
  }
}
