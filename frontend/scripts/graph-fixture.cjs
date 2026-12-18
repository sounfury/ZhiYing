/** 图谱回归和基准共用的 TypeScript 加载设置、数据构造器与百人分区样本。 */
const fs = require('node:fs')
const ts = require('typescript')
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, filename)

const node = (id, x, y, name = id, importance = 'supporting') => ({ id, personId: id, ghost: false, x, y, r: 20, slot: 0, center: false, node: { person_id: id, name, importance, appearance_count: 3, faction_ids: [], primary_faction_id: null } })
const edge = (a, b, hardness = 'hard') => ({ id: `e:${a}|${b}`, source: a, target: b, hardness, inFocus: false, controlPoints: [], path: [], labelText: '兄弟姐妹', edge: { person_a: a, person_b: b, tags: [{ directed: true, source_person_id: a, label: '保护', category: '硬关系', hardness, display_score: 1 }] } })
const palette = { canvas: '#fff', ink: '#222', ink2: '#555', warn: '#c54', hard: '#222', medium: '#555', soft: '#999', serif: 'serif', sans: 'sans-serif', faction: ['#444'], factionSoft: ['#eee'] }
const context = (extra = {}) => ({ palette, zoom: 1, hoverNode: null, hoverEdge: null, selectedNode: null, selectedEdge: null, ...extra })

// 只改序号不超过上限的软边终点，保留原有的四条势力间硬边。
function hundredPersonGraph(softTargetLimit = 0) {
  const nodes = [], edges = [], factions = []
  for (let group = 0; group < 5; group++) {
    const member_ids = []
    for (let i = 0; i < 20; i++) {
      const id = `g${group}p${i}`
      member_ids.push(id)
      nodes.push({ ...node(id, 0, 0, `人物姓名${group}·${i}`, i === 0 ? 'main' : 'supporting').node, primary_faction_id: `g${group}` })
      if (i > 0) edges.push(edge(`g${group}p0`, id, i % 3 === 0 ? 'hard' : 'medium').edge)
      if (i > 1 && i % 2 === 0) {
        const target = i <= softTargetLimit ? `g${(group + 2) % 5}p${i}` : id
        edges.push(edge(`g${group}p${i - 1}`, target, 'soft').edge)
      }
    }
    factions.push({ faction_id: `g${group}`, name: `势力${group}`, order: group, member_ids, all_member_ids: member_ids })
    if (group > 0) edges.push(edge(`g${group - 1}p3`, `g${group}p3`).edge)
  }
  return { slice: { nodes, edges }, factions, centerId: 'g0p0', egoId: null, useFactionLayout: true, focusSingle: false }
}

module.exports = { node, edge, palette, context, hundredPersonGraph }
