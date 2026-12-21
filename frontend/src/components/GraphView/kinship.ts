/** 从图谱标签识别亲属、确定相对世代并命名家族，供局部排布与专视共用。 */
import type { GraphData, GraphEdge, GraphFaction, GraphNode, GraphTag } from '../../api'
import { UNASSIGNED_FACTION_ID } from '../../factions'
import type { GenealogyEdgeKind, GenealogyFamilySummary } from './types'

// ── 1. 血缘 / 婚姻边分类 ──────────────────────────────────

type KinCategory = 'parental' | 'marital' | 'sibling' | 'grandparent' | 'uncle_aunt' | 'cousin' | 'in_law'

type KinRule = {
  category: KinCategory
  kind: GenealogyEdgeKind
  /** 有向边跨代数（source → target 的世代增量）；无向同代边为 0 */
  delta: number
  /** 优先级（用于破环与主边选择） */
  priority: number
  /** 是否仅作家族内辅助展示，不独立串联连通分量 */
  auxiliary?: boolean
  /** 手足长幼有序（source 年长于 target） */
  orderedSibling?: boolean
}

const KIN_BY_PREDICATE: Record<string, KinRule> = {
  parent_of: { category: 'parental', kind: 'birth', delta: 1, priority: 100 },
  adoptive_parent_of: { category: 'parental', kind: 'adoptive', delta: 1, priority: 90 },
  step_parent_of: { category: 'parental', kind: 'step', delta: 1, priority: 85 },
  spouse_of: { category: 'marital', kind: 'spouse', delta: 0, priority: 80 },
  ex_spouse_of: { category: 'marital', kind: 'ex_spouse', delta: 0, priority: 70 },
  engaged_to: { category: 'marital', kind: 'engaged', delta: 0, priority: 40, auxiliary: true },
  elder_sibling_of: { category: 'sibling', kind: 'sibling', delta: 0, priority: 75, orderedSibling: true },
  sibling_of: { category: 'sibling', kind: 'sibling', delta: 0, priority: 65 },
  paternal_grandparent_of: { category: 'grandparent', kind: 'indirect', delta: 2, priority: 60 },
  maternal_grandparent_of: { category: 'grandparent', kind: 'indirect', delta: 2, priority: 60 },
  grandparent_of: { category: 'grandparent', kind: 'indirect', delta: 2, priority: 58 },
  paternal_uncle_aunt_of: { category: 'uncle_aunt', kind: 'indirect', delta: 1, priority: 55 },
  maternal_uncle_aunt_of: { category: 'uncle_aunt', kind: 'indirect', delta: 1, priority: 55 },
  uncle_aunt_of: { category: 'uncle_aunt', kind: 'indirect', delta: 1, priority: 53 },
  elder_paternal_cousin_of: { category: 'cousin', kind: 'indirect', delta: 0, priority: 50 },
  elder_cousin_of: { category: 'cousin', kind: 'indirect', delta: 0, priority: 50 },
  cousin_of: { category: 'cousin', kind: 'indirect', delta: 0, priority: 48 },
  in_law_of: { category: 'in_law', kind: 'in_law', delta: 0, priority: 30, auxiliary: true },
}

/** 旧数据缺少 predicate 时按中文标签兜底 */
const KIN_BY_LABEL: Record<string, string> = {
  亲子: 'parent_of',
  养亲: 'adoptive_parent_of',
  继亲: 'step_parent_of',
  夫妻: 'spouse_of',
  前任: 'ex_spouse_of',
  婚约: 'engaged_to',
  '手足（长幼）': 'elder_sibling_of',
  兄弟姐妹: 'sibling_of',
  '祖孙（父系）': 'paternal_grandparent_of',
  '祖孙（母系）': 'maternal_grandparent_of',
  祖孙: 'grandparent_of',
  '叔侄（父系）': 'paternal_uncle_aunt_of',
  '舅甥（母系）': 'maternal_uncle_aunt_of',
  叔侄: 'uncle_aunt_of',
  '堂亲（长幼）': 'elder_paternal_cousin_of',
  '表亲（长幼）': 'elder_cousin_of',
  堂表亲: 'cousin_of',
  姻亲: 'in_law_of',
}

export type KinLink = {
  edge: GraphEdge
  tag: GraphTag
  rule: KinRule
  /** 有向边为规范主语（长辈 / 兄姐）；无向边为字典序较小者 */
  from: string
  to: string
}

export function kinRuleOf(tag: GraphTag): KinRule | null {
  const pred = tag.predicate?.trim()
  if (pred) return Object.hasOwn(KIN_BY_PREDICATE, pred) ? KIN_BY_PREDICATE[pred] : null
  const fallback = KIN_BY_LABEL[tag.label]
  return fallback ? KIN_BY_PREDICATE[fallback] : null
}

function collectKinLinks(edges: GraphEdge[], allowed?: Set<string>): KinLink[] {
  const links: KinLink[] = []
  for (const edge of edges) {
    if (allowed && (!allowed.has(edge.person_a) || !allowed.has(edge.person_b))) continue
    if (edge.person_a === edge.person_b) continue
    for (const tag of edge.tags) {
      const rule = kinRuleOf(tag)
      if (!rule) continue
      let from: string
      let to: string
      if (rule.delta > 0 || rule.orderedSibling) {
        // 旧数据若没有规范主语，不能用人物 ID 的排序猜测亲子方向。
        if (tag.canonical_source_person_id !== edge.person_a && tag.canonical_source_person_id !== edge.person_b) continue
        from = tag.canonical_source_person_id
        to = from === edge.person_a ? edge.person_b : edge.person_a
      } else {
        ;[from, to] = edge.person_a < edge.person_b ? [edge.person_a, edge.person_b] : [edge.person_b, edge.person_a]
      }
      links.push({ edge, tag, rule, from, to })
    }
  }
  return links
}

const IMPORTANCE_RANK: Record<string, number> = { main: 3, supporting: 2, minor: 1 }

function personWeight(n: GraphNode, degree: Map<string, number>): number {
  return (IMPORTANCE_RANK[n.importance] ?? 1) * 100 + (degree.get(n.person_id) ?? 0) * 4 + (n.appearance_count ?? 0)
}

// ── 2. 有向破环 + 世代分层 ────────────────────────────────

type GenerationResult = {
  genOf: Map<string, number>
  generationCount: number
  /** 剔除回边后的安全跨代链接 */
  safeLinks: KinLink[]
}

function canReach(adj: Map<string, Set<string>>, start: string, target: string): boolean {
  if (start === target) return true
  const seen = new Set<string>([start])
  const stack = [start]
  while (stack.length) {
    const cur = stack.pop()!
    for (const next of adj.get(cur) ?? []) {
      if (next === target) return true
      if (!seen.has(next)) {
        seen.add(next)
        stack.push(next)
      }
    }
  }
  return false
}

/**
 * 为连通分量内的所有成员分配整数相对世代（0 起，0 为最高辈分）：
 * - 先破除异常跨代有向环（防御偶发方向写反）；
 * - 强血缘约束决定世代，婚姻仅作低权重软同代偏好（跨代通婚不扭曲血缘辈分）；
 * - 严格保持所有无环生亲 / 养亲 / 继亲满足 gen[child] >= gen[parent] + 1。
 */
function assignGenerations(memberIds: string[], links: KinLink[]): GenerationResult {
  // 1. 破环：按优先级与展示分降序加入跨代有向边
  const directed = links
    .filter((l) => l.rule.delta > 0)
    .sort((a, b) => b.rule.priority - a.rule.priority || b.tag.display_score - a.tag.display_score)
  const dagAdj = new Map<string, Set<string>>()
  const dagLinks: KinLink[] = []
  const kept = new Set<KinLink>()
  for (const l of directed) {
    if (canReach(dagAdj, l.to, l.from)) continue
    if (!dagAdj.has(l.from)) dagAdj.set(l.from, new Set())
    dagAdj.get(l.from)!.add(l.to)
    dagLinks.push(l)
    kept.add(l)
  }
  const safeLinks = links.filter((l) => l.rule.delta === 0 || kept.has(l))

  // 2. 拓扑最长路径初值（跨代 DAG）
  const inDeg = new Map<string, number>(memberIds.map((id) => [id, 0]))
  const outEdges = new Map<string, KinLink[]>(memberIds.map((id) => [id, []]))
  const inEdges = new Map<string, KinLink[]>(memberIds.map((id) => [id, []]))
  for (const l of dagLinks) {
    outEdges.get(l.from)?.push(l)
    inEdges.get(l.to)?.push(l)
    inDeg.set(l.to, (inDeg.get(l.to) ?? 0) + 1)
  }
  const topo: string[] = []
  const queue = memberIds.filter((id) => (inDeg.get(id) ?? 0) === 0).sort()
  while (queue.length) {
    const u = queue.shift()!
    topo.push(u)
    for (const l of outEdges.get(u) ?? []) {
      const next = (inDeg.get(l.to) ?? 1) - 1
      inDeg.set(l.to, next)
      if (next === 0) queue.push(l.to)
    }
  }
  for (const id of memberIds) if (!topo.includes(id)) topo.push(id)

  const g = new Map<string, number>(memberIds.map((id) => [id, 0]))
  for (const u of topo) {
    const gu = g.get(u) ?? 0
    for (const l of outEdges.get(u) ?? []) {
      const target = gu + l.rule.delta
      if (target > (g.get(l.to) ?? 0)) g.set(l.to, target)
    }
  }
  // 向上拉紧无入边的祖先（避免仅有一对低代后代的祖先被卡在第 0 代）
  for (let i = topo.length - 1; i >= 0; i--) {
    const u = topo[i]
    const outs = outEdges.get(u) ?? []
    if ((inEdges.get(u)?.length ?? 0) === 0 && outs.length > 0) {
      let minTop = Infinity
      for (const l of outs) minTop = Math.min(minTop, (g.get(l.to) ?? 0) - l.rule.delta)
      if (Number.isFinite(minTop)) g.set(u, minTop)
    }
  }

  // 3. 构造加权松弛邻接表（血缘强权，婚姻软权）
  type Constraint = { other: string; offset: number; weight: number }
  const constraints = new Map<string, Constraint[]>(memberIds.map((id) => [id, []]))
  const weightOf = (rule: KinRule) => {
    if (rule.category === 'parental') return rule.kind === 'birth' ? 14 : 11
    if (rule.category === 'grandparent') return 9
    if (rule.category === 'uncle_aunt') return 7
    if (rule.category === 'sibling') return 7
    if (rule.category === 'cousin') return 5
    if (rule.kind === 'spouse') return 2.2
    if (rule.kind === 'ex_spouse') return 1.8
    if (rule.kind === 'engaged') return 1.2
    return 0.5
  }
  for (const l of safeLinks) {
    if (l.rule.category === 'in_law') continue
    const w = weightOf(l.rule)
    // 目标关系：g[to] - g[from] ≈ delta
    constraints.get(l.from)?.push({ other: l.to, offset: -l.rule.delta, weight: w })
    constraints.get(l.to)?.push({ other: l.from, offset: l.rule.delta, weight: w })
  }

  // 无跨代边的人先按同代邻居传播初值，避免孤立悬空在 0 代
  const hasDirected = new Set<string>()
  for (const l of dagLinks) {
    hasDirected.add(l.from)
    hasDirected.add(l.to)
  }
  if (hasDirected.size > 0) {
    const seeded = new Set(hasDirected)
    const bfs = [...hasDirected]
    while (bfs.length) {
      const u = bfs.shift()!
      for (const c of constraints.get(u) ?? []) {
        if (seeded.has(c.other)) continue
        g.set(c.other, (g.get(u) ?? 0) - c.offset)
        seeded.add(c.other)
        bfs.push(c.other)
      }
    }
  }

  // 4. 迭代带权松弛
  const vals = new Map<string, number>(g)
  for (let iter = 0; iter < 32; iter++) {
    for (const u of topo) {
      const list = constraints.get(u) ?? []
      if (!list.length) continue
      let num = 0
      let den = 0
      for (const c of list) {
        num += ((vals.get(c.other) ?? 0) + c.offset) * c.weight
        den += c.weight
      }
      if (den > 0) vals.set(u, num / den)
    }
  }

  const genOf = new Map<string, number>()
  for (const id of memberIds) genOf.set(id, Math.round(vals.get(id) ?? 0))

  // 同胞关系是严格同代约束。加权松弛只能作为初值，不能让「哥哥 / 弟弟」被父子路径拉到不同世代。
  const siblingParent = new Map<string, string>(memberIds.map((id) => [id, id]))
  const siblingFind = (id: string): string => {
    let root = siblingParent.get(id) ?? id
    while (root !== (siblingParent.get(root) ?? root)) root = siblingParent.get(root) ?? root
    let current = id
    while (current !== root) {
      const next = siblingParent.get(current) ?? current
      siblingParent.set(current, root)
      current = next
    }
    return root
  }
  const siblingUnion = (a: string, b: string) => {
    const ra = siblingFind(a)
    const rb = siblingFind(b)
    if (ra !== rb) siblingParent.set(rb, ra)
  }
  for (const l of safeLinks) {
    if (l.rule.category === 'sibling') siblingUnion(l.from, l.to)
  }
  const siblingGroups = new Map<string, string[]>()
  for (const id of memberIds) {
    const root = siblingFind(id)
    if (!siblingGroups.has(root)) siblingGroups.set(root, [])
    siblingGroups.get(root)!.push(id)
  }
  const siblingGroupOf = new Map<string, string>()
  for (const [root, ids] of siblingGroups) for (const id of ids) siblingGroupOf.set(id, root)
  const raiseSiblingGroup = (id: string, minimum: number): boolean => {
    const group = siblingGroups.get(siblingGroupOf.get(id) ?? id) ?? [id]
    const current = Math.max(...group.map((member) => genOf.get(member) ?? 0))
    if (current >= minimum) return false
    for (const member of group) genOf.set(member, minimum)
    return true
  }
  // 先统一初始世代，再反复满足父子最小间隔。这样父子约束不会再次拆开同胞组件。
  for (const ids of siblingGroups.values()) {
    const generation = Math.max(...ids.map((id) => genOf.get(id) ?? 0))
    for (const id of ids) genOf.set(id, generation)
  }

  // 5. 强不变量兜底：确保所有无环 parental 边严格满足 gen[child] >= gen[parent] + 1，且同胞始终同代
  const parentalLinks = dagLinks.filter((l) => l.rule.category === 'parental')
  for (let pass = 0; pass < memberIds.length; pass++) {
    let changed = false
    for (const l of parentalLinks) {
      changed = raiseSiblingGroup(l.to, (genOf.get(l.from) ?? 0) + 1) || changed
    }
    for (const ids of siblingGroups.values()) {
      const generation = Math.max(...ids.map((id) => genOf.get(id) ?? 0))
      for (const id of ids) {
        if (genOf.get(id) !== generation) {
          genOf.set(id, generation)
          changed = true
        }
      }
    }
    if (!changed) break
  }
  // 同样尽量满足 grandparent / uncle_aunt，目标人物若属于同胞组件则整体上移。
  for (let pass = 0; pass < memberIds.length; pass++) {
    let changed = false
    for (const l of dagLinks) {
      if (l.rule.category === 'parental') continue
      changed = raiseSiblingGroup(l.to, (genOf.get(l.from) ?? 0) + l.rule.delta) || changed
    }
    if (!changed) break
  }

  // 6. 纯外嫁/外娶配偶对齐：没有跨代边、仅通过婚姻连向单一配偶的人，贴齐到配偶同代
  const maritalNeighbors = new Map<string, Set<string>>()
  for (const l of safeLinks) {
    if (l.rule.category !== 'marital') continue
    if (!maritalNeighbors.has(l.from)) maritalNeighbors.set(l.from, new Set())
    if (!maritalNeighbors.has(l.to)) maritalNeighbors.set(l.to, new Set())
    maritalNeighbors.get(l.from)!.add(l.to)
    maritalNeighbors.get(l.to)!.add(l.from)
  }
  for (const id of memberIds) {
    if (hasDirected.has(id)) continue
    const partners = [...(maritalNeighbors.get(id) ?? [])]
    if (partners.length === 1) {
      genOf.set(id, genOf.get(partners[0]) ?? 0)
    }
  }

  // 7. 压缩空代并归零（0..G-1）
  const usedGens = [...new Set(genOf.values())].sort((a, b) => a - b)
  const remap = new Map<number, number>()
  // 保留真实跳代（如祖孙之间缺父母隔 2 代），只平移起点到 0
  const minG = usedGens[0] ?? 0
  const maxG = usedGens[usedGens.length - 1] ?? 0
  for (const v of usedGens) remap.set(v, v - minG)
  for (const id of memberIds) genOf.set(id, remap.get(genOf.get(id) ?? minG) ?? 0)

  return { genOf, generationCount: maxG - minG + 1, safeLinks }
}

// ── 3. 家族连通分量提取与自动命名 ─────────────────────────

export type InternalFamily = GenealogyFamilySummary & {
  links: KinLink[]
  genOf: Map<string, number>
}

function autoNameFamily(
  memberIds: string[],
  genOf: Map<string, number>,
  nodeById: Map<string, GraphNode>,
  factions: GraphFaction[],
  degree: Map<string, number>,
  links: KinLink[],
): { name: string; factionIds: string[]; anchorId: string } {
  const realFactions = factions.filter((f) => f.faction_id !== UNASSIGNED_FACTION_ID)
  const factionCounts = new Map<string, number>()
  for (const id of memberIds) {
    const f = nodeById.get(id)?.primary_faction_id
    if (f && f !== UNASSIGNED_FACTION_ID) factionCounts.set(f, (factionCounts.get(f) ?? 0) + 1)
  }
  const rankedFactions = [...factionCounts.entries()]
    .map(([fid, count]) => {
      const f = realFactions.find((x) => x.faction_id === fid)
      const total = Math.max(1, f?.member_ids.length ?? count)
      return {
        fid,
        name: f?.name ?? '',
        family: f?.kind === 'family',
        count,
        famShare: count / memberIds.length,
        factionPurity: count / total,
      }
    })
    .filter((x) => x.name)
    .sort((a, b) => b.count - a.count || b.factionPurity - a.factionPurity)

  // 稳定锚点：最高世代中最重要的人物（用于稳定 familyId 和兜底命名）
  const topGen = Math.min(...memberIds.map((id) => genOf.get(id) ?? 0))
  const topMembers = memberIds
    .filter((id) => (genOf.get(id) ?? 0) === topGen)
    .sort((a, b) => personWeight(nodeById.get(b)!, degree) - personWeight(nodeById.get(a)!, degree) || a.localeCompare(b))
  const anchorId = topMembers[0] ?? memberIds[0]
  const anchorName = nodeById.get(anchorId)?.name ?? '家族'

  const factionIds = rankedFactions.map((x) => x.fid)

  // 势力重合不代表婚姻。仅在两个家族势力之间有明确婚姻时使用联姻命名。
  const candidates = rankedFactions.filter((f) => f.family)
  const top = candidates[0]
  if (top && top.famShare >= 0.5 && top.factionPurity >= 0.4) {
    return { name: top.name, factionIds, anchorId }
  }
  const [a, b] = candidates.filter((f) => f.famShare >= 0.2 && f.factionPurity >= 0.3)
  if (a && b && links.some((link) => {
    if (link.rule.kind !== 'spouse' && link.rule.kind !== 'ex_spouse') return false
    const from = nodeById.get(link.from)?.primary_faction_id
    const to = nodeById.get(link.to)?.primary_faction_id
    return (from === a.fid && to === b.fid) || (from === b.fid && to === a.fid)
  })) {
    return { name: `${a.name} · ${b.name}联姻谱`, factionIds, anchorId }
  }
  return { name: `${anchorName}一系`, factionIds, anchorId }
}

export function extractInternalFamilies(
  nodes: GraphNode[],
  edges: GraphEdge[],
  factions: GraphFaction[],
): InternalFamily[] {
  const nodeById = new Map(nodes.map((n) => [n.person_id, n]))
  const allowed = new Set(nodeById.keys())
  const allLinks = collectKinLinks(edges, allowed)
  if (!allLinks.length) return []

  // 用非 auxiliary 的亲属边构无向连通分量
  const adj = new Map<string, Set<string>>()
  const coreLinks = allLinks.filter((l) => !l.rule.auxiliary)
  for (const l of coreLinks) {
    if (!adj.has(l.from)) adj.set(l.from, new Set())
    if (!adj.has(l.to)) adj.set(l.to, new Set())
    adj.get(l.from)!.add(l.to)
    adj.get(l.to)!.add(l.from)
  }

  const degree = new Map<string, number>()
  for (const e of edges) {
    if (!allowed.has(e.person_a) || !allowed.has(e.person_b)) continue
    degree.set(e.person_a, (degree.get(e.person_a) ?? 0) + 1)
    degree.set(e.person_b, (degree.get(e.person_b) ?? 0) + 1)
  }

  const visited = new Set<string>()
  const families: InternalFamily[] = []

  for (const start of adj.keys()) {
    if (visited.has(start)) continue
    const comp: string[] = []
    const q = [start]
    visited.add(start)
    while (q.length) {
      const cur = q.shift()!
      comp.push(cur)
      for (const next of adj.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next)
          q.push(next)
        }
      }
    }
    if (comp.length < 4) continue
    const compSet = new Set(comp)
    const compLinks = allLinks.filter((l) => compSet.has(l.from) && compSet.has(l.to))
    // 至少有一条跨代边
    if (!compLinks.some((l) => l.rule.delta > 0)) continue

    const { genOf, generationCount, safeLinks } = assignGenerations(comp, compLinks)
    if (generationCount < 2) continue

    const { name, factionIds, anchorId } = autoNameFamily(comp, genOf, nodeById, factions, degree, safeLinks)
    const generationOf: Record<string, number> = {}
    for (const id of comp) generationOf[id] = genOf.get(id) ?? 0

    families.push({
      id: `fam:${anchorId}`,
      name,
      memberIds: comp.sort((a, b) => (genOf.get(a) ?? 0) - (genOf.get(b) ?? 0) || a.localeCompare(b)),
      generationCount,
      generationOf,
      factionIds,
      major: comp.length >= 15 && generationCount >= 3,
      links: safeLinks,
      genOf,
    })
  }

  const hasMain = (f: InternalFamily) => f.memberIds.some((id) => nodeById.get(id)?.importance === 'main')
  return families.sort(
    (a, b) =>
      b.memberIds.length - a.memberIds.length ||
      b.generationCount - a.generationCount ||
      Number(hasMain(b)) - Number(hasMain(a)) ||
      a.id.localeCompare(b.id),
  )
}

/** 从当前图数据提取所有有效家族摘要（人数 ≥ 4 且世代跨度 ≥ 2）。 */
export function extractFamilies(data: GraphData): GenealogyFamilySummary[] {
  return extractInternalFamilies(data.nodes, data.edges, data.factions).map(
    ({ id, name, memberIds, generationCount, generationOf, factionIds, major }) => ({
      id,
      name,
      memberIds,
      generationCount,
      generationOf,
      factionIds,
      major,
    }),
  )
}

/** 查某个人物所属的第一个有效家族 ID；不在任何家族中返回 null。 */
export function familyOfPerson(families: GenealogyFamilySummary[], personId: string): GenealogyFamilySummary | null {
  return families.find((f) => f.memberIds.includes(personId)) ?? null
}
