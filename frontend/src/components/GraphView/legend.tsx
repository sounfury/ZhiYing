/**
 * 图上的悬浮说明件：左下可折叠图例（线型 + 势力色点，势力多时列表滚动）、
 * 中心视图顶部路径条（「范围 › 某人 的关系」+ 退出）、悬停浮卡（人物小卡 / 连线两端与关系）。
 * Esc 退出中心视图由 App 全局处理，这里不重复绑定。
 */
import { memo, type RefObject } from 'react'
import type { GraphFaction, GraphNode } from '../../api'
import { factionColor, UNASSIGNED_FACTION_ID } from '../../factions'
import { FeedbackButton } from '../../feedback/FeedbackButton'
import { edgeDirection } from '../../relationDirection'
import { ChangeBadge } from '../PersonParts'
import { hoverCardCoords } from './hoverChannel'
import { edgeHardness, tagHardness } from './layout'
import type { GenealogyEdgeKind, GenealogyFamilySummary, GenealogySelection } from './types'
import type { HoverInfo } from './useGraphInstance'

const LINES = [
  { key: 'hard', label: '强', width: 2.2, dash: undefined, cap: undefined },
  { key: 'medium', label: '中', width: 1.8, dash: '6 4', cap: undefined },
  { key: 'soft', label: '弱', width: 1.6, dash: '1.5 4', cap: 'round' as const },
]

const GENEALOGY_LINES: { kinds: GenealogyEdgeKind[]; label: string; color: string; width: number; dash?: string }[] = [
  { kinds: ['birth'], label: '生亲', color: 'var(--hard)', width: 2.2 },
  { kinds: ['spouse'], label: '夫妻', color: 'var(--hard)', width: 3.1 },
  { kinds: ['adoptive'], label: '养亲', color: 'var(--hard)', width: 2, dash: '6 3' },
  { kinds: ['step'], label: '继亲', color: 'var(--medium)', width: 2, dash: '6 2 2 2' },
  { kinds: ['ex_spouse'], label: '前任', color: 'var(--medium)', width: 1.8, dash: '4 3' },
  { kinds: ['engaged'], label: '婚约', color: 'var(--medium)', width: 1.7, dash: '2 3' },
  { kinds: ['cross_spouse'], label: '跨代配偶', color: 'var(--hard)', width: 2.2, dash: '5 2.5' },
  { kinds: ['sibling', 'indirect'], label: '手足 / 间接亲属', color: 'var(--medium)', width: 1.7, dash: '5 4' },
  { kinds: ['in_law'], label: '姻亲', color: 'var(--soft)', width: 1.5, dash: '2 4' },
  { kinds: ['non_kin'], label: '非血缘关系', color: 'var(--muted)', width: 1.5, dash: '4 3' },
]

export const GraphLegend = memo(function GraphLegend({
  factions,
  showFactions,
  focusSingle,
  affinity,
  factionFallback,
  genealogyUsedKinds,
}: {
  factions: GraphFaction[]
  showFactions: boolean
  focusSingle: boolean
  affinity: boolean
  /** 选了势力分区却没有势力可分时的说明（此时已改用亲疏扇区） */
  factionFallback?: string | null
  /** 族谱专视下当前图实际使用的线型；非空时切为族谱图例 */
  genealogyUsedKinds?: GenealogyEdgeKind[] | null
}) {
  const isGenealogy = Boolean(genealogyUsedKinds)
  const usedSet = genealogyUsedKinds ? new Set(genealogyUsedKinds) : null
  const genLines = usedSet ? GENEALOGY_LINES.filter((item) => item.kinds.some((k) => usedSet.has(k))) : []

  return (
    <details className="float fx-legend" open>
      <summary>{isGenealogy ? '族谱图例' : '图例'}</summary>
      <div className="lg">
        {isGenealogy ? (
          genLines.map((l) => (
            <div key={l.label}>
              <svg viewBox="0 0 30 8" aria-hidden>
                <line
                  x1="1"
                  y1="4"
                  x2="29"
                  y2="4"
                  stroke={l.color}
                  strokeWidth={l.width}
                  strokeDasharray={l.dash}
                  strokeLinecap="round"
                />
              </svg>
              {l.label}
            </div>
          ))
        ) : (
          <>
            {LINES.map((l) => (
              <div key={l.key}>
                <svg viewBox="0 0 30 8" aria-hidden>
                  <line
                    x1="1"
                    y1="4"
                    x2="29"
                    y2="4"
                    stroke={`var(--${l.key})`}
                    strokeWidth={l.width}
                    strokeDasharray={l.dash}
                    strokeLinecap={l.cap}
                  />
                </svg>
                {l.label}
              </div>
            ))}
            <div>
              <svg viewBox="0 0 30 8" aria-hidden>
                <path d="M1 4H27M22 1L27 4L22 7" fill="none" stroke="var(--hard)" strokeWidth="1.5" />
              </svg>
              有向
            </div>
            <div>
              <svg viewBox="0 0 30 8" aria-hidden>
                <line x1="1" y1="4" x2="29" y2="4" stroke="var(--hard)" strokeWidth="1.5" />
              </svg>
              无向
            </div>
          </>
        )}
        {focusSingle && (
          <div>
            <svg viewBox="0 0 30 8" aria-hidden>
              <line x1="1" y1="4" x2="29" y2="4" stroke="var(--hard)" strokeWidth="3.8" />
            </svg>
            本章
          </div>
        )}
      </div>
      {showFactions && factions.length > 0 && (
        <div className="lg lg-factions">
          {factions.map((f) => (
            <div key={f.faction_id} title={`${f.name} · ${f.member_ids.length} 人`}>
              <span className="dot" style={{ background: factionColor(f) }} />
              <span className="nm">{f.name}</span>
              {f.faction_id !== UNASSIGNED_FACTION_ID && <FeedbackButton compact target={{ targetKind: 'GROUP', targetRef: f.faction_id, targetLabel: f.name }} />}
            </div>
          ))}
        </div>
      )}
      {factionFallback && <div className="lg-hint warn">{factionFallback}</div>}
      {affinity && <div className="lg-hint">离中心越近，与中心人物的关系越硬；与中心人物的连线悬停或选中时显示</div>}
      {isGenealogy && <div className="lg-hint">自上而下为相对辈分；点选人物高亮其直系先祖、后代与配偶</div>}
    </details>
  )
})

export function EgoCrumb({ scope, name, onExit }: { scope: string; name: string; onExit?: () => void }) {
  return (
    <div className="float fx-crumb" role="navigation" aria-label="中心视图">
      <span>
        {scope} › <b>{name}</b> 的关系
      </span>
      <button type="button" onClick={() => onExit?.()}>
        退出 <kbd>Esc</kbd>
      </button>
    </div>
  )
}

/** 族谱专视顶部路径条：支持多家族切换、叠加非血缘关系开关与 Esc 退出。 */
export function GenealogyCrumb({
  scope,
  families,
  selection,
  generationCount,
  memberCount,
  showNonKin,
  onSelectFamily,
  onToggleNonKin,
  onExit,
}: {
  scope: string
  families: GenealogyFamilySummary[]
  selection: GenealogySelection
  generationCount?: number
  memberCount?: number
  showNonKin: boolean
  onSelectFamily?: (id: GenealogySelection) => void
  onToggleNonKin?: (show: boolean) => void
  onExit?: () => void
}) {
  const current = selection === 'all' ? null : (families.find((f) => f.id === selection) ?? families[0] ?? null)
  const gens = generationCount ?? current?.generationCount ?? 0
  const count = memberCount ?? current?.memberIds.length ?? 0

  return (
    <div className="float fx-crumb fx-crumb-gen" role="navigation" aria-label="族谱视图">
      <span className="crumb-main">
        {scope} ›{' '}
        {families.length > 1 ? (
          <select
            className="crumb-select"
            aria-label="切换家族"
            value={selection === 'all' ? 'all' : (current?.id ?? families[0].id)}
            onChange={(e) => onSelectFamily?.(e.target.value)}
          >
            {families.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}（{f.memberIds.length} 人）
              </option>
            ))}
            <option value="all">全部家族并排（{families.length} 组）</option>
          </select>
        ) : (
          <b>{current?.name ?? '族谱'}</b>
        )}
        {count > 0 && (
          <em className="crumb-meta">
            {gens} 代 · {count} 人
          </em>
        )}
      </span>
      <label className="crumb-toggle" title="叠加显示家族成员之间的硬 / 中级非血缘关系（如恋人、敌对、主仆）">
        <input
          type="checkbox"
          checked={showNonKin}
          onChange={(e) => onToggleNonKin?.(e.target.checked)}
        />
        叠加非血缘
      </label>
      <button type="button" onClick={() => onExit?.()}>
        退出 <kbd>Esc</kbd>
      </button>
    </div>
  )
}

/** 大型多代宗族书的一次性轻提示胶囊（PRD §5.7.7 B），不抢占默认势力分区视图。 */
export function GenealogyPrompt({
  family,
  familyCount,
  onOpen,
  onDismiss,
}: {
  family: GenealogyFamilySummary
  familyCount: number
  onOpen: () => void
  onDismiss: () => void
}) {
  return (
    <div className="float fx-gen-prompt" role="status">
      <span>
        检测到 <b>{family.name}</b>（{family.generationCount} 代 · {family.memberIds.length} 人
        {familyCount > 1 ? `，共 ${familyCount} 组家族` : ''}）
      </span>
      <button type="button" className="btn-gen-open" onClick={onOpen}>
        查看族谱
      </button>
      <button type="button" className="btn-gen-close" aria-label="不再提示" onClick={onDismiss}>
        ✕
      </button>
    </div>
  )
}

const IMPORTANCE_LABEL: Record<string, string> = { main: '主角', supporting: '配角', minor: '龙套' }
const HARDNESS_LABEL = { hard: '强', medium: '中', soft: '弱' }

/** 悬停浮卡：位置跟随指针，靠右 / 靠下时翻到另一侧，不出画布（transform GPU 定位避免回流） */
export function HoverCard({
  cardRef,
  info,
  width,
  height,
  nameOf,
  singleChapter,
  generationOf,
}: {
  cardRef?: RefObject<HTMLDivElement | null>
  info: HoverInfo
  width: number
  height: number
  nameOf: (id: string) => string
  singleChapter: boolean
  generationOf?: Record<string, number> | null
}) {
  const { left, top } = hoverCardCoords(info.x, info.y, width, height)

  return (
    <div
      ref={cardRef}
      className="float graph-tip"
      style={{ left: 0, top: 0, transform: `translate3d(${left}px, ${top}px, 0)`, willChange: 'transform' }}
      role="tooltip"
    >
      {info.kind === 'node' ? (
        <NodeTip
          node={info.node}
          singleChapter={singleChapter}
          generation={generationOf?.[info.node.person_id]}
        />
      ) : (
        <>
          <b>
            {nameOf(info.edge.person_a)} {edgeDirection(info.edge).symbol} {nameOf(info.edge.person_b)}
          </b>
          <span className="meta"> · {HARDNESS_LABEL[edgeHardness(info.edge)]}关系</span>
          <ul>
            {info.edge.tags.slice(0, 4).map((t) => (
              <li key={t.key}>
                <span className={`hsym ${tagHardness(t)}`} />
                {t.label}
                <ChangeBadge change={t.focus_change ?? t.latest_change} />
                {t.in_focus_chapter && <em>本章</em>}
              </li>
            ))}
            {info.edge.tags.length > 4 && <li className="meta">另有 {info.edge.tags.length - 4} 种</li>}
          </ul>
          <div className="meta">单击看依据原文</div>
        </>
      )}
    </div>
  )
}

function NodeTip({
  node,
  singleChapter,
  generation,
}: {
  node: GraphNode
  singleChapter: boolean
  generation?: number
}) {
  const common = node.common_name && node.common_name !== node.name ? node.common_name : null
  return (
    <>
      <b>{node.name}</b>
      {common && <span className="meta">（常称 {common}）</span>}
      <span className="meta">
        {generation != null ? ` · 第 ${generation + 1} 代` : ''}
        {' '}
        · {IMPORTANCE_LABEL[node.importance] ?? node.importance} · 出场 {node.appearance_count} 章
      </span>
      {singleChapter ? (
        <p className="meta">单章视图不显示全书简介，单击看本章摘要</p>
      ) : (
        <p>{node.bio || '路人，暂无简介'}</p>
      )}
      <div className="meta">单击看详情 · 双击以此人为中心</div>
    </>
  )
}
