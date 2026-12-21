/** 单章账本业务接口：获取单章抽取结果并转换为账本面板结构。 */
import { toChapterLedger } from '../ledgerAdapter'
import { request } from './client'
import { getRelationTypes, type RelationChange, type RelationDescriptor, type RelationTypeMeta } from './graph'

export { toChapterLedger } from '../ledgerAdapter'

export type LedgerEvidence = {
  chapter_id: number
  quote: string
  note: string
}

export type ChapterRelation = RelationDescriptor & {
  relation_id: string
  change?: RelationChange
  raw_relation: string
  predicate: string | null
  status: 'pending' | 'confirmed' | 'rejected'
  verification_reason: string
  person_a: string
  person_b: string
  evidence: LedgerEvidence
}

export type LedgerRelation = ChapterRelation

export type LedgerPerson = {
  person_id: string
  aliases_in_chapter: string[]
  /** 本章内的称呼（新人物尚无全书 ID 时用于显示） */
  name?: string
  /** 是否已映射到全书人物（未映射时仅展示，禁用图谱定位） */
  mapped?: boolean
}

export type LedgerEvent = {
  description: string
  persons: string[]
}

export type ChapterLedger = {
  analysis_status?: 'complete' | 'partial'
  warnings?: string[]
  chapter_id: number
  persons: LedgerPerson[]
  relations: ChapterRelation[]
  events: LedgerEvent[]
  summary: string
}

type ExtractionEvidence = { note: string; quotes: { text: string }[] }

type ProposedType = {
  name: string
  definition: string
  hardness: string | null
  directed: boolean | null
  source_role: string | null
  target_role: string | null
}

export type ExtractionResponse = {
  chapter_id: number
  analysis_status: 'complete' | 'partial'
  warnings: string[]
  summary: string
  persons: { local_id: string; existing_person_id: string | null; names: { name: string }[] }[]
  relations: {
    id: string
    source: string
    target: string
    type: { type_id?: string; new_type?: ProposedType }
    change?: RelationChange
    description: string
    evidence: ExtractionEvidence[]
    verdict: 'supported' | 'undetermined' | 'refuted'
    assessment_basis: string
  }[]
  interactions: { participants: string[]; description: string }[]
}

/** 单章抽取结果，转换成账本面板的结构；人物 ID 用已绑定的全书 ID，新人物用章内编号。 */
export async function getChapterLedger(bookId: string, chapterId: number): Promise<ChapterLedger> {
  const [x, types] = await Promise.all([
    request<ExtractionResponse>(`/api/books/${bookId}/chapters/${chapterId}/result`),
    getRelationTypes(bookId).catch(() => [] as RelationTypeMeta[]),
  ])
  return toChapterLedger(x, types)
}
