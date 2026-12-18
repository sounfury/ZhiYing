/** 图谱组件的对外 props / ref 句柄与内部共享类型（布局模式、镜头请求、视图切片、场景模型）。 */
import type { Ref } from 'react'
import type { GraphData, GraphEdge, GraphNode, RelationChange } from '../../api'
import type { Point } from './geometry'

/**
 * 两种布局模式（PRD §5.7.4 B）：
 * - faction（默认，大图主路径）：每个势力一块半透明圆角区块，块内核心人物居中、其余按亲疏分环
 * - affinity（辅模式）：以主角 / 中心人物为圆心，按与他关系的硬 / 中 / 软 / 间接分档成环，角度按势力分扇区
 */
export type LayoutMode = 'faction' | 'affinity'

/** 搜索聚焦请求：nonce 变化才重新播动画（同一人可反复聚焦） */
export type FocusRequest = { personId: string; nonce: number }

/** 工具条的放大 / 缩小请求：nonce 变化才执行一次 */
export type ZoomRequest = { kind: 'in' | 'out'; nonce: number }

export type Hardness = 'hard' | 'medium' | 'soft'

/** 导出 PNG 的结果：文件名与实际像素尺寸；scale < 2 表示图太大、已降低清晰度 */
export type PngExportInfo = { filename: string; width: number; height: number; scale: number }

/** GraphView 的 ref 句柄 */
export type GraphViewHandle = {
  /** 按当前视图导出 PNG 并触发下载；notes 追加在范围说明后（如「已按关系类型筛选」） */
  exportPng: (opts: { bookTitle: string; notes?: string[] }) => Promise<PngExportInfo>
}

export type GraphViewProps = {
  data: GraphData
  layoutMode?: LayoutMode
  /** 只看这几个势力块；空数组 = 全部。仅势力模式生效 */
  selectedFactions?: string[]
  /** 搜索命中后聚焦到某人（平移 + 推近） */
  focusRequest?: FocusRequest | null
  /** 工具条放大 / 缩小 */
  zoomRequest?: ZoomRequest | null
  /** 当前选中人物（单击或搜索命中）；非空时描边高亮，并显示与他相关的连线文字 */
  selectedPersonId?: string | null
  /** 当前选中的连线；非空时加粗显示 */
  selectedEdge?: GraphEdge | null
  /** 非空时：中心视图，仅显示该人 + 一度邻居 */
  egoPersonId?: string | null
  /**
   * 离散的布局变化（折叠侧栏、点「适应窗口」）后，父组件递增这个值来请求重新框图。
   * 不在 ResizeObserver 里自动 refit：拖窗口时连续 refit 会和用户手动的缩放 / 平移打架。
   */
  refitToken?: number
  /** 当前范围说明（全书 / 第 N 章 / 前 N 章），显示在中心视图路径条里 */
  scopeLabel?: string
  /** 正在取新图数据（旧图仍在显示）；慢时图区压暗、小蜘蛛降下来 */
  loading?: boolean
  onSelectEdge?: (edge: GraphEdge | null) => void
  onSelectNode?: (node: GraphNode | null) => void
  /** 双击人物：进入以他为中心的视图 */
  onEnterEgo?: (personId: string) => void
  onExitEgo?: () => void
  ref?: Ref<GraphViewHandle>
}

export type GraphSlice = {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

/** 画布上一个人物（位置已定，样式随交互 / 主题 / 缩放另算） */
export type SceneNode = {
  /** 画布节点 id：本体 = 人物 id；分身 = 人物 id@势力 id */
  id: string
  /** 所代表的人物；选中、悬停、进入中心视图都按它算 */
  personId: string
  /** 多势力人物在非主势力块里的分身（PRD §5.7.4） */
  ghost: boolean
  node: GraphNode
  x: number
  y: number
  /** 势力色槽（0 = 未归属），见 factions.ts */
  slot: number
  /** 半径 */
  r: number
  /** 中心视图的中心人物 */
  center: boolean
  /** 所在势力区块（G6 combo id）；无区块时缺省 */
  combo?: string
}

export type SceneEdge = {
  id: string
  edge: GraphEdge
  source: string
  target: string
  /** 手动安排的中间控制点；G6 用圆角折线绘制并保持箭头方向。 */
  controlPoints: Point[]
  /** 包含裁剪端点的曲线采样，供文字避让与选中命中使用。 */
  path: Point[]
  /** 最强标签的硬度，决定线型 */
  hardness: Hardness
  latestChange?: RelationChange | null
  /** 单章模式下有本章依据（加粗突出）；false 且单章 = 背景淡化 */
  inFocus: boolean
  labelText: string
  /** 亲疏靶心里连向中心人物的线：环位已表达亲疏，平时隐藏，关注任一端或选中时才画 */
  spoke?: boolean
}

/** 本体与分身之间的提示线：只在悬停 / 选中该人物时显示，不可点 */
export type SceneTwin = {
  id: string
  personId: string
  source: string
  target: string
}

export type SceneCombo = {
  id: string
  name: string
  slot: number
}

/** 亲疏靶心的档位引导环：以中心人物为圆心，档名写在环的正上方；不可点 */
export type SceneRing = {
  id: string
  r: number
  label: string
}

/** 一次建图所需的全部静态信息 */
export type Scene = {
  nodes: SceneNode[]
  edges: SceneEdge[]
  twins: SceneTwin[]
  combos: SceneCombo[]
  /** 仅亲疏靶心；圆心在画布原点 */
  rings: SceneRing[]
  /** 单章模式：本章依据突出、其余淡化 */
  focusSingle: boolean
  /** 人多：默认不显示连线文字，放大或悬停 / 选中时再显示 */
  dense: boolean
}
