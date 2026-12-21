/** 回归验证图谱路径、文字避让与拓扑布局；直接转译项目 TypeScript，无需新增测试依赖。 */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { node, edge, palette, context, hundredPersonGraph } = require('./graph-fixture.cjs')
const { routeEdges, nodeObstacles } = require('../src/components/GraphView/routing.ts')
const { curvePath } = require('../src/components/GraphView/curveGeometry.ts')
const { placeLabels } = require('../src/components/GraphView/labels.ts')
const { computeFocus, edgeStyle, nodeStyle } = require('../src/components/GraphView/style.ts')
const { boxAt, overlaps, pathHitsBox, pathPoint, sharedLength } = require('../src/components/GraphView/geometry.ts')
const { buildScene } = require('../src/components/GraphView/layout.ts')
const {
  buildGenealogyScene,
  extractFamilies,
  rerouteGenealogyScene,
  tryLayoutBlockAsGenealogy,
} = require('../src/components/GraphView/genealogy.ts')
const { toChapterLedger } = require('../src/ledgerAdapter.ts')
const { bookLink, readBookLink } = require('../src/bookLinks.ts')
const { Path } = require('@antv/g')

const scene = (nodes, edges) => {
  routeEdges(nodes, edges)
  return { nodes, edges, twins: [], combos: [], rings: [], focusSingle: false, dense: nodes.length > 40 || edges.length > 70 }
}

function assertClearLabels(sc, ctx) {
  const focus = computeFocus(sc, ctx), labels = placeLabels(sc, ctx, focus)
  const occupied = sc.nodes.map((n) => boxAt(n, n.r * 2 + 6, n.r * 2 + 6))
  for (const [id, name] of labels.names) if (name.visible) {
    assert.ok(!occupied.some((b) => overlaps(b, name.box)), `人物姓名碰撞: ${id}`)
    // 四周都有线的人物（星形中心）允许姓名压在线最少的一侧，其余姓名必须完全避开连线。
    if (!name.overEdges) assert.ok(!sc.edges.some((e) => pathHitsBox(e.path, name.box)), `连线穿过姓名: ${id}`)
    occupied.push(name.box)
  }
  for (const [id, label] of labels.edges) if (label.visible) {
    assert.ok(!occupied.some((b) => overlaps(b, label.box)), `关系文字碰撞: ${id}`)
    assert.ok(!sc.edges.some((e) => e.id !== id && pathHitsBox(e.path, label.box)), `其他连线穿过关系文字: ${id}`)
    occupied.push(label.box)
  }
  return { labels, focus }
}

test('共线长关系绕开沿途人物，并拆开反向关系通道', () => {
  const sc = scene([node('a', 0, 0), node('b', 160, 0), node('c', 320, 0), node('d', 480, 0)], [edge('a', 'b'), edge('b', 'c'), edge('c', 'd'), edge('a', 'd'), edge('d', 'a')])
  const obstacles = nodeObstacles(sc.nodes)
  for (const e of sc.edges) {
    assert.ok(e.path.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)))
    for (const o of obstacles) if (!o.name && o.owner !== e.source && o.owner !== e.target) assert.ok(!pathHitsBox(e.path, o.box), `${e.id} 穿过 ${o.owner}`)
  }
  const long = sc.edges.find((e) => e.id === 'e:a|d'), reverse = sc.edges.find((e) => e.id === 'e:d|a')
  assert.ok(long.controlPoints.length > 0)
  let shared = 0
  for (let i = 1; i < long.path.length; i++) for (let j = 1; j < reverse.path.length; j++) shared += sharedLength(long.path[i - 1], long.path[i], reverse.path[j - 1], reverse.path[j])
  assert.ok(shared < 20, `反向边仍共线 ${shared}`)
  const old = JSON.stringify(sc.edges.map((e) => e.path))
  routeEdges(sc.nodes, sc.edges)
  assert.equal(JSON.stringify(sc.edges.map((e) => e.path)), old)
})

test('复杂障碍通过可见角点绕行，曲线采样与 G6 一致', () => {
  const nodes = [node('a', 0, 0), node('b', 600, 0)]
  for (let i = 0; i < 7; i++) nodes.push(node(`obstacle${i}`, 300, (i - 3) * 60))
  const sc = scene(nodes, [edge('a', 'b')]), e = sc.edges[0]
  for (const o of nodeObstacles(nodes)) if (!o.name && o.owner !== 'a' && o.owner !== 'b') assert.ok(!pathHitsBox(e.path, o.box))
  const vertices = [e.path[0], ...e.controlPoints, e.path[e.path.length - 1]]
  const path = new Path({ style: { d: curvePath(vertices) } })
  for (const ratio of [0.2, 0.38, 0.5, 0.62, 0.8]) {
    const actual = path.getPoint(ratio), predicted = pathPoint(e.path, ratio)
    assert.ok(Math.hypot(actual.x - predicted.x, actual.y - predicted.y) < 2, '文字避让坐标与绘制路径不一致')
  }
  path.destroy()
})

test('星形中心的连线保持直线，姓名让线而不是线绕姓名', () => {
  // 姓名默认在人物下方：从下方连入的线、中心向下连出的线都不应为此绕弯。
  const nodes = [node('hub', 0, 0, '斯蒂芬', 'main')]
  const edges = []
  for (let i = 0; i < 12; i++) {
    const angle = i * Math.PI / 6 + 0.1
    nodes.push(node(`p${i}`, Math.cos(angle) * 260, Math.sin(angle) * 260, `人物${i}`))
    edges.push(edge('hub', `p${i}`, i % 3 ? 'soft' : 'hard'))
  }
  const sc = scene(nodes, edges)
  for (const e of sc.edges) assert.equal(e.controlPoints.length, 0, `${e.id} 无遮挡却被弯曲`)
  const { labels } = assertClearLabels(sc, context())
  for (const [id, name] of labels.names) assert.ok(name.visible, `姓名被隐藏: ${id}`)
})

test('姓名和关系标签在默认、悬停、选中及缩放下统一避让', () => {
  const nodes = [node('hub', 0, 0, '斯蒂芬', 'main')]
  const edges = []
  for (let i = 0; i < 16; i++) {
    const angle = i * Math.PI / 8
    nodes.push(node(`p${i}`, Math.cos(angle) * 220, Math.sin(angle) * 220, `人物·很长的姓名${i}`))
    edges.push(edge('hub', `p${i}`, i % 2 ? 'soft' : 'medium'))
  }
  const sc = scene(nodes, edges)
  for (const zoom of [0.4, 0.7, 1, 1.5]) for (const extra of [{}, { hoverNode: 'hub' }, { selectedNode: 'hub' }, { selectedEdge: edges[0].id }, { hoverEdge: edges[0].id }]) assertClearLabels(sc, context({ zoom, ...extra }))
})

test('独立选中保留箭头，拖动后重新避让新位置', () => {
  const sc = scene([node('a', 0, 0), node('b', 360, 0), node('c', 180, 160)], [edge('a', 'b'), edge('b', 'a')])
  const ctx = context({ selectedEdge: sc.edges[1].id })
  const { labels, focus } = assertClearLabels(sc, ctx)
  const styles = sc.edges.map((e) => edgeStyle(e, sc, ctx, focus, labels))
  assert.ok(styles.every((s) => s.endArrow && !s.startArrow))
  assert.equal(styles[0].stroke, palette.hard)
  assert.equal(styles[1].stroke, palette.warn)
  assert.equal(nodeStyle(sc.nodes[0], ctx, focus, labels).label, labels.names.get('a').visible)
  const old = JSON.stringify(sc.edges.map((e) => e.path))
  sc.nodes[2].y = 0
  routeEdges(sc.nodes, sc.edges)
  assert.notEqual(JSON.stringify(sc.edges.map((e) => e.path)), old)
  assertClearLabels(sc, ctx)
})

test('百人分区图保持有限路径与交互避让', () => {
  const graph = hundredPersonGraph()
  const start = performance.now()
  const sc = buildScene(graph)
  const built = performance.now() - start
  assert.ok(sc.edges.every((e) => e.path.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))))
  const interactions = performance.now()
  assertClearLabels(sc, context({ hoverNode: 'g0p0', zoom: 0.75 }))
  console.log(`百人图 ${graph.slice.edges.length} 条关系：编排 ${built.toFixed(0)}ms，悬停文字 ${ (performance.now() - interactions).toFixed(0)}ms`)
})

test('多势力主角 / 配角在有关系的势力里生成分身，挂名势力与龙套不生成', () => {
  const person = (id, importance, primary, faction_ids) => ({ ...node(id, 0, 0, id, importance).node, primary_faction_id: primary, faction_ids })
  const nodes = [
    person('甲', 'main', 'school', ['school', 'family', 'club']),
    person('同学', 'supporting', 'school', ['school']),
    person('龙套', 'minor', 'school', ['school', 'family']),
    person('兄', 'supporting', 'family', ['family']),
    person('妹', 'supporting', 'family', ['family']),
    person('社员', 'supporting', 'club', ['club']),
  ]
  const edges = [edge('甲', '同学').edge, edge('甲', '兄').edge, edge('妹', '甲').edge, edge('龙套', '兄').edge, edge('兄', '妹').edge]
  const faction = (faction_id, order, member_ids, all_member_ids) => ({ faction_id, name: faction_id, order, member_ids, all_member_ids })
  const factions = [
    faction('school', 0, ['甲', '同学', '龙套'], ['甲', '同学', '龙套']),
    faction('family', 1, ['兄', '妹'], ['兄', '妹', '甲', '龙套']),
    faction('club', 2, ['社员'], ['社员', '甲']),
  ]
  const build = (egoId) => buildScene({ slice: { nodes, edges }, factions, centerId: '甲', egoId, useFactionLayout: true, focusSingle: false })
  const sc = build(null)
  // 甲在家族有关系 → 分身；在社团只是挂名 → 无；龙套两边都有关系也不分身。
  assert.deepEqual(sc.nodes.filter((n) => n.ghost).map((n) => n.id), ['甲@family'])
  const twin = sc.nodes.find((n) => n.ghost)
  assert.equal(twin.personId, '甲')
  assert.equal(twin.node.person_id, '甲')
  assert.equal(twin.combo, 'family')
  assert.equal(sc.nodes.find((n) => n.id === '甲').combo, 'school')
  assert.ok(twin.r < sc.nodes.find((n) => n.id === '甲').r)
  const ends = Object.fromEntries(sc.edges.map((e) => [e.id, [e.source, e.target]]))
  assert.deepEqual(ends['e:甲|同学'], ['甲', '同学'])
  assert.deepEqual(ends['e:甲|兄'], ['甲@family', '兄'])
  assert.deepEqual(ends['e:妹|甲'], ['妹', '甲@family'])
  assert.deepEqual(ends['e:龙套|兄'], ['龙套', '兄'])
  assert.deepEqual(sc.twins, [{ id: 'twin:甲@family', personId: '甲', source: '甲', target: '甲@family' }])
  // 悬停分身或选中人物：本体、分身及两边的关系一起高亮，提示线只在此时可见。
  const hover = computeFocus(sc, context({ hoverNode: '甲@family' }))
  assert.deepEqual([...hover.nodes].sort(), ['兄', '妹', '同学', '甲', '甲@family'].sort())
  assert.equal(hover.edges.size, 3)
  assert.equal(hover.person, '甲')
  assert.equal(computeFocus(sc, context()).person, null)
  const selected = context({ selectedNode: '甲' }), focus = computeFocus(sc, selected), labels = placeLabels(sc, selected, focus)
  assert.equal(focus.person, '甲')
  assert.equal(focus.selectedLabelEdges.size, 3)
  for (const id of ['甲', '甲@family']) assert.equal(nodeStyle(sc.nodes.find((n) => n.id === id), selected, focus, labels).stroke, palette.warn)
  assert.deepEqual(nodeStyle(twin, selected, focus, labels).lineDash, [4, 3])
  assertClearLabels(sc, context({ hoverNode: '甲' }))
  // 中心人物只出现一次；亲疏扇区没有势力块，也不分身。
  assert.equal(build('甲').nodes.filter((n) => n.ghost).length, 0)
  assert.equal(buildScene({ slice: { nodes, edges }, factions, centerId: '甲', egoId: null, useFactionLayout: false, focusSingle: false }).nodes.filter((n) => n.ghost).length, 0)
})

test('场景编排覆盖势力分区、亲疏布局、中心视图与空图', () => {
  const nodes = [node('a', 0, 0, '主角', 'main').node, node('b', 0, 0, '很长的配角姓名').node, node('c', 0, 0, '第三个人').node]
  const edges = [edge('a', 'b').edge, edge('b', 'c').edge, edge('a', 'c').edge]
  const factions = [{ faction_id: 'school', name: '学校', order: 0, member_ids: ['a', 'b', 'c'], all_member_ids: ['a', 'b', 'c'] }]
  for (const useFactionLayout of [true, false]) {
    const sc = buildScene({ slice: { nodes, edges }, factions, centerId: 'a', egoId: 'a', useFactionLayout, focusSingle: true })
    assert.equal(sc.nodes.find((n) => n.id === 'a').r, 32)
    assert.ok(sc.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y)))
    assertClearLabels(sc, context({ hoverNode: 'a' }))
  }
  assert.equal(buildScene({ slice: { nodes: [], edges: [] }, factions: [], centerId: null, egoId: null, useFactionLayout: true, focusSingle: false }).nodes.length, 0)
})

test('章节账本契约合并跨块同人、标记未入册实体并兼容新类型可空字段', () => {
  const ledger = toChapterLedger(
    {
      chapter_id: 2,
      analysis_status: 'complete',
      warnings: [],
      summary: '第二章摘要',
      persons: [
        { local_id: 'c2#1:p1', existing_person_id: 'v2p-a', names: [{ name: '甲' }] },
        { local_id: 'c2#2:p1', existing_person_id: 'v2p-a', names: [{ name: '甲' }, { name: '阿甲' }] },
        { local_id: 'c2#1:p2', existing_person_id: null, names: [{ name: '路过老翁' }] },
      ],
      relations: [
        {
          id: 'r1',
          source: 'c2#1:p1',
          target: 'c2#1:p2',
          type: { new_type: { name: '照看', definition: '长期照料', hardness: null, directed: true, source_role: null, target_role: null } },
          change: 'establish',
          description: '甲照看老翁',
          evidence: [{ note: '照料', quotes: [{ text: '甲扶老翁入室' }] }],
          verdict: 'undetermined',
          assessment_basis: '待确认',
        },
      ],
      interactions: [{ participants: ['c2#1:p1', 'c2#2:p1'], description: '独白' }],
    },
    [],
  )
  assert.equal(ledger.persons.length, 2)
  const jia = ledger.persons.find((p) => p.person_id === 'v2p-a')
  assert.equal(jia.mapped, true)
  assert.deepEqual(jia.aliases_in_chapter, ['阿甲'])
  const unmapped = ledger.persons.find((p) => p.person_id === 'c2#1:p2')
  assert.equal(unmapped.mapped, false)
  assert.equal(ledger.relations[0].person_a, 'v2p-a')
  assert.equal(ledger.relations[0].status, 'pending')
  assert.equal(ledger.relations[0].change, 'establish')
  assert.equal(ledger.relations[0].directed, true)
})

test('双向关系边各自独立淡化，且包含有效标签的边不被其他已终止标签误淡化', () => {
  const nodes = [node('a', 0, 0, '甲', 'main').node, node('b', 200, 0, '乙', 'supporting').node]
  const baseTag = (key, change) => ({
    key,
    predicate: key,
    label: key,
    category: '中关系',
    hardness: 'medium',
    definition: key,
    directed: true,
    subject_role: '源',
    object_role: '目',
    relation_ids: [key],
    chapter_ids: [1],
    evidences: [],
    display_score: 20,
    source_person_id: 'a',
    target_person_id: 'b',
    latest_change: change,
  })
  const edges = [
    { person_a: 'a', person_b: 'b', tags: [baseTag('love', 'end')], latest_change: 'end' },
    { person_a: 'b', person_b: 'a', tags: [{ ...baseTag('love', 'establish'), source_person_id: 'b', target_person_id: 'a' }], latest_change: 'establish' },
  ]
  const sc = buildScene({ slice: { nodes, edges }, factions: [], centerId: null, egoId: null, useFactionLayout: true, focusSingle: false })
  const ctx = context(), focus = computeFocus(sc, ctx), labels = placeLabels(sc, ctx, focus)
  const ended = edgeStyle(sc.edges.find((e) => e.id === 'e:a|b'), sc, ctx, focus, labels)
  const active = edgeStyle(sc.edges.find((e) => e.id === 'e:b|a'), sc, ctx, focus, labels)
  assert.equal(ended.opacity, 0.62)
  assert.equal(active.opacity, 1)

  // 未传 edge.latest_change 时，仅所有可见标签都终止才淡化
  const mixed = buildScene({
    slice: { nodes, edges: [{ person_a: 'a', person_b: 'b', tags: [baseTag('engaged', 'end'), baseTag('ally', 'establish')] }] },
    factions: [],
    centerId: null,
    egoId: null,
    useFactionLayout: true,
    focusSingle: false,
  })
  const mFocus = computeFocus(mixed, ctx), mLabels = placeLabels(mixed, ctx, mFocus)
  assert.equal(edgeStyle(mixed.edges[0], mixed, ctx, mFocus, mLabels).opacity, 1)
})

function kinEdge(a, b, specs) {
  return {
    person_a: a,
    person_b: b,
    tags: specs.map((s, i) => ({
      key: `${s.predicate}:${i}`,
      predicate: s.predicate,
      label: s.label ?? s.predicate,
      category: s.hardness === 'soft' ? '软关系' : s.hardness === 'medium' ? '中关系' : '硬关系',
      hardness: s.hardness ?? 'hard',
      definition: s.predicate,
      directed: Boolean(s.directed),
      subject_role: s.subject_role ?? '',
      object_role: s.object_role ?? '',
      relation_ids: [`r:${a}:${b}:${i}`],
      chapter_ids: s.chapters ?? [1],
      evidences: [],
      display_score: s.score ?? 30,
      source_person_id: s.source ?? a,
      canonical_source_person_id: s.canonical ?? s.source ?? a,
    })),
  }
}

function kinPerson(id, name, opts = {}) {
  return {
    ...node(id, 0, 0, name, opts.importance ?? 'supporting').node,
    gender: opts.gender ?? 'unknown',
    primary_faction_id: opts.primary ?? null,
    faction_ids: opts.factions ?? (opts.primary ? [opts.primary] : []),
  }
}

test('无成型家族（不足4人或无跨代）时返回空家族列表', () => {
  const nodes = [
    kinPerson('a', '甲'),
    kinPerson('b', '乙'),
    kinPerson('c', '丙'),
    kinPerson('d', '丁'),
    kinPerson('e', '戊'),
    kinPerson('f', '己'),
  ]
  const edges = [
    // 4人仅同代手足（无跨代边）
    kinEdge('a', 'b', [{ predicate: 'sibling_of', label: '兄弟姐妹' }]),
    kinEdge('b', 'c', [{ predicate: 'sibling_of', label: '兄弟姐妹' }]),
    kinEdge('c', 'd', [{ predicate: 'sibling_of', label: '兄弟姐妹' }]),
    // 只有2人的父子（不足4人）
    kinEdge('e', 'f', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'e' }]),
  ]
  const families = extractFamilies({ book_id: 'b', revision_id: 'r', chapter_range: [1], total_chapters: 1, nodes, edges, factions: [], filtered_count: 0 })
  assert.equal(families.length, 0)
})

test('卡拉马佐夫模型：多任婚姻、私生子、长幼排序、非血缘开关与势力块内自动族谱排布', () => {
  const nodes = [
    kinPerson('fedor', '老费奥多尔', { importance: 'main', gender: 'male', primary: 'kara', factions: ['kara'] }),
    kinPerson('adelaida', '阿黛拉伊达', { gender: 'female', primary: 'kara', factions: ['kara'] }),
    kinPerson('sofia', '索菲娅', { gender: 'female', primary: 'kara', factions: ['kara'] }),
    kinPerson('dmitri', '德米特里', { importance: 'main', gender: 'male', primary: 'kara', factions: ['kara'] }),
    kinPerson('ivan', '伊万', { importance: 'main', gender: 'male', primary: 'kara', factions: ['kara'] }),
    kinPerson('alyosha', '阿辽沙', { importance: 'main', gender: 'male', primary: 'kara', factions: ['kara', 'abbey'] }),
    kinPerson('smerd', '斯梅尔佳科夫', { gender: 'male', primary: 'kara', factions: ['kara'] }),
    kinPerson('grigory', '格里戈里', { gender: 'male', primary: 'kara', factions: ['kara'] }),
    kinPerson('zosima', '佐西马长老', { importance: 'main', gender: 'male', primary: 'abbey', factions: ['abbey'] }),
  ]
  const edges = [
    kinEdge('fedor', 'adelaida', [{ predicate: 'ex_spouse_of', label: '前任', hardness: 'medium', chapters: [1] }]),
    kinEdge('fedor', 'sofia', [{ predicate: 'spouse_of', label: '夫妻', chapters: [2] }]),
    kinEdge('fedor', 'dmitri', [
      { predicate: 'parent_of', label: '亲子', directed: true, source: 'fedor' },
      { predicate: 'rival_of', label: '情敌', hardness: 'medium' },
    ]),
    kinEdge('adelaida', 'dmitri', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'adelaida' }]),
    kinEdge('fedor', 'ivan', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'fedor' }]),
    kinEdge('sofia', 'ivan', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'sofia' }]),
    kinEdge('fedor', 'alyosha', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'fedor' }]),
    kinEdge('sofia', 'alyosha', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'sofia' }]),
    kinEdge('fedor', 'smerd', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'fedor' }]),
    kinEdge('dmitri', 'ivan', [{ predicate: 'elder_sibling_of', label: '手足（长幼）', directed: true, source: 'dmitri' }]),
    kinEdge('ivan', 'alyosha', [{ predicate: 'elder_sibling_of', label: '手足（长幼）', directed: true, source: 'ivan' }]),
    kinEdge('fedor', 'grigory', [{ predicate: 'master_of', label: '主仆', hardness: 'medium', directed: true, source: 'fedor' }]),
    kinEdge('grigory', 'smerd', [{ predicate: 'friend_of', label: '朋友', hardness: 'soft' }]),
    kinEdge('zosima', 'alyosha', [{ predicate: 'mentor_of', label: '师徒', directed: true, source: 'zosima' }]),
  ]
  const factions = [
    { faction_id: 'kara', name: '卡拉马佐夫家', kind: 'family', order: 0, member_ids: ['fedor', 'adelaida', 'sofia', 'dmitri', 'ivan', 'alyosha', 'smerd', 'grigory'], all_member_ids: ['fedor', 'adelaida', 'sofia', 'dmitri', 'ivan', 'alyosha', 'smerd', 'grigory'], inferred: false, needs_review: [] },
    { faction_id: 'abbey', name: '修道院', kind: 'org', order: 1, member_ids: ['zosima'], all_member_ids: ['zosima', 'alyosha'], inferred: false, needs_review: [] },
  ]
  const data = { book_id: 'kara', revision_id: 'r1', chapter_range: [1, 2], total_chapters: 2, nodes, edges, factions, filtered_count: 0 }

  const families = extractFamilies(data)
  assert.equal(families.length, 1)
  assert.equal(families[0].name, '卡拉马佐夫家')
  assert.equal(families[0].generationCount, 2)
  assert.equal(families[0].generationOf.fedor, 0)
  assert.equal(families[0].generationOf.adelaida, 0)
  assert.equal(families[0].generationOf.sofia, 0)
  assert.equal(families[0].generationOf.dmitri, 1)
  assert.equal(families[0].generationOf.ivan, 1)
  assert.equal(families[0].generationOf.alyosha, 1)
  assert.equal(families[0].generationOf.smerd, 1)
  assert.ok(!families[0].memberIds.includes('grigory'))

  // 族谱专视：默认不含非血缘边；长幼有序（德米特里 < 伊万 < 阿辽沙）
  const scClean = buildGenealogyScene({ data, selection: families[0].id, showNonKin: false, focusSingle: false })
  assert.ok(scClean && scClean.genealogy)
  assert.equal(scClean.lanes.length, 2)
  assert.ok(scClean.unions.length >= 2)
  assert.ok(!scClean.edges.some((e) => e.genealogyKind === 'non_kin'))
  const xOf = (id) => scClean.nodes.find((n) => n.id === id).x
  assert.ok(xOf('ivan') < xOf('alyosha'), '同母兄弟应按长幼左长右幼排列')

  // 开启叠加非血缘：显示老费奥多尔与德米特里的情敌中关系，但不混入软关系
  const scNonKin = buildGenealogyScene({ data, selection: families[0].id, showNonKin: true, focusSingle: false })
  assert.ok(scNonKin.edges.some((e) => e.genealogyKind === 'non_kin'))

  // Phase 2：势力分区块内自动族谱整形，父辈在子辈上方、非血缘仆人在最下方，且阿辽沙在修道院仍正常生成分身
  const nodeMap = new Map(nodes.map((n) => [n.person_id, n]))
  const blockPos = tryLayoutBlockAsGenealogy(factions[0].member_ids, edges, nodeMap)
  assert.ok(blockPos)
  assert.ok(blockPos.get('fedor').y < blockPos.get('ivan').y)
  assert.ok(blockPos.get('ivan').y < blockPos.get('grigory').y)

  const fullScene = buildScene({ slice: { nodes, edges }, factions, centerId: 'alyosha', egoId: null, useFactionLayout: true, focusSingle: false })
  assert.ok(fullScene.nodes.some((n) => n.id === 'alyosha@abbey' && n.ghost))
  const fy = fullScene.nodes.find((n) => n.id === 'fedor').y
  const iy = fullScene.nodes.find((n) => n.id === 'ivan').y
  const gy = fullScene.nodes.find((n) => n.id === 'grigory').y
  assert.ok(fy < iy && iy < gy, '主图势力块内应保持世代由上到下且仆人居底带')
})

test('百年孤独模型：跨代姑侄通婚不破坏血缘辈分、异常亲子回边防死循环与直系先祖后代高亮', () => {
  const nodes = [
    kinPerson('g0m', '初代何塞', { importance: 'main', gender: 'male' }),
    kinPerson('g0f', '乌尔苏拉', { importance: 'main', gender: 'female' }),
    kinPerson('g1a', '二代长子', { gender: 'male' }),
    kinPerson('g1b', '二代长女', { gender: 'female' }),
    kinPerson('g2a', '三代外甥', { gender: 'male' }),
    kinPerson('g3a', '四代长猪尾儿', { gender: 'male' }),
  ]
  const edges = [
    kinEdge('g0m', 'g0f', [{ predicate: 'spouse_of', label: '夫妻' }]),
    kinEdge('g0m', 'g1a', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'g0m' }]),
    kinEdge('g0f', 'g1a', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'g0f' }]),
    kinEdge('g0m', 'g1b', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'g0m' }]),
    kinEdge('g0f', 'g1b', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'g0f' }]),
    kinEdge('g1a', 'g2a', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'g1a' }]),
    // 姑侄跨代通婚并生子
    kinEdge('g1b', 'g2a', [
      { predicate: 'paternal_uncle_aunt_of', label: '叔侄（父系）', directed: true, source: 'g1b' },
      { predicate: 'spouse_of', label: '夫妻' },
    ]),
    kinEdge('g1b', 'g3a', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'g1b' }]),
    kinEdge('g2a', 'g3a', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'g2a' }]),
    // 故意注入一条低分方向写反的亲子回边，测试环防御
    kinEdge('g3a', 'g0m', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'g3a', score: 1 }]),
  ]
  const data = { book_id: 'solitude', revision_id: 'r1', chapter_range: [1], total_chapters: 1, nodes, edges, factions: [], filtered_count: 0 }
  const families = extractFamilies(data)
  assert.equal(families.length, 1)
  const f = families[0]
  assert.equal(f.generationCount, 4)
  assert.equal(f.generationOf.g0m, 0)
  assert.equal(f.generationOf.g1b, 1)
  assert.equal(f.generationOf.g2a, 2)
  assert.equal(f.generationOf.g3a, 3)

  const sc = buildGenealogyScene({ data, selection: f.id, showNonKin: false, focusSingle: false })
  assert.ok(sc.edges.some((e) => e.genealogyKind === 'cross_spouse'), '跨代婚姻应标记为 cross_spouse')

  // 点选 g2a：高亮其直系先祖（g1a, g0m, g0f）、直系后代（g3a）及配偶（g1b）
  const focus = computeFocus(sc, context({ selectedNode: 'g2a' }))
  assert.equal(focus.dimming, true)
  for (const id of ['g0m', 'g0f', 'g1a', 'g1b', 'g2a', 'g3a']) {
    assert.ok(focus.nodes.has(id), `直系与配偶应高亮: ${id}`)
  }
})

test('红楼梦模型：跨势力通婚、缺中间人间接祖孙桥接、拖拽重路由与链接往返', () => {
  const nodes = [
    kinPerson('jiamu', '贾母', { importance: 'main', gender: 'female', primary: 'jia', factions: ['jia'] }),
    kinPerson('jiazheng', '贾政', { gender: 'male', primary: 'jia', factions: ['jia'] }),
    kinPerson('wang', '王夫人', { gender: 'female', primary: 'jia', factions: ['jia'] }),
    kinPerson('baoyu', '贾宝玉', { importance: 'main', gender: 'male', primary: 'jia', factions: ['jia'] }),
    kinPerson('xueyima', '薛姨妈', { gender: 'female', primary: 'xue', factions: ['xue'] }),
    kinPerson('baochai', '薛宝钗', { importance: 'main', gender: 'female', primary: 'xue', factions: ['xue'] }),
    kinPerson('daiyu', '林黛玉', { importance: 'main', gender: 'female', primary: 'lin', factions: ['lin'] }),
  ]
  const edges = [
    kinEdge('jiamu', 'jiazheng', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'jiamu' }]),
    kinEdge('jiazheng', 'wang', [{ predicate: 'spouse_of', label: '夫妻' }]),
    kinEdge('jiazheng', 'baoyu', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'jiazheng' }]),
    kinEdge('wang', 'baoyu', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'wang' }]),
    // 跨王/薛势力姐妹
    kinEdge('wang', 'xueyima', [{ predicate: 'sibling_of', label: '兄弟姐妹' }]),
    kinEdge('xueyima', 'baochai', [{ predicate: 'parent_of', label: '亲子', directed: true, source: 'xueyima' }]),
    // 林黛玉缺少中间母亲贾敏，仅靠母系祖孙连到贾母
    kinEdge('jiamu', 'daiyu', [{ predicate: 'maternal_grandparent_of', label: '祖孙（母系）', directed: true, source: 'jiamu' }]),
  ]
  const factions = [
    { faction_id: 'jia', name: '贾府', kind: 'family', order: 0, member_ids: ['jiamu', 'jiazheng', 'wang', 'baoyu'], all_member_ids: ['jiamu', 'jiazheng', 'wang', 'baoyu'], inferred: false, needs_review: [] },
    { faction_id: 'xue', name: '薛家', kind: 'family', order: 1, member_ids: ['xueyima', 'baochai'], all_member_ids: ['xueyima', 'baochai'], inferred: false, needs_review: [] },
    { faction_id: 'lin', name: '林家', kind: 'family', order: 2, member_ids: ['daiyu'], all_member_ids: ['daiyu'], inferred: false, needs_review: [] },
  ]
  const data = { book_id: 'hlm', revision_id: 'r1', chapter_range: [1], total_chapters: 1, nodes, edges, factions, filtered_count: 0 }
  const families = extractFamilies(data)
  assert.equal(families.length, 1)
  assert.equal(families[0].memberIds.length, 7)
  assert.equal(families[0].generationCount, 3)
  assert.equal(families[0].generationOf.jiamu, 0)
  assert.equal(families[0].generationOf.wang, 1)
  assert.equal(families[0].generationOf.xueyima, 1)
  assert.equal(families[0].generationOf.baoyu, 2)
  assert.equal(families[0].generationOf.baochai, 2)
  assert.equal(families[0].generationOf.daiyu, 2)

  const sc = buildGenealogyScene({ data, selection: families[0].id, showNonKin: false, focusSingle: false })
  assert.ok(sc.edges.some((e) => e.genealogyKind === 'indirect' && (e.target === 'daiyu' || e.source === 'daiyu')))
  // 拖动贾宝玉节点并重路由，所有路径保持有限坐标
  const byNode = sc.nodes.find((n) => n.id === 'baoyu')
  byNode.x += 60
  byNode.y += 20
  rerouteGenealogyScene(sc)
  assert.ok(sc.edges.every((e) => e.path.every((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y))))

  // 分享链接 view=genealogy 往返
  const url = bookLink('https://zhiying.example/', { book_id: 'hlm', example_slug: 'hongloumeng' }, { mode: 'all', from: 0, to: 0 }, 'baoyu', 'genealogy')
  const parsed = readBookLink(new URL(url).search)
  assert.equal(parsed.example, 'hongloumeng')
  assert.equal(parsed.person, 'baoyu')
  assert.equal(parsed.view, 'genealogy')
})

test('以规范主语判断方向，不能从同名、未知关系或共同子女推断配偶', () => {
  const nodes = ['a', 'b', 'c', 'd'].map((id) => kinPerson(id, '同名', { primary: 'school' }))
  const factions = [{ faction_id: 'school', kind: 'school', name: '学校', member_ids: nodes.map(n => n.person_id) }]
  const edges = [
    kinEdge('c', 'a', [{ predicate: 'parent_of', directed: true, source: 'a' }]),
    kinEdge('b', 'c', [{ predicate: 'parent_of', directed: true }]),
    kinEdge('d', 'c', [{ predicate: 'adoptive_parent_of', directed: true }]),
    kinEdge('a', 'b', [{ predicate: 'custom', label: '夫妻' }]),
  ]
  const data = { nodes, factions, edges }
  const [fam] = extractFamilies(data)
  assert.equal(fam.generationOf.c, 1)
  assert.notEqual(fam.name, '学校')
  const scene = buildGenealogyScene({ data, selection: fam.id, showNonKin: false, focusSingle: false })
  assert.ok(scene.edges.some(e => e.genealogyKind === 'adoptive'))
  assert.ok(!scene.edges.some(e => e.genealogyKind === 'spouse'))
  assert.deepEqual(new Set(scene.genealogy.lineageOf.a.nodes), new Set(['a', 'c']))
  delete edges[0].tags[0].canonical_source_person_id
  assert.deepEqual(extractFamilies(data), [])
})

test('局部排布按主成员计入一半边界，七代宗族仅提示专视，并排分享保留章节', () => {
  const ids = Array.from({length: 15}, (_, i) => `p${i}`)
  const nodes = ids.map(id => kinPerson(id, id))
  const byId = new Map(nodes.map(n => [n.person_id, n]))
  const edges = ids.slice(1).map((child, i) => kinEdge(ids[Math.min(i, 5)], child, [{predicate: 'parent_of', directed: true}]))
  const first = edges.slice(0, 3)
  assert.ok(tryLayoutBlockAsGenealogy(ids.slice(0, 8), first, byId))
  assert.equal(tryLayoutBlockAsGenealogy(ids.slice(0, 9), first, byId), null)
  assert.ok(tryLayoutBlockAsGenealogy(ids.slice(0, 9), first, byId, new Map([['p8', 'other']])))
  const [fam] = extractFamilies({nodes, edges, factions: []})
  assert.equal(fam.generationCount, 7)
  assert.equal(fam.major, true)
  assert.equal(tryLayoutBlockAsGenealogy(ids, edges, byId), null)
  const range = {mode: 'range', from: 3, to: 12}
  const link = bookLink('https://zhiying.example/', {book_id:'test'}, range, null, 'genealogy', 'all')
  const parsed = readBookLink(new URL(link).search)
  assert.equal(parsed.family, 'all')
  assert.deepEqual(parsed.chapterFocus, range)
})


test('展示称谓为儿子、妹妹时按规范关系键排代和长幼，保留原图箭头', () => {
  const nodes = ['father', 'brother', 'sister', 'child'].map(id => kinPerson(id, id))
  const edges = [
    kinEdge('brother', 'father', [{ predicate: 'parent_of', label: '儿子', directed: true, canonical: 'father' }]),
    kinEdge('father', 'sister', [{ predicate: 'parent_of', label: '女儿', directed: true, source: 'sister', canonical: 'father' }]),
    kinEdge('sister', 'brother', [{ predicate: 'elder_sibling_of', label: '妹妹', directed: true, canonical: 'brother' }]),
    kinEdge('child', 'sister', [{ predicate: 'parent_of', label: '儿子', directed: true, canonical: 'sister' }]),
  ]
  const data = { nodes, edges, factions: [] }
  const [family] = extractFamilies(data)
  assert.deepEqual(family.generationOf, { father: 0, brother: 1, sister: 1, child: 2 })
  const scene = buildGenealogyScene({ data, selection: family.id, showNonKin: false, focusSingle: false })
  const x = id => scene.nodes.find(n => n.id === id).x
  assert.ok(x('brother') < x('sister'))
  assert.equal(edges[0].tags[0].source_person_id, 'brother')
})


test('同胞关系保持严格同代，不被父子路径拆到相邻世代', () => {
  const nodes = ['祖父', '父亲', '哥哥', '弟弟'].map(id => kinPerson(id, id))
  const edges = [
    kinEdge('祖父', '父亲', [{ predicate: 'parent_of', canonical: '祖父' }]),
    kinEdge('父亲', '哥哥', [{ predicate: 'parent_of', canonical: '父亲' }]),
    kinEdge('弟弟', '哥哥', [{ predicate: 'elder_sibling_of', canonical: '哥哥' }]),
  ]
  const [family] = extractFamilies({ nodes, edges, factions: [] })
  assert.equal(family.generationOf['哥哥'], family.generationOf['弟弟'])
  assert.deepEqual(family.generationOf, { 祖父: 0, 父亲: 1, 哥哥: 2, 弟弟: 2 })
})