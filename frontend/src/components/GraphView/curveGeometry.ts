/** 用平滑贝塞尔曲线或正交圆角折线表达边路径；渲染、避障和文字定位共用同一几何。 */
import { distance, type Point } from './geometry'

type MoveCommand = ['M', number, number]
type LineCommand = ['L', number, number]
type CubicCommand = ['C', number, number, number, number, number, number]
export type CurvePath = [MoveCommand, ...(CubicCommand | LineCommand)[]]

export function curvePath(points: Point[]): CurvePath {
  const start = points[0]
  const end = points[points.length - 1]
  if (points.length <= 2) {
    return [
      ['M', start.x, start.y],
      ['L', end.x, end.y],
    ]
  }
  const path: CurvePath = [['M', start.x, start.y]]
  // 相邻控制点的中点之间用二次曲线连接，连接处切线连续；曲线贴着控制折线各边的中点走，
  // 只在拐角处内切，不会像单段三次曲线那样整体塌向直线而重新撞上要绕开的人物。
  // 转为三次命令，统一 G6 绘制与几何采样。
  const quadratic = (a: Point, control: Point, b: Point) =>
    path.push([
      'C',
      a.x + ((control.x - a.x) * 2) / 3,
      a.y + ((control.y - a.y) * 2) / 3,
      b.x + ((control.x - b.x) * 2) / 3,
      b.y + ((control.y - b.y) * 2) / 3,
      b.x,
      b.y,
    ])
  let from = start
  const lastControlIdx = points.length - 2
  for (let i = 1; i <= lastControlIdx; i++) {
    const control = points[i]
    const to =
      i < lastControlIdx
        ? { x: (control.x + points[i + 1].x) / 2, y: (control.y + points[i + 1].y) / 2 }
        : end
    quadratic(from, control, to)
    from = to
  }
  return path
}

/** 族谱分支用的圆角折线：保留横平竖直主干，只在拐角处切出固定半径的圆润倒角。 */
export function orthoPath(points: Point[], cornerRadius = 10): CurvePath {
  const clean: Point[] = []
  for (const pt of points) {
    const prev = clean[clean.length - 1]
    if (!prev || distance(prev, pt) > 0.5) clean.push(pt)
  }
  if (clean.length < 2) {
    const p = clean[0] ?? { x: 0, y: 0 }
    return [
      ['M', p.x, p.y],
      ['L', p.x, p.y],
    ]
  }
  const path: CurvePath = [['M', clean[0].x, clean[0].y]]
  if (clean.length === 2) {
    path.push(['L', clean[1].x, clean[1].y])
    return path
  }
  for (let i = 1; i < clean.length - 1; i++) {
    const prev = clean[i - 1]
    const curr = clean[i]
    const next = clean[i + 1]
    const d1 = distance(prev, curr)
    const d2 = distance(curr, next)
    const r = Math.min(cornerRadius, d1 / 2, d2 / 2)
    if (r < 0.8) {
      path.push(['L', curr.x, curr.y])
      continue
    }
    const p1 = { x: curr.x - ((curr.x - prev.x) * r) / d1, y: curr.y - ((curr.y - prev.y) * r) / d1 }
    const p2 = { x: curr.x + ((next.x - curr.x) * r) / d2, y: curr.y + ((next.y - curr.y) * r) / d2 }
    path.push(['L', p1.x, p1.y])
    path.push([
      'C',
      p1.x + ((curr.x - p1.x) * 2) / 3,
      p1.y + ((curr.y - p1.y) * 2) / 3,
      p2.x + ((curr.x - p2.x) * 2) / 3,
      p2.y + ((curr.y - p2.y) * 2) / 3,
      p2.x,
      p2.y,
    ])
  }
  const last = clean[clean.length - 1]
  path.push(['L', last.x, last.y])
  return path
}

export function sampleCommands(commands: CurvePath): Point[] {
  const start = { x: commands[0][1], y: commands[0][2] }
  if (commands.length === 2 && commands[1][0] === 'L') {
    return [start, { x: commands[1][1], y: commands[1][2] }]
  }
  const sampled = [start]
  let from = start
  for (let i = 1; i < commands.length; i++) {
    const c = commands[i]
    if (c[0] === 'L') {
      const to = { x: c[1], y: c[2] }
      const len = distance(from, to)
      const steps = Math.max(1, Math.min(40, Math.ceil(len / 14)))
      for (let j = 1; j <= steps; j++) {
        const t = j / steps
        sampled.push({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t })
      }
      from = to
    } else if (c[0] === 'C') {
      const c1x = c[1]
      const c1y = c[2]
      const c2x = c[3]
      const c2y = c[4]
      const tx = c[5]
      const ty = c[6]
      const polygonLength =
        Math.sqrt((c1x - from.x) ** 2 + (c1y - from.y) ** 2) +
        Math.sqrt((c2x - c1x) ** 2 + (c2y - c1y) ** 2) +
        Math.sqrt((tx - c2x) ** 2 + (ty - c2y) ** 2)
      const steps = Math.max(8, Math.min(160, Math.ceil(polygonLength / 8)))
      for (let j = 1; j <= steps; j++) {
        const t = j / steps
        const u = 1 - t
        const u2 = u * u
        const t2 = t * t
        const u3 = u2 * u
        const t3 = t2 * t
        const k1 = 3 * u2 * t
        const k2 = 3 * u * t2
        sampled.push({
          x: u3 * from.x + k1 * c1x + k2 * c2x + t3 * tx,
          y: u3 * from.y + k1 * c1y + k2 * c2y + t3 * ty,
        })
      }
      from = { x: tx, y: ty }
    }
  }
  return sampled
}

export function sampleCurve(points: Point[]): Point[] {
  if (points.length === 2) return [points[0], points[1]]
  return sampleCommands(curvePath(points))
}

export function sampleOrtho(points: Point[], cornerRadius = 10): Point[] {
  return sampleCommands(orthoPath(points, cornerRadius))
}
