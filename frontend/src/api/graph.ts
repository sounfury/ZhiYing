/** 图谱、关系类型与人名册业务接口：图谱查询、关系类型注册表与只读人名册。 */
import { chapterFocusParams, type ChapterFocusParam } from '../chapterQuery'
import { request } from './client'

export type GraphEvidence = {
  chapter_id: number
  /** 一句话说明（PRD §5.6） */
  note: string
}

/** 关系硬度：硬 / 中 / 软（PRD §5.5） */
export type Hardness = 'hard' | 'medium' | 'soft'

export type RelationDescriptor = {
  label: string
  category: string
  definition: string
  directed: boolean
  subject_role: string
  object_role: string
}

export type RelationChange = 'establish' | 'ongoing' | 'change' | 'end'

export type GraphTimelinePoint = {
  chapter_id: number
  type_id: string
  type_name: string
  term: string
  change: RelationChange
  note: string
}

export type GraphTag = RelationDescriptor & {
  key: string
  predicate: string | null
  relation_ids: string[]
  chapter_ids: number[]
  evidences: GraphEvidence[]
  display_score: number
  /** 硬度档；旧数据缺省时按 category 推断 */
  hardness?: Hardness
  /** 规范关系的源端（如亲子中的父母），不随展示称谓切换。 */
  canonical_source_person_id?: string
  /** 有向关系的主语一方（subject_role 指它） */
  source_person_id?: string
  /** 该关系有聚焦章节的依据（仅章节聚焦响应带；旧数据缺省） */
  in_focus_chapter?: boolean
  latest_change?: RelationChange | null
  focus_change?: RelationChange | null
}

export type GraphEdge = {
  person_a: string
  person_b: string
  tags: GraphTag[]
  latest_change?: RelationChange | null
  timeline?: GraphTimelinePoint[]
}

export type GraphNode = {
  person_id: string
  name: string
  /** 图谱画布优先展示的高频常用名（通过后端保护门禁）；缺省时回退 name */
  common_name?: string | null
  aliases: string[]
  gender: string
  importance: string
  appearance_count: number
  bio: string
  /** 全部势力归属（可多归属） */
  faction_ids: string[]
  /** 布局落块用的主势力；null = 未归属 */
  primary_faction_id: string | null
  /** 归属由邻居传播推断而来，非 LLM 显式抽取 */
  faction_inferred: boolean
  /** 出场章节（与 ChapterBrief.chapter_id 同口径，按阅读顺序）；旧数据缺省 */
  chapter_ids?: number[]
}

export type GraphFaction = {
  faction_id: string
  name: string
  kind: string
  /** 环形排列序：相邻块共享桥接人物更多 */
  order: number
  /** 主势力落在此块的成员（布局按此装填） */
  member_ids: string[]
  /** 含次要归属的全部成员 */
  all_member_ids: string[]
  inferred: boolean
  needs_review: string[]
}

export type GraphData = {
  book_id: string
  /** 本次图查询固定读取的真实结果版本；尚无已发布结果时为空。 */
  revision_id: string | null
  /** 当前章节聚焦范围；null / 缺省 = 全书视图 */
  chapter_focus?: ChapterFocusParam | null
  chapter_range: number[]
  total_chapters: number
  nodes: GraphNode[]
  edges: GraphEdge[]
  factions: GraphFaction[]
  /** 分区方式；degraded 表示既没有归纳出的团体、也无法按阶段推断，势力分区不可用 */
  partition_mode: string
  /** 分区降级原因（degraded 时给出） */
  partition_degraded_reason: string | null
  filtered_count: number
  filtered_persons: { person_id: string; name: string }[]
}

export type GraphQuery = {
  /** 章节聚焦；缺省 = 全书 */
  focus?: ChapterFocusParam
  min_appearance?: number
  predicate_filter?: string
  category_filter?: string
}

export function getGraph(bookId: string, q: GraphQuery = {}): Promise<GraphData> {
  const params = new URLSearchParams(q.focus ? chapterFocusParams(q.focus) : {})
  if (q.min_appearance != null) params.set('min_appearance', String(q.min_appearance))
  if (q.category_filter) params.set('category_filter', q.category_filter)
  if (q.predicate_filter) params.set('predicate_filter', q.predicate_filter)
  const qs = params.toString()
  return request<GraphData>(`/api/books/${bookId}/graph${qs ? `?${qs}` : ''}`)
}

// ── Cast / 人名册 ──

export type CastPerson = {
  person_id: string
  name: string
  aliases: string[]
  bio: string
  gender: string
  importance: string
}

/** 人名册只读（PRD §5.8：本期不做人工合并 / 改名） */
export type Cast = {
  persons: CastPerson[]
}

type CastResponse = {
  persons: {
    person_id: string
    name: string
    aliases: string[]
    bio: string | null
    gender: string
    importance: string | null
  }[]
}

export async function getCast(bookId: string): Promise<Cast> {
  const data = await request<CastResponse>(`/api/books/${bookId}/cast`)
  return {
    persons: (data.persons ?? []).map((p) => ({
      person_id: p.person_id,
      name: p.name,
      aliases: p.aliases,
      bio: p.bio ?? '',
      gender: p.gender,
      importance: p.importance ?? '',
    })),
  }
}

// ── Relation type meta ──

export type RelationTypeMeta = RelationDescriptor & {
  predicate: string
  aliases: string[]
  display_priority: number
}

const HARDNESS_PRIORITY: Record<string, number> = { hard: 0, medium: 1, soft: 2 }

export async function getRelationTypes(bookId: string): Promise<RelationTypeMeta[]> {
  const data = await request<{ relation_types: (RelationTypeMeta & { hardness?: string })[] }>(
    `/api/books/${bookId}/relation-types`,
  )
  return data.relation_types.map((t) => ({
    ...t,
    display_priority: t.display_priority ?? HARDNESS_PRIORITY[t.hardness ?? ''] ?? 3,
  }))
}
