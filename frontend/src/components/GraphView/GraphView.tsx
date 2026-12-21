/**
 * 人物关系图（图谱区主体）：把后端图数据裁成当前视图（中心视图 / 势力筛选），编排成场景交给 G6 渲染，
 * 并叠加图例、中心视图路径条、悬停浮卡。选人、悬停、切主题都不重建图；只有数据 / 视图范围 / 中心人物 / 布局变了才重建。
 * 通过 ref 对外提供 PNG 导出（PRD §5.7.5）：按当前场景与人物的当前位置重画整张图。
 * 换图转场：重建前截下旧画面盖在上面，新图画好后按切换方向（翻章左右滑、进出范围缩放、其余淡入淡出）播放；
 * 右上角挂一只常驻小蜘蛛，加载慢时降下来提示。
 */
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { GraphData } from '../../api'
import { FeedbackButton } from '../../feedback/FeedbackButton'
import { UNASSIGNED_FACTION_ID } from '../../factions'
import type { GraphViewHandle, GraphViewProps, Scene } from './types'
import { downloadBlob, pngFilename, renderGraphPng } from './exportPng'
import { readPalette } from './style'
import { buildGenealogyScene, extractFamilies } from './genealogy'
import { buildScene, egoSubgraph, factionsInView, pickCenter } from './layout'
import { EgoCrumb, GenealogyCrumb, GenealogyPrompt, GraphLegend, HoverCard } from './legend'
import { GraphSpider } from './GraphSpider'
import { useGraphInstance, type HoverInfo } from './useGraphInstance'

/** 加载超过这么久才降蜘蛛、压暗旧图，快的切换不打扰 */
const SLOW_MS = 300
/** 新图迟迟画不好时，最多盖着旧画面这么久 */
const SHOT_MAX_MS = 3000

type Transition = 'next' | 'prev' | 'in' | 'out' | 'fade'
type ViewKey = { scene: unknown; focus: GraphData['chapter_focus'] | null; ego: string | null; gen: string | null }

/** 按前后视图判断转场方向：同模式整体前移 / 后移是翻章，进出章节范围、中心视图或族谱专视是缩放，其余淡入淡出 */
function transitionOf(a: ViewKey, b: ViewKey): Transition {
  if (a.ego !== b.ego) return !a.ego ? 'in' : !b.ego ? 'out' : 'fade'
  if (a.gen !== b.gen) return !a.gen ? 'in' : !b.gen ? 'out' : 'fade'
  const fa = a.focus
  const fb = b.focus
  if (!fa !== !fb) return fb ? 'in' : 'out'
  if (fa && fb && fa.mode === fb.mode) {
    const d = Math.sign(fb.from - fa.from)
    if (d && d === Math.sign(fb.to - fa.to)) return d > 0 ? 'next' : 'prev'
  }
  return 'fade'
}

/** 把 G6 的几层画布合成一张静态截图 */
function snapshot(box: HTMLElement): HTMLCanvasElement | null {
  const layers = [...box.querySelectorAll('canvas')]
  if (!layers.length) return null
  const shot = document.createElement('canvas')
  shot.width = layers[0].width
  shot.height = layers[0].height
  const ctx = shot.getContext('2d')
  if (!ctx) return null
  for (const c of layers) ctx.drawImage(c, 0, 0, shot.width, shot.height)
  shot.className = 'graph-shot'
  return shot
}

export function GraphView({
  data,
  layoutMode = 'faction',
  selectedFactions = [],
  focusRequest = null,
  zoomRequest = null,
  selectedPersonId = null,
  selectedEdge = null,
  egoPersonId = null,
  genealogyFamilyId = null,
  genealogyShowNonKin = false,
  genealogyFamilies,
  showGenealogyPrompt = false,
  onDismissGenealogyPrompt,
  onSelectGenealogyFamily,
  onToggleGenealogyNonKin,
  refitToken = 0,
  scopeLabel = '全书',
  loading = false,
  onSelectEdge,
  onSelectNode,
  onEnterEgo,
  onExitEgo,
  ref,
}: GraphViewProps) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<HoverInfo | null>(null)
  const [groupPick, setGroupPick] = useState<{ id: string; x: number; y: number } | null>(null)

  const families = useMemo(
    () => genealogyFamilies ?? extractFamilies(data),
    [genealogyFamilies, data],
  )
  const defaultCenterId = useMemo(() => pickCenter(data.nodes, data.edges), [data.nodes, data.edges])
  const isEgoMode = !!egoPersonId && data.nodes.some((n) => n.person_id === egoPersonId)
  const isGenealogyMode = !isEgoMode && Boolean(genealogyFamilyId)
  const centerId = isEgoMode ? egoPersonId : defaultCenterId
  const focusSingle = data.chapter_focus?.mode === 'single'

  /** 实际绘制的人与边：中心视图取一度邻域；势力分区下按势力筛选裁块（中心人物始终保留） */
  const view = useMemo(() => {
    if (isEgoMode && egoPersonId) return egoSubgraph(data, egoPersonId)
    if (isGenealogyMode || layoutMode !== 'faction' || !selectedFactions.length) {
      return { nodes: data.nodes, edges: data.edges }
    }
    const keep = new Set(selectedFactions)
    const nodes = data.nodes.filter(
      (n) => n.person_id === centerId || (n.primary_faction_id !== null && keep.has(n.primary_faction_id)),
    )
    const ids = new Set(nodes.map((n) => n.person_id))
    return { nodes, edges: data.edges.filter((e) => ids.has(e.person_a) && ids.has(e.person_b)) }
  }, [data, centerId, isEgoMode, isGenealogyMode, egoPersonId, layoutMode, selectedFactions])

  const viewFactions = useMemo(() => factionsInView(data.factions, view.nodes), [data.factions, view.nodes])

  /**
   * 势力分区只在真有块可分时生效：只剩「未归属」等于没分区，退回亲疏扇区。
   * 中心视图本身就是「以某人为圆心」，固定用亲疏扇区；族谱专视不走势力分区。
   */
  const useFactionLayout =
    !isEgoMode &&
    !isGenealogyMode &&
    layoutMode === 'faction' &&
    viewFactions.some((f) => f.faction_id !== UNASSIGNED_FACTION_ID)

  const factionFallback =
    !isEgoMode && !isGenealogyMode && layoutMode === 'faction' && !useFactionLayout
      ? `没有可分的势力（${data.partition_degraded_reason ?? '本书没有归纳出团体'}），已改用亲疏扇区`
      : null

  const generalSceneCache = useRef<WeakMap<object, Map<string, Scene>>>(new WeakMap())
  const generalSceneKey = useMemo(
    () => JSON.stringify([layoutMode, selectedFactions, centerId, isEgoMode ? egoPersonId : null, useFactionLayout, focusSingle]),
    [layoutMode, selectedFactions, centerId, isEgoMode, egoPersonId, useFactionLayout, focusSingle],
  )

  const scene = useMemo(() => {
    if (!view.nodes.length) return null
    if (isGenealogyMode && genealogyFamilyId) {
      return buildGenealogyScene({
        data,
        selection: genealogyFamilyId,
        showNonKin: genealogyShowNonKin,
        focusSingle,
      })
    }
    const cached = generalSceneCache.current.get(data)?.get(generalSceneKey)
    if (cached) return cached
    return buildScene({
      slice: view,
      factions: viewFactions,
      centerId,
      egoId: isEgoMode ? egoPersonId : null,
      useFactionLayout,
      focusSingle,
    })
  }, [
    view,
    viewFactions,
    centerId,
    isEgoMode,
    egoPersonId,
    isGenealogyMode,
    genealogyFamilyId,
    genealogyShowNonKin,
    data,
    useFactionLayout,
    focusSingle,
    generalSceneKey,
  ])

  // 保留进入族谱前的全局场景。退出时复用已完成的布局和连线避让，避免重新编排大图。
  useEffect(() => {
    if (!scene || scene.genealogy) return
    let byKey = generalSceneCache.current.get(data)
    if (!byKey) {
      byKey = new Map()
      generalSceneCache.current.set(data, byKey)
    }
    byKey.set(generalSceneKey, scene)
  }, [scene, data, generalSceneKey])

  /** 族谱专视下实际出现在画布中的势力（供左下角图例与 PNG 导出只列相关势力） */
  const legendFactions = useMemo(() => {
    if (!scene?.genealogy) return viewFactions
    return factionsInView(
      data.factions,
      scene.nodes.map((n) => n.node),
    ).filter((f) => f.faction_id !== UNASSIGNED_FACTION_ID)
  }, [scene, viewFactions, data.factions])

  const selectedEdgeId = useMemo(() => {
    if (!selectedEdge || !scene) return null
    const hit = scene.edges.find(
      // 场景端点可能是势力分身 ID，按原始关系的人物匹配
      (e) => !e.nonInteractive && e.edge.person_a === selectedEdge.person_a && e.edge.person_b === selectedEdge.person_b,
    )
    return hit?.id ?? null
  }, [selectedEdge, scene])

  // ── 换图转场：提交新场景时（旧图还没销毁）截下旧画面，新图画好后两者一起按方向动起来 ──
  const shotRef = useRef<HTMLCanvasElement | null>(null)
  const viewRef = useRef<ViewKey | null>(null)
  const [hop, setHop] = useState(0)

  const reveal = useCallback(() => {
    const shot = shotRef.current
    const box = containerRef.current
    if (!shot || !box) return
    shotRef.current = null
    const kind = shot.dataset.kind ?? 'fade'
    box.classList.remove('graph-pending')
    delete box.dataset.enter
    void box.offsetWidth // 连续切换时让入场动画从头播
    box.dataset.enter = kind
    shot.dataset.leave = kind
    shot.addEventListener('animationend', () => shot.remove(), { once: true })
    setHop((h) => h + 1)
  }, [])

  useLayoutEffect(() => {
    const prev = viewRef.current
    if (prev?.scene === scene) return
    const next: ViewKey = {
      scene,
      focus: data.chapter_focus ?? null,
      ego: isEgoMode ? egoPersonId : null,
      gen: isGenealogyMode ? (genealogyFamilyId ?? null) : null,
    }
    viewRef.current = next
    const box = containerRef.current
    const wrap = wrapRef.current
    if (!prev || !box || !wrap) return
    if (!scene) {
      shotRef.current?.remove()
      shotRef.current = null
      box.classList.remove('graph-pending')
      return
    }
    // 上一张新图还没画好又换了：沿用最早的旧画面，只更新方向
    if (!shotRef.current) {
      const shot = snapshot(box)
      if (!shot) return
      box.after(shot)
      box.classList.add('graph-pending')
      shotRef.current = shot
    }
    shotRef.current.dataset.kind = transitionOf(prev, next)
    const t = window.setTimeout(reveal, SHOT_MAX_MS)
    return () => window.clearTimeout(t)
    // 聚焦、中心人物与族谱选择只会随场景一起变，每次换场景只转场一次
  }, [scene, data.chapter_focus, isEgoMode, egoPersonId, isGenealogyMode, genealogyFamilyId, reveal])

  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!loading) return
    const t = window.setTimeout(() => setSlow(true), SLOW_MS)
    return () => {
      window.clearTimeout(t)
      setSlow(false)
    }
  }, [loading])

  const { getPositions } = useGraphInstance({
    containerRef,
    scene,
    selectedPersonId,
    selectedEdgeId,
    focusRequest,
    zoomRequest,
    refitToken,
    onSelectEdge,
    onSelectNode,
    onEnterEgo,
    onSelectGroup: setGroupPick,
    onHover: setHover,
    onBuilt: reveal,
  })

  const nameById = useMemo(() => new Map(data.nodes.map((n) => [n.person_id, n.name])), [data.nodes])
  const nameOf = useCallback((id: string) => nameById.get(id) ?? '?', [nameById])

  useImperativeHandle(
    ref,
    (): GraphViewHandle => ({
      async exportPng({ bookTitle, notes = [] }) {
        if (!scene) throw new Error('当前视图没有人物，无法导出图片')
        const viewLabels: string[] = []
        if (isEgoMode && egoPersonId) viewLabels.push(`以「${nameOf(egoPersonId)}」为中心`)
        else if (scene.genealogy) {
          viewLabels.push(`${scene.genealogy.title}（${scene.genealogy.generationCount} 代 · ${scene.genealogy.memberCount} 人）`)
          if (genealogyShowNonKin) viewLabels.push('含非血缘关系')
        } else {
          viewLabels.push(useFactionLayout ? '势力分区' : '亲疏扇区')
        }
        if (!isEgoMode && !scene.genealogy && layoutMode === 'faction' && selectedFactions.length) {
          const names = data.factions.filter((f) => selectedFactions.includes(f.faction_id)).map((f) => f.name)
          viewLabels.push(`只看：${names.slice(0, 4).join('、')}${names.length > 4 ? ` 等 ${names.length} 个势力` : ''}`)
        }
        const positions = await getPositions()
        const res = await renderGraphPng(scene, positions, readPalette(), {
          bookTitle,
          scope: scopeLabel,
          view: [...viewLabels, ...notes],
          factions: legendFactions,
          affinity: !useFactionLayout && !scene.genealogy,
        })
        const suffix = isEgoMode && egoPersonId
          ? `${scopeLabel}-${nameOf(egoPersonId)}`
          : scene.genealogy
            ? `${scopeLabel}-${scene.genealogy.title}族谱`
            : scopeLabel
        const filename = pngFilename(bookTitle, suffix)
        downloadBlob(res.blob, filename)
        return { filename, width: res.width, height: res.height, scale: res.scale }
      },
    }),
    [
      scene,
      isEgoMode,
      egoPersonId,
      nameOf,
      genealogyShowNonKin,
      useFactionLayout,
      layoutMode,
      selectedFactions,
      data.factions,
      getPositions,
      scopeLabel,
      legendFactions,
    ],
  )

  if (!data.nodes.length && !isGenealogyMode) {
    return <div className="graph-empty">暂无人物。可能尚未分析，或筛选过严（试试降低路人过滤阈值）。</div>
  }

  const wrap = wrapRef.current
  const pickedGroup = useFactionLayout && groupPick && scene?.combos.some((c) => c.id === groupPick.id)
    ? viewFactions.find((f) => f.faction_id === groupPick.id && f.faction_id !== UNASSIGNED_FACTION_ID)
    : undefined
  // 单击含家族成员的势力块时，找出与之重合度最高的家族，提供「展开族谱」入口（PRD §5.7.7 B）
  const pickedGroupFamily = pickedGroup
    ? families
        .map((f) => ({ f, overlap: f.memberIds.filter((id) => pickedGroup.all_member_ids.includes(id)).length }))
        .filter((x) => x.overlap > 0)
        .sort((a, b) => b.overlap - a.overlap)[0]?.f
    : undefined
  const majorFamily = !isEgoMode && !isGenealogyMode && showGenealogyPrompt
    ? families.find((f) => f.major)
    : undefined

  return (
    <div className="graph-wrap" ref={wrapRef}>
      <div className="graph-canvas" ref={containerRef} />
      {isGenealogyMode && !scene && (
        <div className="graph-empty gen-empty">
          当前章节范围内尚无成型族谱（需至少 4 人且跨 2 代）。
          <br />
          <span className="hint">可扩大章节范围，或切回关系全景。</span>
          <div className="gen-empty-actions">
            <button type="button" className="btn" onClick={() => onSelectGenealogyFamily?.(null)}>
              返回关系全景
            </button>
          </div>
        </div>
      )}
      <div className={`graph-veil${slow ? ' on' : ''}`} />
      <GraphSpider hover={hover} down={slow} hop={hop} width={wrap?.clientWidth ?? 800} height={wrap?.clientHeight ?? 600} />
      {pickedGroup && groupPick && <div className="float feedback-group" style={{ left: Math.max(8, Math.min(groupPick.x, (wrap?.clientWidth ?? 800) - 310)), top: Math.max(8, Math.min(groupPick.y, (wrap?.clientHeight ?? 600) - 100)) }}>
        <strong>{pickedGroup.name}</strong>
        {pickedGroupFamily && onSelectGenealogyFamily && (
          <button
            type="button"
            className="btn ghost gen-group-btn"
            title="跨势力查看该家族的完整血缘族谱"
            onClick={() => {
              setGroupPick(null)
              onSelectGenealogyFamily(pickedGroupFamily.id)
            }}
          >
            展开族谱
          </button>
        )}
        <FeedbackButton target={{ targetKind: 'GROUP', targetRef: pickedGroup.faction_id, targetLabel: pickedGroup.name }} />
        <button type="button" className="btn ghost" aria-label="关闭势力反馈入口" onClick={() => setGroupPick(null)}>✕</button>
      </div>}
      {(!isGenealogyMode || scene) && (
        <GraphLegend
          factions={legendFactions}
          showFactions
          focusSingle={focusSingle}
          affinity={!useFactionLayout && !scene?.genealogy}
          factionFallback={factionFallback}
          genealogyUsedKinds={scene?.genealogy?.usedKinds ?? null}
        />
      )}
      {isEgoMode && egoPersonId && (
        <EgoCrumb scope={scopeLabel} name={nameOf(egoPersonId)} onExit={onExitEgo} />
      )}
      {isGenealogyMode && genealogyFamilyId && (
        <GenealogyCrumb
          scope={scopeLabel}
          families={families}
          selection={genealogyFamilyId}
          generationCount={scene?.genealogy?.generationCount}
          memberCount={scene?.genealogy?.memberCount}
          showNonKin={genealogyShowNonKin}
          onSelectFamily={(id) => onSelectGenealogyFamily?.(id)}
          onToggleNonKin={onToggleGenealogyNonKin}
          onExit={() => onSelectGenealogyFamily?.(null)}
        />
      )}
      {majorFamily && onSelectGenealogyFamily && (
        <GenealogyPrompt
          family={majorFamily}
          familyCount={families.length}
          onOpen={() => onSelectGenealogyFamily(majorFamily.id)}
          onDismiss={() => onDismissGenealogyPrompt?.()}
        />
      )}
      {hover && (
        <HoverCard
          info={hover}
          width={wrap?.clientWidth ?? 800}
          height={wrap?.clientHeight ?? 600}
          nameOf={nameOf}
          singleChapter={focusSingle}
          generationOf={scene?.genealogy?.generationOf ?? null}
        />
      )}
    </div>
  )
}
