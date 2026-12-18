/** 用平滑贝塞尔曲线或正交圆角折线表达边路径；渲染、避障和文字定位共用同一几何。 */
import { distance, type Point } from './geometry'

type MoveCommand = ['M', number, number]
type LineCommand = ['L', number, number]
type CubicCommand = ['C', number, number, number, number, number, number]
export type CurvePath = [MoveCommand, ...(CubicCommand | LineCommand)[]]

export function curvePath(points: Point[]): CurvePath {
  const start = points[0], end = points[points.length - 1]
  const controls = points.slice(1, -1)
  const path: CurvePath = [['M', start.x, start.y]]
  // 相邻控制点的中点之间用二次曲线连接，连接处切线连续；曲线贴着控制折线各边的中点走，
  // 只在拐角处内切，不会像单段三次曲线那样整体塌向直线而重新撞上要绕开的人物。
  // 转为三次命令，统一 G6 绘制与几何采样。
  const quadratic = (a: Point, control: Point, b: Point) => path.push(['C',
    a.x + (control.x - a.x) * 2 / 3, a.y + (control.y - a.y) * 2 / 3,
    b.x + (control.x - b.x) * 2 / 3, b.y + (control.y - b.y) * 2 / 3,
    b.x, b.y,
  ])
  if (!controls.length) {
    quadratic(start, { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 }, end)
    return path
  }
  let from = start
  controls.forEach((control, i) => {
    const next = controls[i + 1]
    const to = next ? { x: (control.x + next.x) / 2, y: (control.y + next.y) / 2 } : end
    quadratic(from, control, to)
    from = to
  })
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
    return [['M', p.x, p.y], ['L', p.x, p.y]]
  }
  const path: CurvePath = [['M', clean[0].x, clean[0].y]]
  if (clean.length === 2) {
    path.push(['L', clean[1].x, clean[1].y])
    return path
  }
  for (let i = 1; i < clean.length - 1; i++) {
    const prev = clean[i - 1], curr = clean[i], next = clean[i + 1]
    const d1 = distance(prev, curr), d2 = distance(curr, next)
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
      const control1 = { x: c[1], y: c[2] }, control2 = { x: c[3], y: c[4] }, to = { x: c[5], y: c[6] }
      const polygonLength = distance(from, control1) + distance(control1, control2) + distance(control2, to)
      const steps = Math.max(8, Math.min(160, Math.ceil(polygonLength / 8)))
      for (let j = 1; j <= steps; j++) {
        const t = j / steps, u = 1 - t
        sampled.push({
          x: u ** 3 * from.x + 3 * u * u * t * c[1] + 3 * u * t * t * c[3] + t ** 3 * c[5],
          y: u ** 3 * from.y + 3 * u * u * t * c[2] + 3 * u * t * t * c[4] + t ** 3 * c[6],
        })
      }
      from = to
    }
  }
  return sampled
}

export function sampleCurve(points: Point[]): Point[] {
  return sampleCommands(curvePath(points))
}

export function sampleOrtho(points: Point[], cornerRadius = 10): Point[] {
  return sampleCommands(orthoPath(points, cornerRadius))
}
