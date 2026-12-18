/** 比较百人图不同跨区边数量下的场景编排、内部布线耗时与悬停标签可见数。 */
const assert = require('node:assert/strict')
const { context, hundredPersonGraph } = require('./graph-fixture.cjs')

// 在加载 layout 前包装 CommonJS 导出，只计量 buildScene 内部实际执行的布线。
const routing = require('../src/components/GraphView/routing.ts')
const { routeEdges } = routing
let routeMs
routing.routeEdges = (nodes, edges) => {
  const start = performance.now()
  routeEdges(nodes, edges)
  routeMs = performance.now() - start
}
const { buildScene } = require('../src/components/GraphView/layout.ts')
const { computeFocus } = require('../src/components/GraphView/style.ts')
const { placeLabels } = require('../src/components/GraphView/labels.ts')

const rounds = 5
const ctx = context({ hoverNode: 'g0p0', zoom: 0.75 })
const median = (times) => times.sort((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(2)
const visibleCount = (labels) => [...labels.values()].filter((label) => label.visible).length

function checkSample({ slice: { nodes, edges }, factions }, expectedCrossings) {
  assert.equal(nodes.length, 100)
  assert.equal(edges.length, 144)
  assert.equal(factions.length, 5)
  const group = new Map(nodes.map((n) => [n.person_id, n.primary_faction_id]))
  assert.equal(group.size, nodes.length)
  let crossings = 0
  for (const { person_a, person_b } of edges) {
    assert.ok(group.has(person_a) && group.has(person_b))
    if (group.get(person_a) !== group.get(person_b)) crossings++
  }
  assert.equal(crossings, expectedCrossings)
}

console.log(`100 人，144 边，5 个势力，每组预热 1 轮后取 ${rounds} 轮中位数，zoom=${ctx.zoom}，悬停 ${ctx.hoverNode}`)
for (const [limit, crossings] of [[0, 4], [8, 24], [16, 44]]) {
  const graph = hundredPersonGraph(limit)
  checkSample(graph, crossings)
  buildScene(graph)
  const buildTimes = [], routeTimes = []
  let scene
  for (let i = 0; i < rounds; i++) {
    routeMs = undefined
    const start = performance.now()
    scene = buildScene(graph)
    buildTimes.push(performance.now() - start)
    assert.ok(Number.isFinite(routeMs), '未捕获 buildScene 内部的 routeEdges 耗时')
    routeTimes.push(routeMs)
  }
  const labels = placeLabels(scene, ctx, computeFocus(scene, ctx))
  console.log(`跨区边 ${crossings}，buildScene ${median(buildTimes)} ms，内部 routeEdges ${median(routeTimes)} ms，可见姓名 ${visibleCount(labels.names)}，可见关系标签 ${visibleCount(labels.edges)}`)
}
