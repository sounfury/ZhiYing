/**
 * 关系图的视觉编码：从 CSS 变量读调色板，按「场景 + 交互态 + 缩放」算出每个人物、连线、势力区块的 G6 样式。
 *
 * - 连线按强度：硬 = 实线深色，中 = 虚线，软 = 点线浅色（PRD §5.7.2）；单章模式本章依据加粗、其余淡化
 * - 连线按方向：有向标签按源人物指向目标人物；无向标签不加箭头
 * - 人物：底色 = 势力浅色，描边 = 势力色，大小 = 重要度；节点内首字，名字在下方（衬线 + 画布色描边）
 * - 悬停：高亮该人与一度邻居及连边，其余淡出；悬停连线高亮两端
 * - 缩放分级：缩小时先藏龙套名字、再藏配角名字；主角名字与区块名反向放大保持可读
 * - 连线文字：放得下才显示；人多的图默认不显示，放大到足够大或悬停 / 选中相关人物时再显示
 *
 * 这里只算样式对象，不碰 G6 实例；主题切换时重新 readPalette 再整体重算即可，无需重建图。
 */
import { EDGE_LABEL_FONT, nameFontSize, ringLabelFont, type Point } from './geometry'
import type { LabelLayout } from './labels'
import { graphLabel } from '../personUtils'
import { edgeDirection } from '../../relationDirection'
import { FACTION_SLOTS } from '../../factions'
import type {
  GenealogyEdgeKind,
  Hardness,
  Scene,
  SceneCombo,
  SceneEdge,
  SceneLane,
  SceneNode,
  SceneRing,
  SceneTwin,
  SceneUnion,
} from './types'

export type Palette = {
  canvas: string
  ink: string
  ink2: string
  muted: string
  warn: string
  hard: string
  medium: string
  soft: string
  serif: string
  sans: string
  /** 势力色 / 浅底，下标 = 色槽（0 = 未归属） */
  faction: string[]
  factionSoft: string[]
}

/** 读当前主题下的 CSS 变量（深浅色切换后重读） */
export function readPalette(): Palette {
  const cs = getComputedStyle(document.documentElement)
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback
  const faction: string[] = []
  const factionSoft: string[] = []
  for (let i = 0; i <= FACTION_SLOTS; i++) {
    faction.push(v(`--f${i}`, '#8f877d'))
    factionSoft.push(v(`--f${i}-soft`, '#eeeae3'))
  }
  return {
    canvas: v('--canvas', '#faf7f0'),
    ink: v('--ink', '#1f1d1a'),
    ink2: v('--ink-2', '#4a4540'),
    muted: v('--muted', '#857d74'),
    warn: v('--warn', '#b5541f'),
    hard: v('--hard', '#2a2622'),
    medium: v('--medium', '#6d665e'),
    soft: v('--soft', '#aaa196'),
    serif: v('--serif', 'serif'),
    sans: v('--sans', 'sans-serif'),
    faction,
    factionSoft,
  }
}

/** 一次重算所需的交互态 */
export type StyleCtx = {
  palette: Palette
  zoom: number
  hoverNode: string | null
  hoverEdge: string | null
  selectedNode: string | null
  selectedEdge: string | null
}

/** 由悬停 / 选中推出的高亮集合 */
export type Focus = {
  /** 正在悬停：非高亮元素淡出 */
  dimming: boolean
  /** 当前关注的人物（悬停优先，其次选中）：他的本体与分身之间显示提示线 */
  person: string | null
  nodes: Set<string>
  edges: Set<string>
  /** 悬停或直接选中的线：优先安排文字，仍须通过避让。 */
  labelEdges: Set<string>
  /** 选中相关的线：文字只在放得下时显示，避免主角选中时一圈字叠在一起 */
  selectedLabelEdges: Set<string>
}

export function computeFocus(scene: Scene, ctx: StyleCtx): Focus {
  const nodes = new Set<string>()
  const edges = new Set<string>()
  const labelEdges = new Set<string>()
  const selectedLabelEdges = new Set<string>()
  // 悬停本体或分身都按人物算：他在各势力里的节点、关系与对方一起高亮
  const hoverPerson = ctx.hoverNode ? (scene.nodes.find((n) => n.id === ctx.hoverNode)?.personId ?? null) : null
  const gen = scene.genealogy

  if (gen) {
    // 族谱专视（PRD §5.7.7）：悬停或单击人物高亮其直系先祖、后代、配偶及相关连线
    const focusPerson = hoverPerson ?? (!ctx.hoverEdge && !ctx.selectedEdge ? ctx.selectedNode : null)
    if (focusPerson && gen.lineageOf[focusPerson]) {
      const lin = gen.lineageOf[focusPerson]
      for (const id of lin.nodes) nodes.add(id)
      for (const id of lin.edges) {
        edges.add(id)
        if (hoverPerson) labelEdges.add(id)
        else selectedLabelEdges.add(id)
      }
    } else if (ctx.hoverEdge || ctx.selectedEdge) {
      const eid = ctx.hoverEdge ?? ctx.selectedEdge
      const e = scene.edges.find((x) => x.id === eid)
      if (e) {
        if (e.kinParents) for (const p of e.kinParents) nodes.add(p)
        else nodes.add(e.source)
        nodes.add(e.target)
        edges.add(e.id)
        labelEdges.add(e.id)
      }
    }
    const dimming = nodes.size > 0
    return { dimming, person: focusPerson, nodes, edges, labelEdges, selectedLabelEdges }
  }

  if (hoverPerson) {
    for (const n of scene.nodes) if (n.personId === hoverPerson) nodes.add(n.id)
    for (const e of scene.edges) {
      if (e.edge.person_a === hoverPerson || e.edge.person_b === hoverPerson) {
        nodes.add(e.source)
        nodes.add(e.target)
        edges.add(e.id)
        labelEdges.add(e.id)
      }
    }
  } else if (ctx.hoverEdge) {
    const e = scene.edges.find((x) => x.id === ctx.hoverEdge)
    if (e) {
      nodes.add(e.source)
      nodes.add(e.target)
      edges.add(e.id)
      labelEdges.add(e.id)
    }
  }
  const dimming = nodes.size > 0
  if (!dimming) {
    for (const e of scene.edges) {
      if (e.id === ctx.selectedEdge) labelEdges.add(e.id)
      else if (ctx.selectedNode && (e.edge.person_a === ctx.selectedNode || e.edge.person_b === ctx.selectedNode)) {
        selectedLabelEdges.add(e.id)
      }
    }
  }
  return { dimming, person: hoverPerson ?? (dimming ? null : ctx.selectedNode), nodes, edges, labelEdges, selectedLabelEdges }
}

const DIM = 0.13

/** 辐条只在关注它一端（悬停 / 选中）或选中它时画；其余线始终画 */
export function edgeShown(e: SceneEdge, ctx: StyleCtx, focus: Focus): boolean {
  return !e.spoke || focus.edges.has(e.id) || focus.selectedLabelEdges.has(e.id) || ctx.selectedEdge === e.id
}

/** 首字：跳过开头的标点 / 空白 */
function initialOf(name: string): string {
  for (const ch of name) if (!/[\s·・.\-—()（）「」『』"'“”]/.test(ch)) return ch
  return name.slice(0, 1)
}

export function nodeStyle(n: SceneNode, ctx: StyleCtx, focus: Focus, labels: LabelLayout): Record<string, unknown> {
  const p = ctx.palette
  const imp = n.node.importance
  const selected = ctx.selectedNode === n.personId
  const lit = focus.nodes.has(n.id)
  const dimmed = focus.dimming && !lit
  const name = labels.names.get(n.id)!
  const display = graphLabel(n.node)
  const grow = name.fontSize / nameFontSize(imp)
  return {
    size: n.r * 2,
    fill: p.factionSoft[n.slot],
    stroke: selected ? p.warn : p.faction[n.slot],
    lineWidth: selected ? 3 : n.center || imp === 'main' ? 2.6 : 2,
    lineDash: n.ghost ? [4, 3] : undefined,
    halo: selected,
    haloStroke: p.warn,
    haloLineWidth: 22,
    haloStrokeOpacity: 0.18,
    opacity: dimmed ? DIM : 1,
    cursor: 'pointer',
    zIndex: lit || selected ? 4 : 2,
    icon: n.r * ctx.zoom >= 6,
    iconText: initialOf(display),
    iconFill: p.ink,
    iconFontFamily: p.serif,
    iconFontWeight: 700,
    iconFontSize: Math.round(8 + n.r * 0.25),
    label: name.visible,
    labelText: display,
    labelPlacement: name.placement,
    labelOffsetX: name.offsetX,
    labelOffsetY: name.offsetY,
    labelFontFamily: p.serif,
    labelFontSize: name.fontSize,
    labelFontWeight: imp === 'main' || n.center ? 700 : 500,
    labelFill: p.ink,
    labelStroke: p.canvas,
    labelLineWidth: 4 * grow,
    labelLineJoin: 'round',
  }
}

const LINE: Record<Hardness, { width: number; dash: number[] | undefined }> = {
  hard: { width: 2.2, dash: undefined },
  medium: { width: 1.7, dash: [7, 5] },
  soft: { width: 1.5, dash: [1.5, 5] },
}

export type GenealogyStroke = {
  width: number
  dash: number[] | undefined
  colorKey: 'hard' | 'medium' | 'soft' | 'muted'
  arrows: 'none' | 'end' | 'edge'
  baseOpacity: number
}

export const GENEALOGY_LINE: Record<GenealogyEdgeKind, GenealogyStroke> = {
  birth: { width: 2.2, dash: undefined, colorKey: 'hard', arrows: 'none', baseOpacity: 1 },
  spouse: { width: 3.1, dash: undefined, colorKey: 'hard', arrows: 'none', baseOpacity: 1 },
  adoptive: { width: 2.0, dash: [8, 4], colorKey: 'hard', arrows: 'end', baseOpacity: 0.95 },
  step: { width: 2.0, dash: [8, 3, 2, 3], colorKey: 'medium', arrows: 'end', baseOpacity: 0.95 },
  ex_spouse: { width: 1.8, dash: [5, 4], colorKey: 'medium', arrows: 'none', baseOpacity: 0.85 },
  engaged: { width: 1.7, dash: [2, 4], colorKey: 'medium', arrows: 'none', baseOpacity: 0.85 },
  cross_spouse: { width: 2.3, dash: [6, 3], colorKey: 'hard', arrows: 'none', baseOpacity: 0.95 },
  sibling: { width: 1.6, dash: [4, 4], colorKey: 'medium', arrows: 'edge', baseOpacity: 0.85 },
  indirect: { width: 1.7, dash: [6, 5], colorKey: 'medium', arrows: 'edge', baseOpacity: 0.88 },
  in_law: { width: 1.5, dash: [2, 5], colorKey: 'soft', arrows: 'none', baseOpacity: 0.72 },
  non_kin: { width: 1.5, dash: [5, 4], colorKey: 'muted', arrows: 'edge', baseOpacity: 0.72 },
  union_stem: { width: 1.4, dash: [3, 3], colorKey: 'medium', arrows: 'none', baseOpacity: 0.7 },
}

/** 按实际绘制方向算箭头。族谱里长辈在起点，原边的人物顺序可能正好相反。 */
export function sceneArrows(e: SceneEdge) {
  if (!e.genealogyKind) return edgeDirection(e.edge)
  const arrows = GENEALOGY_LINE[e.genealogyKind].arrows
  if (arrows !== 'edge') return { startArrow: false, endArrow: arrows === 'end' }
  return edgeDirection({ person_a: e.source, person_b: e.target, tags: e.visibleTags ?? e.edge.tags })
}

const controlTupleCache = new WeakMap<Point[], [number, number][]>()

function controlPointTuples(points: Point[]): [number, number][] {
  const cached = controlTupleCache.get(points)
  if (cached) return cached
  const tuples: [number, number][] = points.map((pt) => [pt.x, pt.y])
  controlTupleCache.set(points, tuples)
  return tuples
}

export function edgeStyle(
  e: SceneEdge,
  scene: Scene,
  ctx: StyleCtx,
  focus: Focus,
  labels: LabelLayout,
): Record<string, unknown> {
  const p = ctx.palette
  const gk = e.genealogyKind ? GENEALOGY_LINE[e.genealogyKind] : null
  const line = gk ? { width: gk.width, dash: gk.dash } : LINE[e.hardness]
  const selected = !e.nonInteractive && ctx.selectedEdge === e.id
  const { startArrow, endArrow } = sceneArrows(e)
  const lit = focus.edges.has(e.id)
  const past = scene.focusSingle && !e.inFocus
  const now = scene.focusSingle && e.inFocus

  let opacity = past ? 0.3 : (gk?.baseOpacity ?? 1)
  if (focus.dimming) opacity = lit ? 1 : DIM * 0.8
  else if (!past && !selected && e.latestChange === 'end') opacity = Math.min(opacity, 0.62)
  const shown = edgeShown(e, ctx, focus)
  if (!shown) opacity = 0

  const related = focus.labelEdges.has(e.id)
  const label = labels.edges.get(e.id)!
  const grow = label.fontSize / EDGE_LABEL_FONT
  const baseStroke = gk ? p[gk.colorKey] : p[e.hardness]

  return {
    stroke: selected ? p.warn : baseStroke,
    lineWidth: line.width + (now ? 1.5 : 0) + (selected ? 1.4 : lit ? 0.6 : 0),
    lineDash: line.dash,
    lineCap: 'round',
    startArrow,
    endArrow,
    startArrowSize: 7,
    endArrowSize: 7,
    controlPoints: controlPointTuples(e.controlPoints),
    ortho: Boolean(e.ortho),
    opacity,
    cursor: e.nonInteractive ? 'default' : 'pointer',
    pointerEvents: shown && !e.nonInteractive ? 'auto' : 'none',
    increasedLineWidthForHitTesting: e.nonInteractive ? 0 : 8,
    zIndex: lit || selected ? 3 : now ? 1 : e.genealogyKind === 'non_kin' ? -1 : 0,
    label: label.visible,
    labelText: e.labelText,
    labelPlacement: label.ratio,
    labelAutoRotate: false,
    labelOffsetX: 0,
    labelOffsetY: label.offsetY,
    labelFontFamily: p.sans,
    labelFontSize: label.fontSize,
    labelFontWeight: now || related ? 600 : 400,
    labelFill: now || related ? p.ink : p.ink2,
    labelStroke: p.canvas,
    labelLineWidth: 4 * grow,
    labelLineJoin: 'round',
    labelOpacity: past && !related ? 0.55 : 1,
  }
}

/** 本体—分身提示线：平时不可见，关注该人物时才淡淡连上 */
export function twinStyle(t: SceneTwin, ctx: StyleCtx, focus: Focus): Record<string, unknown> {
  return {
    stroke: ctx.palette.ink2,
    lineWidth: 1,
    lineDash: [2, 5],
    opacity: focus.person === t.personId ? 0.45 : 0,
    pointerEvents: 'none',
    zIndex: 0,
  }
}

/** 亲疏靶心的档位环：淡色细虚线圆，档名压在环的正上方（布局已在那里留空）；缩小时档名反向放大 */
export function ringStyle(r: SceneRing, ctx: StyleCtx, focus: Focus): Record<string, unknown> {
  const p = ctx.palette
  const size = ringLabelFont(ctx.zoom)
  return {
    x: 0,
    y: 0,
    size: r.r * 2,
    fill: 'transparent',
    stroke: p.muted,
    strokeOpacity: focus.dimming ? 0.12 : 0.32,
    lineWidth: 1,
    lineDash: [3, 6],
    pointerEvents: 'none',
    zIndex: -20,
    icon: false,
    label: true,
    labelText: r.label,
    labelPlacement: 'center',
    labelOffsetY: -r.r,
    labelTextBaseline: 'middle',
    labelFill: p.muted,
    labelFillOpacity: focus.dimming ? 0.4 : 1,
    labelFontFamily: p.sans,
    labelFontSize: size,
    labelLetterSpacing: 2,
    labelStroke: p.canvas,
    labelLineWidth: size / 3,
    labelLineJoin: 'round',
    labelPointerEvents: 'none',
  }
}

/** 族谱虚拟结合节点：夫妻中点或单亲下方的小汇流点，不可交互 */
export function unionStyle(u: SceneUnion, ctx: StyleCtx, focus: Focus): Record<string, unknown> {
  const p = ctx.palette
  const lit =
    !focus.dimming ||
    u.parentIds.some((id) => focus.nodes.has(id)) ||
    u.childIds.some((id) => focus.nodes.has(id))
  const solid = u.kind === 'spouse'
  return {
    x: u.x,
    y: u.y,
    size: u.kind === 'single' ? 7 : 9,
    fill: solid ? p.hard : p.canvas,
    stroke: solid ? p.canvas : p.medium,
    lineWidth: 2,
    opacity: lit ? 1 : DIM,
    pointerEvents: 'none',
    zIndex: 2,
    icon: false,
    label: false,
  }
}

/** 族谱左侧相对世代泳道（极淡交替底带 + 左侧「第 k 代」标尺，不可交互） */
export function laneStyle(l: SceneLane, ctx: StyleCtx, focus: Focus): Record<string, unknown> {
  const p = ctx.palette
  const w = Math.max(160, l.x1 - l.x0)
  const size = ringLabelFont(ctx.zoom)
  return {
    x: (l.x0 + l.x1) / 2,
    y: l.y,
    size: [w, l.height],
    fill: l.gen % 2 === 1 ? p.ink : 'transparent',
    fillOpacity: l.gen % 2 === 1 ? 0.025 : 0,
    stroke: p.muted,
    strokeOpacity: focus.dimming ? 0.08 : 0.16,
    lineWidth: 1,
    lineDash: [4, 6],
    pointerEvents: 'none',
    zIndex: -20,
    icon: false,
    label: true,
    labelText: l.label,
    labelPlacement: 'center',
    labelOffsetX: -w / 2 + 44,
    labelOffsetY: 0,
    labelTextAlign: 'center',
    labelTextBaseline: 'middle',
    labelFill: p.muted,
    labelFillOpacity: focus.dimming ? 0.42 : 0.9,
    labelFontFamily: p.sans,
    labelFontWeight: 600,
    labelFontSize: size,
    labelLetterSpacing: 1.5,
    labelStroke: p.canvas,
    labelLineWidth: size / 3,
    labelLineJoin: 'round',
    labelPointerEvents: 'none',
  }
}

export function comboStyle(c: SceneCombo, ctx: StyleCtx, focus: Focus): Record<string, unknown> {
  const p = ctx.palette
  // 缩小看全貌时块名反向放大
  const grow = Math.min(2.6, Math.max(1, 0.8 / ctx.zoom))
  return {
    fill: p.factionSoft[c.slot],
    fillOpacity: 0.72,
    stroke: p.faction[c.slot],
    strokeOpacity: 0.3,
    lineWidth: 1.2,
    lineDash: [4, 6],
    radius: 44,
    padding: [44, 30, 22, 30],
    opacity: focus.dimming ? 0.5 : 1,
    cursor: 'default',
    zIndex: -10,
    label: true,
    labelText: c.name,
    labelPlacement: 'top-left',
    labelTextAlign: 'left',
    labelTextBaseline: 'top',
    labelOffsetX: 22,
    labelOffsetY: 14,
    labelFill: p.faction[c.slot],
    labelFontFamily: p.serif,
    labelFontWeight: 700,
    labelFontSize: 14 * grow,
    labelLetterSpacing: 1,
    labelStroke: p.canvas,
    labelLineWidth: grow > 1 ? 3 * grow : 0,
    labelLineJoin: 'round',
  }
}
