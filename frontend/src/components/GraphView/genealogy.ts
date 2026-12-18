/** 族谱专视和势力块内排座共用的分层布局、结合节点、正交路由与直系高亮。 */
import type { GraphData, GraphEdge, GraphNode, GraphTag } from '../../api'
import { graphLabel } from '../personUtils'
import { factionSlot } from '../../factions'
import { extractInternalFamilies, kinRuleOf, type InternalFamily, type KinLink } from './kinship'
export { extractFamilies, familyOfPerson } from './kinship'
import { sampleCurve, sampleOrtho } from './curveGeometry'
import { distance, nameFontSize, textWidth, type Point } from './geometry'
import type {
  GenealogyEdgeKind,
  Hardness,
  Scene,
  SceneEdge,
  SceneLane,
  SceneNode,
  SceneUnion,
} from './types'

function nodeRadiusOf(importance: string): number {
  return importance === 'main' ? 27 : importance === 'supporting' ? 20 : 14
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`
}

function tagHardnessOf(tag: GraphTag): Hardness {
  const h = tag.hardness
  if (h === 'hard' || h === 'medium' || h === 'soft') return h
  if (tag.category === '硬关系') return 'hard'
  if (tag.category === '软关系') return 'soft'
  return 'medium'
}

// ── 4. 虚拟结合节点（Union）+ Sugiyama 分层排座 ────────────

type LayoutMetrics = {
  genGap: number
  spouseGap: number
  unitGap: number
  unionOffset: number
  busGap: number
  busSlotStep: number
}

const FULL_METRICS: LayoutMetrics = {
  genGap: 176,
  spouseGap: 48,
  unitGap: 60,
  unionOffset: 30,
  busGap: 58,
  busSlotStep: 14,
}

const BLOCK_METRICS: LayoutMetrics = {
  genGap: 138,
  spouseGap: 36,
  unitGap: 42,
  unionOffset: 24,
  busGap: 46,
  busSlotStep: 11,
}

type MaritalPair = {
  a: string
  b: string
  link: KinLink
  kind: 'spouse' | 'ex_spouse' | 'engaged' | 'unmarried'
  crossGen: boolean
}

type FamilyUnion = {
  id: string
  parentIds: string[]
  childLinks: Map<string, KinLink> // childId -> 主 parental 边
  kind: SceneUnion['kind']
  gen: number
  /** 仅跨代双亲时为 true */
  crossGenParents?: boolean
}

type RowUnit = {
  id: string
  gen: number
  /** 同层从左到右排列的成员 ID（单身 1 人，夫妻 2 人，一夫多妻 3+ 人） */
  members: string[]
  /** 内部每个成员相对单元左边界的中心 X */
  offsets: number[]
  width: number
}

function footWidth(n: GraphNode): number {
  const r = nodeRadiusOf(n.importance)
  const nw = textWidth(graphLabel(n), nameFontSize(n.importance))
  return Math.max(r * 2 + 16, nw + 22)
}

/** 保序无重叠推开（一维 PAVA）：给定按序排列的目标中心与宽度，求最小位移的不重叠位置。 */
function spreadUnits(targets: number[], widths: number[], gap: number): number[] {
  const n = targets.length
  if (n === 0) return []
  if (n === 1) return [targets[0]]
  // 把紧邻距离折成前缀偏移 off[i]，问题转为对 targets[i] - off[i] 做单调不降回归
  const off: number[] = [0]
  for (let i = 1; i < n; i++) {
    off.push(off[i - 1] + (widths[i - 1] + widths[i]) / 2 + gap)
  }
  const blocks: { sum: number; count: number }[] = []
  for (let i = 0; i < n; i++) {
    blocks.push({ sum: targets[i] - off[i], count: 1 })
    while (
      blocks.length > 1 &&
      blocks[blocks.length - 2].sum / blocks[blocks.length - 2].count >
        blocks[blocks.length - 1].sum / blocks[blocks.length - 1].count
    ) {
      const last = blocks.pop()!
      blocks[blocks.length - 1].sum += last.sum
      blocks[blocks.length - 1].count += last.count
    }
  }
  const out: number[] = []
  for (const b of blocks) {
    const val = b.sum / b.count
    for (let k = 0; k < b.count; k++) out.push(val + off[out.length])
  }
  return out
}

function firstChapterOf(edge: GraphEdge, tag: GraphTag): number {
  const list = tag.chapter_ids.length ? tag.chapter_ids : edge.tags.flatMap((t) => t.chapter_ids)
  return list.length ? Math.min(...list) : 999999
}

type FamilyLayoutResult = {
  positions: Map<string, Point>
  unions: SceneUnion[]
  edges: SceneEdge[]
  bounds: { x0: number; y0: number; x1: number; y1: number }
  genY: Map<number, number>
  usedKinds: Set<GenealogyEdgeKind>
  /** 每个成员的直系先祖/后代/配偶高亮表 */
  lineageOf: Record<string, { nodes: string[]; edges: string[] }>
}

function buildFamilyStructure(
  family: InternalFamily,
  nodeById: Map<string, GraphNode>,
  allEdges: GraphEdge[],
  metrics: LayoutMetrics,
  opts: { idPrefix: string; showNonKin: boolean; emitVisualEdges: boolean },
): FamilyLayoutResult {
  const memberSet = new Set(family.memberIds)
  const genOf = family.genOf

  // 1. 整理婚姻对与父母映射
  const maritalByPair = new Map<string, MaritalPair>()
  const parentalByChild = new Map<string, KinLink[]>()
  const siblingOrder: { elder: string; younger: string }[] = []
  const siblingPairs: KinLink[] = []
  const indirectLinks: KinLink[] = []
  const inLawLinks: KinLink[] = []

  for (const l of family.links) {
    if (l.rule.category === 'marital') {
      const k = pairKey(l.from, l.to)
      const prev = maritalByPair.get(k)
      if (!prev || l.rule.priority > prev.link.rule.priority) {
        maritalByPair.set(k, {
          a: l.from,
          b: l.to,
          link: l,
          kind: l.rule.kind as 'spouse' | 'ex_spouse' | 'engaged',
          crossGen: (genOf.get(l.from) ?? 0) !== (genOf.get(l.to) ?? 0),
        })
      }
    } else if (l.rule.category === 'parental') {
      const list = parentalByChild.get(l.to) ?? []
      // 同一对父子若同时标了生亲和养亲，保留优先级最高的一条
      const idx = list.findIndex((x) => x.from === l.from)
      if (idx < 0) list.push(l)
      else if (l.rule.priority > list[idx].rule.priority) list[idx] = l
      parentalByChild.set(l.to, list)
    } else if (l.rule.category === 'sibling') {
      if (l.rule.orderedSibling) siblingOrder.push({ elder: l.from, younger: l.to })
      siblingPairs.push(l)
    } else if (l.rule.category === 'grandparent' || l.rule.category === 'uncle_aunt' || l.rule.category === 'cousin') {
      indirectLinks.push(l)
    } else if (l.rule.category === 'in_law') {
      inLawLinks.push(l)
    }
  }

  // 2. 生成虚拟结合节点（按生亲双亲合并；养/继亲若该子无生亲也挂入主树，否则画独立虚线）
  const unionsByKey = new Map<string, FamilyUnion>()
  const secondaryParental: KinLink[] = []
  const unionForChild = new Map<string, string>()

  for (const [childId, list] of parentalByChild) {
    const birth = list.filter((l) => l.rule.kind === 'birth')
    const nonBirth = list.filter((l) => l.rule.kind !== 'birth')
    const primary = birth.length ? birth : nonBirth
    const extra = birth.length ? nonBirth : []
    secondaryParental.push(...extra)

    // 主父母最多取 2 位（生父 + 生母；若异常出现 >2 位取展示分最高两位）
    const ranked = [...primary].sort((a, b) => b.tag.display_score - a.tag.display_score || a.from.localeCompare(b.from))
    const parents = ranked.slice(0, 2)
    secondaryParental.push(...ranked.slice(2))

    const parentIds = parents.map((p) => p.from).sort()
    const key = parentIds.join('|')
    let u = unionsByKey.get(key)
    if (!u) {
      let kind: SceneUnion['kind'] = 'single'
      let crossGenParents = false
      let uGen = genOf.get(parentIds[0]) ?? 0
      if (parentIds.length === 2) {
        const pk = pairKey(parentIds[0], parentIds[1])
        const mp = maritalByPair.get(pk)
        const g0 = genOf.get(parentIds[0]) ?? 0
        const g1 = genOf.get(parentIds[1]) ?? 0
        crossGenParents = g0 !== g1
        uGen = Math.max(g0, g1)
        if (mp) {
          kind = mp.kind
        } else {
          kind = 'unmarried'
          // 同代共育双亲虽无显式夫妻标签，也在排座时尽量相邻
          if (!crossGenParents) {
            maritalByPair.set(pk, {
              a: parentIds[0],
              b: parentIds[1],
              link: parents[0],
              kind: 'unmarried',
              crossGen: false,
            })
          }
        }
      }
      u = {
        id: `${opts.idPrefix}u:${key}`,
        parentIds,
        childLinks: new Map(),
        kind,
        gen: uGen,
        crossGenParents,
      }
      unionsByKey.set(key, u)
    }
    // 选主显示边（重要度/展示分更高或父亲优先，保证点击边时能看到最有代表性的依据）
    const pick = [...parents].sort(
      (a, b) =>
        b.tag.display_score - a.tag.display_score ||
        Number(nodeById.get(b.from)?.gender === 'male') - Number(nodeById.get(a.from)?.gender === 'male') ||
        a.from.localeCompare(b.from),
    )[0]
    u.childLinks.set(childId, pick)
    unionForChild.set(childId, u.id)
  }

  // 3. 把每代内的同代配偶组合成水平 RowUnit（夫妻紧邻、一夫两妻中心人居中）
  const sameGenMarital = [...maritalByPair.values()].filter((m) => !m.crossGen)
  const partnerAdj = new Map<string, { id: string; mp: MaritalPair }[]>()
  for (const mp of sameGenMarital) {
    if (!partnerAdj.has(mp.a)) partnerAdj.set(mp.a, [])
    if (!partnerAdj.has(mp.b)) partnerAdj.set(mp.b, [])
    partnerAdj.get(mp.a)!.push({ id: mp.b, mp })
    partnerAdj.get(mp.b)!.push({ id: mp.a, mp })
  }

  const membersByGen = new Map<number, string[]>()
  for (const id of family.memberIds) {
    const g = genOf.get(id) ?? 0
    if (!membersByGen.has(g)) membersByGen.set(g, [])
    membersByGen.get(g)!.push(id)
  }

  const unitsByGen = new Map<number, RowUnit[]>()
  const unitOfPerson = new Map<string, RowUnit>()

  for (let g = 0; g < family.generationCount; g++) {
    const row = membersByGen.get(g) ?? []
    const seen = new Set<string>()
    const units: RowUnit[] = []
    for (const start of row) {
      if (seen.has(start)) continue
      // 找同代配偶连通块
      const comp: string[] = []
      const q = [start]
      seen.add(start)
      while (q.length) {
        const cur = q.shift()!
        comp.push(cur)
        for (const nb of partnerAdj.get(cur) ?? []) {
          if ((genOf.get(nb.id) ?? -1) === g && !seen.has(nb.id)) {
            seen.add(nb.id)
            q.push(nb.id)
          }
        }
      }
      // 决定单元内成员从左到右顺序
      let ordered: string[]
      if (comp.length === 1) {
        ordered = comp
      } else if (comp.length === 2) {
        // 有父母在谱内的那一位靠内/固定，若都有或都无则男性在左 / 主角优先
        const [p0, p1] = comp
        const hasP0 = unionForChild.has(p0)
        const hasP1 = unionForChild.has(p1)
        const g0 = nodeById.get(p0)?.gender
        const g1 = nodeById.get(p1)?.gender
        if (hasP0 !== hasP1) ordered = hasP0 ? [p0, p1] : [p1, p0]
        else if (g0 !== g1 && (g0 === 'male' || g1 === 'male')) ordered = g0 === 'male' ? [p0, p1] : [p1, p0]
        else ordered = p0 < p1 ? [p0, p1] : [p1, p0]
      } else {
        // 多配偶（如老费奥多尔配两任妻子、贾政配王夫人与赵姨娘）：度最高者居中，配偶按前任/先出场分列左右
        const hub = [...comp].sort(
          (a, b) =>
            (partnerAdj.get(b)?.length ?? 0) - (partnerAdj.get(a)?.length ?? 0) ||
            (nodeById.get(b)?.appearance_count ?? 0) - (nodeById.get(a)?.appearance_count ?? 0) ||
            a.localeCompare(b),
        )[0]
        const spouses = comp
          .filter((id) => id !== hub)
          .sort((a, b) => {
            const ma = maritalByPair.get(pairKey(hub, a))
            const mb = maritalByPair.get(pairKey(hub, b))
            const rank = (k?: string) => (k === 'ex_spouse' ? 0 : k === 'spouse' ? 1 : k === 'engaged' ? 2 : 3)
            const chA = ma ? firstChapterOf(ma.link.edge, ma.link.tag) : 999999
            const chB = mb ? firstChapterOf(mb.link.edge, mb.link.tag) : 999999
            return rank(ma?.kind) - rank(mb?.kind) || chA - chB || a.localeCompare(b)
          })
        const left: string[] = []
        const right: string[] = []
        spouses.forEach((id, i) => {
          if (i % 2 === 0) left.unshift(id)
          else right.push(id)
        })
        ordered = [...left, hub, ...right]
      }

      const offsets: number[] = []
      let cursor = 0
      ordered.forEach((id, i) => {
        const fw = footWidth(nodeById.get(id)!)
        if (i === 0) {
          offsets.push(fw / 2)
          cursor = fw
        } else {
          offsets.push(cursor + metrics.spouseGap + fw / 2)
          cursor += metrics.spouseGap + fw
        }
      })
      const unit: RowUnit = {
        id: `${opts.idPrefix}unit:${g}:${ordered[0]}`,
        gen: g,
        members: ordered,
        offsets,
        width: cursor,
      }
      units.push(unit)
      for (const id of ordered) unitOfPerson.set(id, unit)
    }
    unitsByGen.set(g, units)
  }

  // 4. 多轮 Sugiyama 重心排序 + 长幼约束
  const unitCenter = new Map<string, number>()
  const layoutRowTight = (g: number) => {
    const units = unitsByGen.get(g) ?? []
    let x = 0
    for (const u of units) {
      unitCenter.set(u.id, x + u.width / 2)
      x += u.width + metrics.unitGap
    }
    const shift = x > 0 ? (x - metrics.unitGap) / 2 : 0
    for (const u of units) unitCenter.set(u.id, (unitCenter.get(u.id) ?? 0) - shift)
  }
  for (let g = 0; g < family.generationCount; g++) layoutRowTight(g)

  const personX = (id: string) => {
    const u = unitOfPerson.get(id)
    if (!u) return 0
    const idx = u.members.indexOf(id)
    return (unitCenter.get(u.id) ?? 0) - u.width / 2 + (u.offsets[idx] ?? u.width / 2)
  }

  const unionX = (u: FamilyUnion) => {
    if (!u.parentIds.length) return 0
    return u.parentIds.reduce((s, id) => s + personX(id), 0) / u.parentIds.length
  }

  // 局部长幼顺序约束：保证 elder_sibling_of 对应的单元中兄姐排在弟妹左侧
  const enforceSiblingOrder = (units: RowUnit[]) => {
    if (units.length < 2 || !siblingOrder.length) return
    const unitIdx = new Map<string, number>()
    units.forEach((u, i) => u.members.forEach((m) => unitIdx.set(m, i)))
    for (let pass = 0; pass < units.length; pass++) {
      let swapped = false
      for (const { elder, younger } of siblingOrder) {
        const i = unitIdx.get(elder)
        const j = unitIdx.get(younger)
        if (i == null || j == null || i === j) continue
        // 同父母优先严格强制，不同父母不打乱主树
        const ue = unionForChild.get(elder)
        const uy = unionForChild.get(younger)
        if (ue !== uy) continue
        if (i > j) {
          ;[units[i], units[j]] = [units[j], units[i]]
          units.forEach((u, k) => u.members.forEach((m) => unitIdx.set(m, k)))
          swapped = true
        }
      }
      if (!swapped) break
    }
  }

  const unionsById = new Map([...unionsByKey.values()].map((u) => [u.id, u]))
  const unionsOfParent = new Map<string, FamilyUnion[]>()
  for (const u of unionsByKey.values()) {
    for (const p of u.parentIds) {
      if (!unionsOfParent.has(p)) unionsOfParent.set(p, [])
      unionsOfParent.get(p)!.push(u)
    }
  }

  // 辅助：同代非婚手足/堂表吸引，防止没有父母的手足被拆太远
  const sameGenPeers = new Map<string, string[]>()
  for (const l of [...siblingPairs, ...indirectLinks.filter((x) => x.rule.delta === 0)]) {
    if ((genOf.get(l.from) ?? -1) !== (genOf.get(l.to) ?? -2)) continue
    if (!sameGenPeers.has(l.from)) sameGenPeers.set(l.from, [])
    if (!sameGenPeers.has(l.to)) sameGenPeers.set(l.to, [])
    sameGenPeers.get(l.from)!.push(l.to)
    sameGenPeers.get(l.to)!.push(l.from)
  }

  for (let round = 0; round < 4; round++) {
    // 自顶向下按父母重心排子代
    for (let g = 1; g < family.generationCount; g++) {
      const units = unitsByGen.get(g) ?? []
      const scored = units.map((u, idx) => {
        const xs: number[] = []
        for (const m of u.members) {
          const uid = unionForChild.get(m)
          if (uid) xs.push(unionX(unionsById.get(uid)!))
          // 缺父母时参考跨代间接长辈（祖孙/叔侄）
          if (!uid) {
            for (const il of indirectLinks) {
              if (il.rule.delta > 0 && il.to === m) xs.push(personX(il.from))
            }
          }
        }
        const bc = xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : (unitCenter.get(u.id) ?? idx * 100)
        return { u, bc, idx }
      })
      scored.sort((a, b) => a.bc - b.bc || a.idx - b.idx)
      const sorted = scored.map((s) => s.u)
      enforceSiblingOrder(sorted)
      unitsByGen.set(g, sorted)
      const targets = sorted.map((u) => {
        const xs: number[] = []
        for (const m of u.members) {
          const uid = unionForChild.get(m)
          if (uid) xs.push(unionX(unionsById.get(uid)!))
        }
        return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : (unitCenter.get(u.id) ?? 0)
      })
      const placed = spreadUnits(
        targets,
        sorted.map((u) => u.width),
        metrics.unitGap,
      )
      sorted.forEach((u, i) => unitCenter.set(u.id, placed[i]))
    }

    // 自底向上按子女重心拉齐父母
    for (let g = family.generationCount - 2; g >= 0; g--) {
      const units = unitsByGen.get(g) ?? []
      const scored = units.map((u, idx) => {
        const xs: number[] = []
        for (const m of u.members) {
          for (const un of unionsOfParent.get(m) ?? []) {
            for (const cid of un.childLinks.keys()) xs.push(personX(cid))
          }
          for (const il of indirectLinks) {
            if (il.rule.delta > 0 && il.from === m) xs.push(personX(il.to))
          }
          for (const peer of sameGenPeers.get(m) ?? []) {
            if (!u.members.includes(peer)) xs.push(personX(peer))
          }
        }
        const bc = xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : (unitCenter.get(u.id) ?? idx * 100)
        return { u, bc, idx }
      })
      scored.sort((a, b) => a.bc - b.bc || a.idx - b.idx)
      const sorted = scored.map((s) => s.u)
      enforceSiblingOrder(sorted)
      unitsByGen.set(g, sorted)
      const targets = sorted.map((u) => {
        const xs: number[] = []
        for (const m of u.members) {
          for (const un of unionsOfParent.get(m) ?? []) {
            for (const cid of un.childLinks.keys()) xs.push(personX(cid))
          }
        }
        return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : (unitCenter.get(u.id) ?? 0)
      })
      const placed = spreadUnits(
        targets,
        sorted.map((u) => u.width),
        metrics.unitGap,
      )
      sorted.forEach((u, i) => unitCenter.set(u.id, placed[i]))
    }
  }

  // 5. 生成最终节点坐标并居中
  const positions = new Map<string, Point>()
  const genY = new Map<number, number>()
  const midGen = (family.generationCount - 1) / 2
  for (let g = 0; g < family.generationCount; g++) {
    const y = (g - midGen) * metrics.genGap
    genY.set(g, y)
    for (const u of unitsByGen.get(g) ?? []) {
      const left = (unitCenter.get(u.id) ?? 0) - u.width / 2
      u.members.forEach((id, i) => {
        positions.set(id, { x: left + u.offsets[i], y })
      })
    }
  }

  let x0 = Infinity
  let x1 = -Infinity
  let y0 = Infinity
  let y1 = -Infinity
  for (const [id, p] of positions) {
    const n = nodeById.get(id)!
    const r = nodeRadiusOf(n.importance)
    const halfW = footWidth(n) / 2
    x0 = Math.min(x0, p.x - halfW)
    x1 = Math.max(x1, p.x + halfW)
    y0 = Math.min(y0, p.y - r - 6)
    y1 = Math.max(y1, p.y + r + 10 + nameFontSize(n.importance) + 6)
  }
  const shiftX = Number.isFinite(x0) ? (x0 + x1) / 2 : 0
  for (const p of positions.values()) p.x -= shiftX
  x0 -= shiftX
  x1 -= shiftX

  // 6. 定位虚拟结合节点
  const sceneUnions: SceneUnion[] = []
  const unionPos = new Map<string, Point>()
  const unionOrderByGen = new Map<number, FamilyUnion[]>()
  for (const u of unionsByKey.values()) {
    if (!unionOrderByGen.has(u.gen)) unionOrderByGen.set(u.gen, [])
    unionOrderByGen.get(u.gen)!.push(u)
  }

  for (const u of unionsByKey.values()) {
    let ux: number
    let uy: number
    if (u.parentIds.length === 2) {
      const p0 = positions.get(u.parentIds[0])!
      const p1 = positions.get(u.parentIds[1])!
      if (!u.crossGenParents) {
        // 判断两人是否紧邻
        const unit = unitOfPerson.get(u.parentIds[0])
        const i0 = unit?.members.indexOf(u.parentIds[0]) ?? -1
        const i1 = unit?.members.indexOf(u.parentIds[1]) ?? -1
        const adjacent = unit && i0 >= 0 && i1 >= 0 && Math.abs(i0 - i1) === 1
        if (adjacent) {
          ux = (p0.x + p1.x) / 2
          uy = p0.y
        } else {
          // 非紧邻多配偶：把结合点放在外侧配偶正下方，避免穿过中间配偶
          const outer = Math.abs(p0.x) >= Math.abs(p1.x) ? p0 : p1
          const r = nodeRadiusOf(nodeById.get(outer === p0 ? u.parentIds[0] : u.parentIds[1])!.importance)
          ux = outer.x
          uy = outer.y + r + metrics.unionOffset
        }
      } else {
        // 跨代双亲：放在较低代父/母下方微偏中点
        const lower = p0.y >= p1.y ? p0 : p1
        const higher = lower === p0 ? p1 : p0
        const r = nodeRadiusOf(nodeById.get(lower === p0 ? u.parentIds[0] : u.parentIds[1])!.importance)
        ux = lower.x * 0.72 + higher.x * 0.28
        uy = lower.y + r + metrics.unionOffset
      }
    } else {
      const p0 = positions.get(u.parentIds[0])!
      const r = nodeRadiusOf(nodeById.get(u.parentIds[0])!.importance)
      ux = p0.x
      uy = p0.y + r + metrics.unionOffset
    }
    unionPos.set(u.id, { x: ux, y: uy })
    sceneUnions.push({
      id: u.id,
      x: ux,
      y: uy,
      parentIds: u.parentIds,
      childIds: [...u.childLinks.keys()],
      kind: u.kind,
    })
  }

  // 若仅需局部坐标（势力块内族谱整形），可提前结束，无需构造专视连线与直系高亮
  if (!opts.emitVisualEdges) {
    return {
      positions,
      unions: sceneUnions,
      edges: [],
      bounds: { x0, y0, x1, y1 },
      genY,
      usedKinds: new Set(),
      lineageOf: {},
    }
  }

  // 7. 为每代的 Union 分配无重叠的水平总线高度（区间图着色）
  const busYOfUnion = new Map<string, number>()
  for (const [g, list] of unionOrderByGen) {
    const baseY = (genY.get(g) ?? 0) + metrics.busGap
    const spans = list
      .map((u) => {
        const up = unionPos.get(u.id)!
        const xs = [up.x, ...[...u.childLinks.keys()].map((cid) => positions.get(cid)!.x)]
        return { u, minX: Math.min(...xs) - 10, maxX: Math.max(...xs) + 10 }
      })
      .sort((a, b) => a.minX - b.minX)
    const slotEnd: number[] = []
    for (const item of spans) {
      let slot = slotEnd.findIndex((end) => end < item.minX)
      if (slot < 0) {
        slot = slotEnd.length
        slotEnd.push(item.maxX)
      } else {
        slotEnd[slot] = item.maxX
      }
      busYOfUnion.set(item.u.id, baseY + slot * metrics.busSlotStep)
    }
  }

  // 8. 构建视觉边（婚姻、Union→子女正交树干、次要养/继亲、跨代婚姻、间接亲属、可选非血缘）
  const sceneEdges: SceneEdge[] = []
  const usedKinds = new Set<GenealogyEdgeKind>()
  const coveredPairs = new Set<string>()

  const clipPoint = (from: Point, r: number, toward: Point): Point => {
    const d = distance(from, toward) || 1
    return { x: from.x + ((toward.x - from.x) * r) / d, y: from.y + ((toward.y - from.y) * r) / d }
  }

  const makeOrthoEdge = (
    id: string,
    source: string,
    target: string,
    startPt: Point,
    startR: number,
    endPt: Point,
    endR: number,
    controls: Point[],
    edge: GraphEdge,
    kind: GenealogyEdgeKind,
    labelText: string,
    extra: Partial<SceneEdge> = {},
  ): SceneEdge => {
    const all = [startPt, ...controls, endPt]
    const clipped = [...all]
    clipped[0] = startR > 0 ? clipPoint(startPt, startR, all[1]) : startPt
    clipped[clipped.length - 1] = endR > 0 ? clipPoint(endPt, endR, all[all.length - 2]) : endPt
    const path = sampleOrtho(clipped)
    const inFocus = edge.tags.some((t) => t.in_focus_chapter)
    return {
      id,
      edge,
      source,
      target,
      controlPoints: controls,
      path,
      hardness: kind === 'birth' || kind === 'spouse' ? 'hard' : 'medium',
      latestChange: edge.latest_change ?? null,
      inFocus,
      labelText,
      genealogyKind: kind,
      ortho: true,
      ...extra,
    }
  }

  const makeCurveEdge = (
    id: string,
    source: string,
    target: string,
    startPt: Point,
    startR: number,
    endPt: Point,
    endR: number,
    controls: Point[],
    edge: GraphEdge,
    kind: GenealogyEdgeKind,
    labelText: string,
    extra: Partial<SceneEdge> = {},
  ): SceneEdge => {
    const all = [startPt, ...controls, endPt]
    const clipped = [...all]
    clipped[0] = startR > 0 ? clipPoint(startPt, startR, all[1]) : startPt
    clipped[clipped.length - 1] = endR > 0 ? clipPoint(endPt, endR, all[all.length - 2]) : endPt
    const path = sampleCurve(clipped)
    const inFocus = edge.tags.some((t) => t.in_focus_chapter)
    return {
      id,
      edge,
      source,
      target,
      controlPoints: controls,
      path,
      hardness: kind === 'cross_spouse' || kind === 'spouse' ? 'hard' : 'medium',
      latestChange: edge.latest_change ?? null,
      inFocus,
      labelText,
      genealogyKind: kind,
      ortho: false,
      ...extra,
    }
  }

  // 8a. 婚姻边（同代紧邻直线 / 同代多妻微拱 / 跨代弧线）
  for (const mp of maritalByPair.values()) {
    const pk = pairKey(mp.a, mp.b)
    if (mp.kind === 'unmarried') continue

    coveredPairs.add(pk)
    const pa = positions.get(mp.a)!
    const pb = positions.get(mp.b)!
    const ra = nodeRadiusOf(nodeById.get(mp.a)!.importance)
    const rb = nodeRadiusOf(nodeById.get(mp.b)!.importance)

    if (mp.crossGen) {
      usedKinds.add('cross_spouse')
      const midX = (pa.x + pb.x) / 2
      const midY = (pa.y + pb.y) / 2
      const bend = Math.max(48, Math.abs(pa.y - pb.y) * 0.28)
      const dir = midX >= 0 ? 1 : -1
      const label = mp.kind === 'ex_spouse' ? '跨代前任' : mp.kind === 'engaged' ? '婚约' : '夫妻'
      sceneEdges.push(
        makeCurveEdge(
          `${opts.idPrefix}m:${pk}`,
          mp.a,
          mp.b,
          pa,
          ra,
          pb,
          rb,
          [{ x: midX + dir * bend, y: midY }],
          mp.link.edge,
          'cross_spouse',
          label,
        ),
      )
    } else {
      usedKinds.add(mp.kind)
      const unit = unitOfPerson.get(mp.a)
      const ia = unit?.members.indexOf(mp.a) ?? -1
      const ib = unit?.members.indexOf(mp.b) ?? -1
      const adjacent = unit && ia >= 0 && ib >= 0 && Math.abs(ia - ib) === 1
      const label = mp.kind === 'ex_spouse' ? '前任' : mp.kind === 'engaged' ? '婚约' : ''
      if (adjacent) {
        sceneEdges.push(
          makeOrthoEdge(
            `${opts.idPrefix}m:${pk}`,
            mp.a,
            mp.b,
            pa,
            ra,
            pb,
            rb,
            [],
            mp.link.edge,
            mp.kind,
            label,
          ),
        )
      } else {
        // 同代非紧邻（一夫三妻以上），从上方拱起绕过中间人
        const archY = Math.min(pa.y, pb.y) - Math.max(ra, rb) - 24
        sceneEdges.push(
          makeCurveEdge(
            `${opts.idPrefix}m:${pk}`,
            mp.a,
            mp.b,
            pa,
            ra,
            pb,
            rb,
            [{ x: (pa.x + pb.x) / 2, y: archY }],
            mp.link.edge,
            mp.kind,
            label || '夫妻',
          ),
        )
      }
    }
  }

  // 8b. 单亲 / 跨代双亲 / 非紧邻多妻的父→Union 细连线 + Union→子女正交主干
  for (const u of unionsByKey.values()) {
    const up = unionPos.get(u.id)!
    const busY = busYOfUnion.get(u.id) ?? up.y + 30

    // 非紧邻共育双亲或单亲：加一条极简垂线把父/母接到 Union 点
    const needsStem =
      u.parentIds.length === 1 ||
      u.crossGenParents ||
      (() => {
        const unit = unitOfPerson.get(u.parentIds[0])
        if (!unit) return true
        const i0 = unit.members.indexOf(u.parentIds[0])
        const i1 = unit.members.indexOf(u.parentIds[1])
        return i0 < 0 || i1 < 0 || Math.abs(i0 - i1) !== 1
      })()

    if (needsStem || u.kind === 'unmarried') {
      const sampleEdge = [...u.childLinks.values()][0]?.edge
      if (sampleEdge) {
        for (const pid of u.parentIds) {
          const pp = positions.get(pid)!
          const pr = nodeRadiusOf(nodeById.get(pid)!.importance)
          sceneEdges.push(
            makeOrthoEdge(
              `${opts.idPrefix}stem:${u.id}:${pid}`,
              pid,
              u.id,
              pp,
              pr,
              up,
              4,
              Math.abs(pp.x - up.x) < 1 ? [] : [{ x: pp.x, y: up.y }],
              sampleEdge,
              'union_stem',
              '',
              { nonInteractive: true, kinParents: u.parentIds },
            ),
          )
        }
      }
    }

    for (const [childId, link] of u.childLinks) {
      for (const pid of u.parentIds) coveredPairs.add(pairKey(pid, childId))
      const cp = positions.get(childId)!
      const cr = nodeRadiusOf(nodeById.get(childId)!.importance)
      const kind = link.rule.kind
      usedKinds.add(kind)
      const label = kind === 'adoptive' ? '养亲' : kind === 'step' ? '继亲' : ''
      const controls: Point[] =
        Math.abs(up.x - cp.x) < 1
          ? []
          : [
              { x: up.x, y: busY },
              { x: cp.x, y: busY },
            ]
      sceneEdges.push(
        makeOrthoEdge(
          `${opts.idPrefix}c:${u.id}:${childId}`,
          u.id,
          childId,
          up,
          4,
          cp,
          cr,
          controls,
          link.edge,
          kind,
          label,
          { kinParents: u.parentIds },
        ),
      )
    }
  }

  // 8c. 次要养亲 / 继亲（当子女已有生亲时，以独立虚弧线标明养父/继母）
  for (const l of secondaryParental) {
    const pk = pairKey(l.from, l.to)
    if (coveredPairs.has(pk)) continue
    coveredPairs.add(pk)
    const pa = positions.get(l.from)!
    const pb = positions.get(l.to)!
    const ra = nodeRadiusOf(nodeById.get(l.from)!.importance)
    const rb = nodeRadiusOf(nodeById.get(l.to)!.importance)
    usedKinds.add(l.rule.kind)
    const bend = (pa.x <= pb.x ? -1 : 1) * 32
    sceneEdges.push(
      makeCurveEdge(
        `${opts.idPrefix}sec:${l.from}|${l.to}`,
        l.from,
        l.to,
        pa,
        ra,
        pb,
        rb,
        [{ x: (pa.x + pb.x) / 2 + bend, y: (pa.y + pb.y) / 2 }],
        l.edge,
        l.rule.kind,
        l.rule.kind === 'adoptive' ? '养亲' : l.rule.kind === 'step' ? '继亲' : l.tag.label,
      ),
    )
  }

  // 8d. 缺父母连结的同代手足（例如两兄弟均未提及父母）
  for (const l of siblingPairs) {
    const pk = pairKey(l.from, l.to)
    if (coveredPairs.has(pk)) continue
    // 如果两人已有共同父母 Union，则树干已经清晰表达手足关系，不必再多画横线
    const uf = unionForChild.get(l.from)
    const ut = unionForChild.get(l.to)
    if (uf && ut && uf === ut) {
      coveredPairs.add(pk)
      continue
    }
    coveredPairs.add(pk)
    usedKinds.add('sibling')
    const pa = positions.get(l.from)!
    const pb = positions.get(l.to)!
    const ra = nodeRadiusOf(nodeById.get(l.from)!.importance)
    const rb = nodeRadiusOf(nodeById.get(l.to)!.importance)
    const archY = Math.min(pa.y, pb.y) - Math.max(ra, rb) - 20
    sceneEdges.push(
      makeCurveEdge(
        `${opts.idPrefix}sib:${pk}`,
        l.from,
        l.to,
        pa,
        ra,
        pb,
        rb,
        [{ x: (pa.x + pb.x) / 2, y: archY }],
        l.edge,
        'sibling',
        l.tag.label,
      ),
    )
  }

  // 8e. 缺中间人的间接亲属（祖孙 / 叔侄 / 堂表）与家族内姻亲
  // 若两人之间已有更直接的血缘骨架路径（如祖父→父→孙），则不必再画多余的祖孙跳线遮挡主干
  const hasTreePath = (start: string, target: string, maxDepth: number): boolean => {
    const q: { id: string; d: number }[] = [{ id: start, d: 0 }]
    const seen = new Set<string>([start])
    while (q.length) {
      const cur = q.shift()!
      if (cur.d >= maxDepth) continue
      // 沿 Union 父子与同代婚姻走
      for (const u of unionsOfParent.get(cur.id) ?? []) {
        for (const cid of u.childLinks.keys()) {
          if (cid === target) return true
          if (!seen.has(cid)) {
            seen.add(cid)
            q.push({ id: cid, d: cur.d + 1 })
          }
        }
      }
      const myU = unionForChild.get(cur.id)
      if (myU) {
        const u = unionsById.get(myU)!
        for (const pid of u.parentIds) {
          if (pid === target) return true
          if (!seen.has(pid)) {
            seen.add(pid)
            q.push({ id: pid, d: cur.d + 1 })
          }
        }
        for (const sib of u.childLinks.keys()) {
          if (sib === target) return true
          if (!seen.has(sib)) {
            seen.add(sib)
            q.push({ id: sib, d: cur.d + 1 })
          }
        }
      }
    }
    return false
  }

  for (const l of [...indirectLinks, ...inLawLinks]) {
    const pk = pairKey(l.from, l.to)
    if (coveredPairs.has(pk)) continue
    if (hasTreePath(l.from, l.to, l.rule.category === 'cousin' || l.rule.category === 'in_law' ? 4 : 3)) {
      coveredPairs.add(pk)
      continue
    }
    coveredPairs.add(pk)
    const kind = l.rule.kind
    usedKinds.add(kind)
    const pa = positions.get(l.from)!
    const pb = positions.get(l.to)!
    const ra = nodeRadiusOf(nodeById.get(l.from)!.importance)
    const rb = nodeRadiusOf(nodeById.get(l.to)!.importance)
    const sameRow = Math.abs(pa.y - pb.y) < 10
    const ctrl = sameRow
      ? { x: (pa.x + pb.x) / 2, y: pa.y - Math.max(ra, rb) - 28 }
      : { x: (pa.x + pb.x) / 2 + (pa.x <= pb.x ? -36 : 36), y: (pa.y + pb.y) / 2 }
    sceneEdges.push(
      makeCurveEdge(
        `${opts.idPrefix}ind:${pk}`,
        l.from,
        l.to,
        pa,
        ra,
        pb,
        rb,
        [ctrl],
        l.edge,
        kind,
        l.tag.label,
      ),
    )
  }

  // 8f. 可选叠加家族内硬 / 中级非血缘关系（PRD §5.7.7）
  if (opts.showNonKin) {
    for (const edge of allEdges) {
      if (!memberSet.has(edge.person_a) || !memberSet.has(edge.person_b)) continue
      const nonKinTags = edge.tags.filter((t) => !kinRuleOf(t) && tagHardnessOf(t) !== 'soft')
      if (!nonKinTags.length) continue
      const pk = pairKey(edge.person_a, edge.person_b)
      const pa = positions.get(edge.person_a)!
      const pb = positions.get(edge.person_b)!
      const ra = nodeRadiusOf(nodeById.get(edge.person_a)!.importance)
      const rb = nodeRadiusOf(nodeById.get(edge.person_b)!.importance)
      usedKinds.add('non_kin')
      const top = [...nonKinTags].sort((a, b) => b.display_score - a.display_score)[0]
      const label = nonKinTags.length > 1 ? `${top.label} +${nonKinTags.length - 1}` : top.label
      // 若两人之间已有亲属边，加大弧度避免叠在一起
      const offset = coveredPairs.has(pk) ? 54 : 36
      const dx = pb.x - pa.x
      const dy = pb.y - pa.y
      const len = Math.hypot(dx, dy) || 1
      const nx = -dy / len
      const ny = dx / len
      const ctrl = { x: (pa.x + pb.x) / 2 + nx * offset, y: (pa.y + pb.y) / 2 + ny * offset }
      // 构造只含非血缘标签的视图边用于箭头方向，保留原始 edge 供点选看全量详情
      const nonKinEdge: GraphEdge = { ...edge, tags: nonKinTags }
      const se = makeCurveEdge(
        `${opts.idPrefix}nk:${pk}`,
        edge.person_a,
        edge.person_b,
        pa,
        ra,
        pb,
        rb,
        [ctrl],
        nonKinEdge,
        'non_kin',
        label,
      )
      // 点击仍展示完整原始 edge（含全部多标签）
      se.visibleTags = nonKinTags
      se.edge = edge
      sceneEdges.push(se)
    }
  }

  // 9. 计算直系先祖链 + 直系后代链 + 配偶高亮索引（PRD §5.7.7）
  const parentMap = new Map<string, Set<string>>()
  const childMap = new Map<string, Set<string>>()
  for (const l of family.links) {
    if (l.rule.category !== 'parental' && l.rule.category !== 'grandparent') continue
    if (!parentMap.has(l.to)) parentMap.set(l.to, new Set())
    if (!childMap.has(l.from)) childMap.set(l.from, new Set())
    parentMap.get(l.to)!.add(l.from)
    childMap.get(l.from)!.add(l.to)
  }
  const spouseMap = new Map<string, Set<string>>()
  for (const mp of maritalByPair.values()) {
    if (mp.kind === 'unmarried' || mp.kind === 'engaged') continue
    if (!spouseMap.has(mp.a)) spouseMap.set(mp.a, new Set())
    if (!spouseMap.has(mp.b)) spouseMap.set(mp.b, new Set())
    spouseMap.get(mp.a)!.add(mp.b)
    spouseMap.get(mp.b)!.add(mp.a)
  }

  const lineageOf: Record<string, { nodes: string[]; edges: string[] }> = {}
  for (const id of family.memberIds) {
    const litNodes = new Set<string>([id])
    // 向上追所有直系先祖
    const up = [id]
    while (up.length) {
      const cur = up.pop()!
      for (const p of parentMap.get(cur) ?? []) {
        if (!litNodes.has(p)) {
          litNodes.add(p)
          up.push(p)
        }
      }
    }
    // 向下追所有直系后代
    const down = [id]
    while (down.length) {
      const cur = down.pop()!
      for (const c of childMap.get(cur) ?? []) {
        if (!litNodes.has(c)) {
          litNodes.add(c)
          down.push(c)
        }
      }
    }
    // 加上本人配偶（及直系节点的配偶不强加，保持“本人直系先祖/后代+本人配偶”清晰聚焦）
    for (const sp of spouseMap.get(id) ?? []) litNodes.add(sp)

    const litEdges = new Set<string>()
    for (const se of sceneEdges) {
      if (se.genealogyKind === 'non_kin') continue
      if (se.kinParents) {
        // Union → Child 或 Parent → Union
        const isStem = se.genealogyKind === 'union_stem'
        if (isStem) {
          if (litNodes.has(se.source)) litEdges.add(se.id)
        } else {
          const childLit = litNodes.has(se.target)
          const parentLit = se.kinParents.some((p) => litNodes.has(p))
          if (childLit && parentLit) litEdges.add(se.id)
        }
      } else if (litNodes.has(se.source) && litNodes.has(se.target)) {
        litEdges.add(se.id)
      }
    }
    lineageOf[id] = { nodes: [...litNodes], edges: [...litEdges] }
  }

  return {
    positions,
    unions: sceneUnions,
    edges: sceneEdges,
    bounds: { x0, y0, x1, y1 },
    genY,
    usedKinds,
    lineageOf,
  }
}

// ── 5. 族谱专视场景构建 ──────────────────────────────────

const LANE_LEFT_PAD = 112
const LANE_RIGHT_PAD = 48
const FAMILY_GAP = 140

export function buildGenealogyScene(opts: {
  data: GraphData
  selection: string
  showNonKin: boolean
  focusSingle: boolean
}): Scene | null {
  const internal = extractInternalFamilies(opts.data.nodes, opts.data.edges, opts.data.factions)
  if (!internal.length) return null

  const picked =
    opts.selection === 'all'
      ? internal
      : internal.filter((f) => f.id === opts.selection)
  const targets = picked.length ? picked : [internal[0]]

  const nodeById = new Map(opts.data.nodes.map((n) => [n.person_id, n]))
  const slotByFaction = new Map(opts.data.factions.map((f) => [f.faction_id, factionSlot(f)]))
  const slotOf = (n: GraphNode) => (n.primary_faction_id ? (slotByFaction.get(n.primary_faction_id) ?? 0) : 0)

  const layouts = targets.map((fam, idx) => ({
    fam,
    res: buildFamilyStructure(fam, nodeById, opts.data.edges, FULL_METRICS, {
      idPrefix: targets.length > 1 ? `f${idx}:` : '',
      showNonKin: opts.showNonKin,
      emitVisualEdges: true,
    }),
  }))

  // 并排摆放多个家族，且第 0 代顶部对齐（让跨家族共享同一套相对世代泳道）
  const maxGens = Math.max(...targets.map((f) => f.generationCount))
  const midGen = (maxGens - 1) / 2
  const globalGenY = (g: number) => (g - midGen) * FULL_METRICS.genGap

  const nodes: SceneNode[] = []
  const edges: SceneEdge[] = []
  const unions: SceneUnion[] = []
  const generationOf: Record<string, number> = {}
  const lineageOf: Record<string, { nodes: string[]; edges: string[] }> = {}
  const usedKinds = new Set<GenealogyEdgeKind>()

  const totalW =
    layouts.reduce((sum, { res }) => sum + (res.bounds.x1 - res.bounds.x0), 0) +
    Math.max(0, layouts.length - 1) * FAMILY_GAP
  let cursorX = -totalW / 2

  let minX = Infinity
  let maxX = -Infinity

  for (const { fam, res } of layouts) {
    const w = res.bounds.x1 - res.bounds.x0
    const dx = cursorX - res.bounds.x0
    // 顶部第 0 代对齐全局第 0 代泳道
    const dy = globalGenY(0) - (res.genY.get(0) ?? 0)
    cursorX += w + FAMILY_GAP

    for (const id of fam.memberIds) {
      const n = nodeById.get(id)!
      const p = res.positions.get(id)!
      const x = p.x + dx
      const y = p.y + dy
      const half = footWidth(n) / 2
      minX = Math.min(minX, x - half)
      maxX = Math.max(maxX, x + half)
      nodes.push({
        id,
        personId: id,
        ghost: false,
        node: n,
        x,
        y,
        slot: slotOf(n),
        r: nodeRadiusOf(n.importance),
        center: false,
      })
      generationOf[id] = fam.genOf.get(id) ?? 0
    }

    for (const u of res.unions) {
      unions.push({ ...u, x: u.x + dx, y: u.y + dy })
    }
    for (const e of res.edges) {
      edges.push({
        ...e,
        controlPoints: e.controlPoints.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })),
        path: e.path.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })),
      })
    }
    for (const k of res.usedKinds) usedKinds.add(k)
    Object.assign(lineageOf, res.lineageOf)
  }

  const laneX0 = (Number.isFinite(minX) ? minX : -200) - LANE_LEFT_PAD
  const laneX1 = (Number.isFinite(maxX) ? maxX : 200) + LANE_RIGHT_PAD
  const lanes: SceneLane[] = Array.from({ length: maxGens }, (_, gen) => ({
    id: `lane:${gen}`,
    gen,
    label: `第 ${gen + 1} 代`,
    y: globalGenY(gen),
    height: FULL_METRICS.genGap,
    x0: laneX0,
    x1: laneX1,
  }))

  const title =
    targets.length === 1
      ? targets[0].name
      : `全部家族（${targets.length} 组）`

  return {
    nodes,
    edges,
    twins: [],
    combos: [],
    rings: [],
    unions,
    lanes,
    genealogy: {
      title,
      generationCount: maxGens,
      memberCount: nodes.length,
      generationOf,
      lineageOf,
      usedKinds: [...usedKinds],
    },
    focusSingle: opts.focusSingle,
    dense: false,
  }
}

/** 族谱节点拖动后，同步更新关联结合节点与所有族谱边的路径几何。 */
export function rerouteGenealogyScene(scene: Scene): void {
  if (!scene.genealogy) return
  const nodeMap = new Map(scene.nodes.map((n) => [n.id, n]))
  const unionMap = new Map((scene.unions ?? []).map((u) => [u.id, u]))

  for (const u of scene.unions ?? []) {
    const parents = u.parentIds.map((id) => nodeMap.get(id)).filter(Boolean) as SceneNode[]
    if (parents.length === 2) {
      if (Math.abs(parents[0].y - parents[1].y) < 30) {
        u.x = (parents[0].x + parents[1].x) / 2
        u.y = (parents[0].y + parents[1].y) / 2
      } else {
        const lower = parents[0].y >= parents[1].y ? parents[0] : parents[1]
        const higher = lower === parents[0] ? parents[1] : parents[0]
        u.x = lower.x * 0.72 + higher.x * 0.28
        u.y = lower.y + lower.r + FULL_METRICS.unionOffset
      }
    } else if (parents.length === 1) {
      u.x = parents[0].x
      u.y = parents[0].y + parents[0].r + FULL_METRICS.unionOffset
    }
  }

  const endpoint = (id: string): { x: number; y: number; r: number } | null => {
    const n = nodeMap.get(id)
    if (n) return { x: n.x, y: n.y, r: n.r }
    const u = unionMap.get(id)
    if (u) return { x: u.x, y: u.y, r: 4 }
    return null
  }
  const clip = (from: Point, r: number, toward: Point): Point => {
    const d = distance(from, toward) || 1
    return { x: from.x + ((toward.x - from.x) * r) / d, y: from.y + ((toward.y - from.y) * r) / d }
  }

  for (const e of scene.edges) {
    const s = endpoint(e.source)
    const t = endpoint(e.target)
    if (!s || !t) continue
    let controls: Point[] = []
    if (e.ortho) {
      if (e.genealogyKind === 'union_stem') {
        controls = Math.abs(s.x - t.x) < 1 || Math.abs(s.y - t.y) < 1 ? [] : [{ x: s.x, y: t.y }]
      } else if (e.genealogyKind === 'spouse' || e.genealogyKind === 'ex_spouse' || e.genealogyKind === 'engaged') {
        controls = []
      } else if (Math.abs(s.x - t.x) >= 1) {
        const busY = s.y + (t.y - s.y) * 0.42
        controls = [
          { x: s.x, y: busY },
          { x: t.x, y: busY },
        ]
      }
      e.controlPoints = controls
      const pts = [{ x: s.x, y: s.y }, ...controls, { x: t.x, y: t.y }]
      pts[0] = clip(s, s.r, pts[1])
      pts[pts.length - 1] = clip(t, t.r, pts[pts.length - 2])
      e.path = sampleOrtho(pts)
    } else {
      const dx = t.x - s.x
      const dy = t.y - s.y
      const len = Math.hypot(dx, dy) || 1
      const offset = e.genealogyKind === 'cross_spouse' ? 48 : 34
      controls = [{ x: (s.x + t.x) / 2 - (dy / len) * offset, y: (s.y + t.y) / 2 + (dx / len) * offset }]
      e.controlPoints = controls
      const pts = [{ x: s.x, y: s.y }, ...controls, { x: t.x, y: t.y }]
      pts[0] = clip(s, s.r, pts[1])
      pts[pts.length - 1] = clip(t, t.r, pts[pts.length - 2])
      e.path = sampleCurve(pts)
    }
  }
}

// ── 6. 势力分区块内局部族谱整形（Phase 2） ─────────────────

/**
 * 在势力分区布局下检测某势力块是否应自动启用局部族谱排布（PRD §5.7.7 A）：
 * - 块内最大血缘分量 ≥ 4 人、世代 2～4 代、且占块主成员 ≥ 50%；
 * - 块内非血缘依附人物（如仆人、门客）单独排在块底部紧凑小带，不混入血缘辈分。
 * 不满足条件时返回 null，回退到原有同心环排座。
 */
export function tryLayoutBlockAsGenealogy(
  blockMemberIds: string[],
  allEdges: GraphEdge[],
  nodeById: Map<string, GraphNode>,
  twins?: ReadonlyMap<string, string>,
): Map<string, Point> | null {
  const primaryIds = blockMemberIds.filter((id) => !twins?.has(id))
  if (primaryIds.length < 4) return null
  const blockSet = new Set(blockMemberIds)
  const blockNodes = primaryIds.map((id) => nodeById.get(id)!).filter(Boolean)
  const blockEdges = allEdges.filter((e) => blockSet.has(e.person_a) && blockSet.has(e.person_b))
  const families = extractInternalFamilies(blockNodes, blockEdges, [])
  const primary = families[0]
  if (!primary) return null
  if (primary.generationCount < 2 || primary.generationCount > 4) return null
  if (primary.memberIds.length / primaryIds.length < 0.5) return null

  const res = buildFamilyStructure(primary, nodeById, blockEdges, BLOCK_METRICS, {
    idPrefix: 'blk:',
    showNonKin: false,
    emitVisualEdges: false,
  })

  const positions = new Map(res.positions)
  const famSet = new Set(primary.memberIds)
  const extras = blockMemberIds.filter((id) => !famSet.has(id))

  if (extras.length) {
    // 非血缘依附者按与其关联的家族成员 X 坐标排序，整齐排在家族树底部小带里
    const attachX = (id: string) => {
      const xs: number[] = []
      for (const e of blockEdges) {
        const other = e.person_a === id ? e.person_b : e.person_b === id ? e.person_a : null
        if (other && positions.has(other)) xs.push(positions.get(other)!.x)
      }
      return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
    }
    const sortedExtras = [...extras].sort((a, b) => attachX(a) - attachX(b) || a.localeCompare(b))
    const maxRowWidth = Math.max(res.bounds.x1 - res.bounds.x0, 320)
    const rows: string[][] = []
    let curRow: string[] = []
    let curW = 0
    for (const id of sortedExtras) {
      const w = footWidth(nodeById.get(id)!)
      if (curRow.length && curW + BLOCK_METRICS.unitGap + w > maxRowWidth) {
        rows.push(curRow)
        curRow = [id]
        curW = w
      } else {
        curRow.push(id)
        curW += (curRow.length > 1 ? BLOCK_METRICS.unitGap : 0) + w
      }
    }
    if (curRow.length) rows.push(curRow)

    let y = res.bounds.y1 + 66
    for (const row of rows) {
      const widths = row.map((id) => footWidth(nodeById.get(id)!))
      const total = widths.reduce((s, w) => s + w, 0) + Math.max(0, row.length - 1) * BLOCK_METRICS.unitGap
      let x = -total / 2
      row.forEach((id, i) => {
        positions.set(id, { x: x + widths[i] / 2, y })
        x += widths[i] + BLOCK_METRICS.unitGap
      })
      y += 92
    }
  }

  return positions
}
