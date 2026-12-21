/** 单章抽取响应到前端账本结构的纯函数适配（无浏览器环境依赖，可供 Node 契约测试直接导入）。 */
import type { RelationTypeMeta } from './api/graph'
import type { ChapterLedger, ChapterRelation, ExtractionResponse, LedgerPerson } from './api/ledger'

const HARDNESS_LABEL: Record<string, string> = { hard: '硬关系', medium: '中关系', soft: '软关系' }

function mergeLedgerPersons(persons: ExtractionResponse['persons'], pid: (local: string) => string): LedgerPerson[] {
  const merged = new Map<string, { name: string; aliases: Set<string>; mapped: boolean }>()
  for (const p of persons) {
    const id = pid(p.local_id)
    const names = p.names.map((n) => n.name.trim()).filter(Boolean)
    const mapped = p.existing_person_id != null
    const existing = merged.get(id)
    if (!existing) {
      merged.set(id, { name: names[0] ?? p.local_id, aliases: new Set(names.slice(1)), mapped })
      continue
    }
    existing.mapped = existing.mapped || mapped
    for (const n of names) if (n !== existing.name) existing.aliases.add(n)
  }
  return [...merged.entries()].map(([person_id, entry]) => ({
    person_id,
    name: entry.name,
    aliases_in_chapter: [...entry.aliases],
    mapped: entry.mapped,
  }))
}

function toLedgerRelation(
  r: ExtractionResponse['relations'][number],
  chapterId: number,
  typeById: Map<string, RelationTypeMeta>,
  pid: (local: string) => string,
): ChapterRelation {
  const known = r.type.type_id ? typeById.get(r.type.type_id) : undefined
  const proposed = r.type.new_type
  const ev = r.evidence[0]
  const status = r.verdict === 'supported' ? 'confirmed' : r.verdict === 'refuted' ? 'rejected' : 'pending'
  return {
    relation_id: r.id,
    change: r.change,
    raw_relation: r.description,
    predicate: r.type.type_id ?? null,
    status,
    verification_reason: r.assessment_basis,
    person_a: pid(r.source),
    person_b: pid(r.target),
    label: known?.label ?? proposed?.name ?? r.type.type_id ?? '',
    category: known?.category ?? HARDNESS_LABEL[proposed?.hardness ?? ''] ?? '',
    definition: known?.definition ?? proposed?.definition ?? '',
    directed: known?.directed ?? proposed?.directed ?? false,
    subject_role: known?.subject_role ?? proposed?.source_role ?? '',
    object_role: known?.object_role ?? proposed?.target_role ?? '',
    evidence: {
      chapter_id: chapterId,
      quote: ev?.quotes.map((q) => q.text).join('……') ?? '',
      note: ev?.note ?? '',
    },
  }
}

/** 把后端单章抽取载荷适配为账本结构：按全书 ID 合并跨块重复人物，保留未入册标记。 */
export function toChapterLedger(x: ExtractionResponse, types: RelationTypeMeta[]): ChapterLedger {
  const typeById = new Map(types.map((t) => [t.predicate, t]))
  const idOf = new Map(x.persons.map((p) => [p.local_id, p.existing_person_id ?? p.local_id]))
  const pid = (local: string) => idOf.get(local) ?? local
  return {
    analysis_status: x.analysis_status,
    warnings: x.warnings,
    chapter_id: x.chapter_id,
    summary: x.summary,
    persons: mergeLedgerPersons(x.persons, pid),
    relations: x.relations.map((r) => toLedgerRelation(r, x.chapter_id, typeById, pid)),
    events: x.interactions.map((i) => ({ description: i.description, persons: i.participants.map(pid) })),
  }
}
