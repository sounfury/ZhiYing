// 图谱投影：由已发布的结果版本做纯计算，得到 GraphView。
// 顺序固定为：章节聚焦裁剪 → 多标签汇总 → 类型/硬度筛选 → 路人过滤 → 聚焦 → 软标签折叠 → 势力分区。
// 只有已准入的事实参与；未决与否定记录只统计数量，绝不借"更多"混进图里。
package com.zhiying.domain.graph

import com.zhiying.domain.identity.Gender
import com.zhiying.domain.identity.NameKind
import com.zhiying.domain.identity.Person
import com.zhiying.domain.identity.PersonId
import com.zhiying.domain.relations.Hardness
import com.zhiying.domain.relations.RelationFact
import com.zhiying.domain.relations.SemanticVerdict
import com.zhiying.domain.relations.Wording
import com.zhiying.domain.revision.AnalysisRevision
import com.zhiying.domain.v2.RelationChange
import com.zhiying.domain.v2.TimelinePoint

/** 人物对（边的两端）。 */
private typealias Pair2 = Pair<PersonId, PersonId>

/** 图谱投影入口，无状态、无副作用。 */
object GraphProjection {
    private val pairOrder = compareBy<Pair2>({ it.first.value }, { it.second.value })
    private val labelOrder = compareByDescending<RelationLabel> { it.score }.thenBy { it.key.type.value }

    /**
     * 从结果版本生成图谱视图。
     *
     * 入参：[revision] 已发布的结果版本；[query] 过滤、聚焦、筛选条件；[scoring] 展示分参数。
     * 出参：[GraphView]。聚焦人物必须是版本内人物，否则抛出 IllegalArgumentException。
     */
    fun project(
        revision: AnalysisRevision,
        query: GraphQuery,
        scoring: DisplayScoring = DisplayScoring(),
    ): GraphView {
        query.focus?.let { require(it in revision.personsById) { "聚焦人物不在本结果版本内: ${it.value}" } }
        val numbers = revision.chapterNumbers()
        val scope = AnalysisScope(numbers.keys.toList(), numbers)
        val clipRange = query.chapterFocus?.clipRange ?: (1..Int.MAX_VALUE)
        // 0. 先裁剪出现记录、依据与人物出场章，再汇总标签和展示分。
        val occurrences =
            if (query.chapterFocus == null) {
                revision.occurrences
            } else {
                revision.occurrences.mapNotNull { occurrence ->
                    if (scope.numberOf(occurrence.chapterId) !in clipRange) return@mapNotNull null
                    val evidence = occurrence.evidence.filter { ref -> numbers[ref.chapterId]?.let { it in clipRange } == true }
                    if (evidence.isEmpty()) null else occurrence.copy(evidence = evidence)
                }
            }
        val appearances =
            revision.appearances.mapValues { (_, chapters) ->
                chapters.mapNotNullTo(mutableSetOf()) { scope.numberOf(it).takeIf { n -> n in clipRange } }
            }
        // 1. 多标签汇总，再按类型、硬度筛选
        val labels = RelationFact.aggregate(occurrences).map { labelOf(it, revision, scope, scoring) }.filter { matches(it, query) }
        // 2. 路人过滤：有硬关系的人物与聚焦人物例外；软边不能让人绕过阈值
        val (visible, hidden) = filterPersons(revision, labels, query, appearances)
        // 3. 两端都可见的标签；聚焦时只保留与聚焦人物相连的边，节点只留聚焦人物及其一度关系
        val shown = labels.filter { it.from in visible && it.to in visible && touchesFocus(it, query.focus) }
        val shownPersons =
            if (query.focus == null) {
                visible
            } else {
                shown.flatMapTo(visible.filterTo(mutableSetOf()) { it == query.focus }) { listOf(it.from, it.to) }
            }
        // 4. 软标签折叠
        val timelines =
            revision.timelines.associate { arc ->
                unordered(arc.personA to arc.personB) to arc.points.filter { it.chapterOrder in clipRange }
            }
        val focusChapter = query.chapterFocus?.takeIf { it.mode == ChapterMode.SINGLE }?.to
        val edges = buildEdges(shown, timelines, focusChapter)
        // 5. 势力分区
        val plan = PartitionPlanner.plan(revision, scope, shownPersons, edges)
        return GraphView(
            bookId = revision.bookId,
            revision = revision.id,
            scope = scope,
            nodes =
                shownPersons.sortedBy { it.value }.map { id ->
                    val chapters = appearances[id].orEmpty().sorted()
                    nodeOf(revision, revision.personsById.getValue(id), chapters, plan)
                },
            edges = edges,
            partitions = plan,
            filter = FilterReport(query.minAppearance, query.focus, hidden),
            withheld = withheldOf(revision),
            chapterFocus = query.chapterFocus,
        )
    }

    /** 把一条关系事实转成带展示分的标签；章节按阅读顺序排列。 */
    private fun labelOf(
        fact: RelationFact,
        revision: AnalysisRevision,
        scope: AnalysisScope,
        scoring: DisplayScoring,
    ): RelationLabel {
        val type = revision.types[fact.key.type] ?: error("类型库缺少 ${fact.key.type.value}")
        val chapters = fact.chapters.sortedBy { scope.numberOf(it) }
        val quoted = fact.evidence.any { it.quoted }
        val score =
            scoring.base(type.hardness) + chapters.size * scoring.perChapter +
                (if (quoted) scoring.quotedEvidenceBonus else 0.0)
        val wording = Wording.of(type, fact.key, fact.terms) { revision.personsById[it]?.gender ?: Gender.UNKNOWN }
        val ids = (fact.occurrences + fact.absorbed).map { it.id }
        val keys = (listOf(fact.key) + fact.absorbed.map { it.key }).toSet()
        return RelationLabel(fact.key, type, chapters, fact.evidence, ids, score, wording, matchingKeys = keys)
    }

    /** 标签是否满足类型与硬度筛选（筛选集合为空表示不限）。 */
    private fun matches(
        label: RelationLabel,
        query: GraphQuery,
    ): Boolean =
        (query.types.isEmpty() || label.key.type in query.types) &&
            (query.hardness.isEmpty() || label.hardness in query.hardness)

    /** 标签是否与聚焦人物相连；未聚焦时恒为真。 */
    private fun touchesFocus(
        label: RelationLabel,
        focus: PersonId?,
    ): Boolean = focus == null || label.from == focus || label.to == focus

    /**
     * 路人过滤：按章计数，达到阈值、具有正式姓名的硬关系人物、或是聚焦人物才可见。
     * 仅有稳定称呼的具体人物仍会进入人名册，但低于阈值时不因硬关系自动撑开全图。
     * 章节聚焦时 [appearances] 已按范围裁剪：单章只留第 N 章出场者且不做阈值过滤；区间只考虑区间内出场过的人物。
     * 出参：可见人物集合，以及被隐藏人物名单（仅含确有出场或关系的人物）。
     */
    private fun filterPersons(
        revision: AnalysisRevision,
        labels: List<RelationLabel>,
        query: GraphQuery,
        appearances: Map<PersonId, Set<Int>>,
    ): Pair<Set<PersonId>, List<HiddenPerson>> {
        val chapterFocus = query.chapterFocus
        val hardPersons = labels.filter { it.hardness == Hardness.HARD }.flatMap { listOf(it.from, it.to) }.toSet()
        val related = labels.flatMap { listOf(it.from, it.to) }.toSet()
        val visible = linkedSetOf<PersonId>()
        val hidden = mutableListOf<HiddenPerson>()
        for (person in revision.persons.sortedBy { it.id.value }) {
            val count = appearances[person.id]?.size ?: 0
            val hasFormalName = person.bindings.any { it.kind == NameKind.FORMAL }
            val keep = isVisible(person.id, appearances[person.id].orEmpty(), query, person.id in hardPersons && hasFormalName)
            when {
                keep -> {
                    visible += person.id
                }

                chapterFocus != null && (chapterFocus.mode == ChapterMode.SINGLE || count == 0) -> {
                    continue
                }

                count > 0 || person.id in related -> {
                    hidden += HiddenPerson(person.id, person.displayName, count, HideReason.BELOW_MIN_APPEARANCE)
                }
            }
        }
        return visible to hidden
    }

    /** 人物是否可见：章节范围先限定出场者，再按阈值、正式姓名硬关系和人物聚焦例外过滤。 */
    private fun isVisible(
        person: PersonId,
        chapters: Set<Int>,
        query: GraphQuery,
        hard: Boolean,
    ): Boolean {
        val chapterFocus = query.chapterFocus
        return when {
            chapterFocus?.mode == ChapterMode.SINGLE -> chapterFocus.to in chapters
            chapterFocus != null && chapters.isEmpty() -> false
            person == query.focus -> true
            else -> chapters.size >= query.minAppearance || hard
        }
    }

    /**
     * 组装边并折叠软标签：同一人物对（不分方向）已有硬 / 中标签时，软标签进入 folded，不删除。
     * 折叠标签挂在自己所在有序人物对的边上；该方向没有可见标签时挂到该人物对的第一条强边。
     */
    private fun buildEdges(
        shown: List<RelationLabel>,
        timelines: Map<Pair2, List<TimelinePoint>>,
        focusChapter: Int?,
    ): List<GraphEdge> {
        val strongPairs = shown.filter { it.hardness.strong }.map { unordered(it.from to it.to) }.toSet()
        val (folded, visible) = shown.partition { it.hardness == Hardness.SOFT && unordered(it.from to it.to) in strongPairs }
        val visibleByPair = visible.groupBy { it.from to it.to }
        val foldedByPair =
            folded.groupBy { label ->
                val own = label.from to label.to
                if (own in visibleByPair) own else visibleByPair.keys.filter { unordered(it) == unordered(own) }.minWith(pairOrder)
            }
        return (visibleByPair.keys + foldedByPair.keys).sortedWith(pairOrder).map { pair ->
            val rawTimeline = timelines[unordered(pair)].orEmpty()
            val visibleLabels = visibleByPair[pair].orEmpty()
            val foldedLabels = foldedByPair[pair].orEmpty()
            val edgeKeys = (visibleLabels + foldedLabels).flatMapTo(mutableSetOf()) { it.matchingKeys }
            val edgeTimeline = rawTimeline.filter { pt -> edgeKeys.any { pt.matches(it) } }
            val decoratedVisible = visibleLabels.map { decorateLabel(it, edgeTimeline, focusChapter) }.sortedWith(labelOrder)
            val decoratedFolded = foldedLabels.map { decorateLabel(it, edgeTimeline, focusChapter) }.sortedWith(labelOrder)
            GraphEdge(
                first = pair.first,
                second = pair.second,
                labels = decoratedVisible,
                folded = decoratedFolded,
                timeline = edgeTimeline,
                latestChange = edgeLatestChange(decoratedVisible, edgeTimeline),
            )
        }
    }

    /** 按规范关系键匹配标签对应的最新演化状态与单章聚焦状态，不跨方向串态。 */
    private fun decorateLabel(
        label: RelationLabel,
        edgeTimeline: List<TimelinePoint>,
        focusChapter: Int?,
    ): RelationLabel {
        val points = edgeTimeline.filter { pt -> label.matchingKeys.any { pt.matches(it) } }
        return label.copy(
            latestChange = points.lastOrNull()?.change,
            focusChange = focusChapter?.let { ch -> points.lastOrNull { it.chapterOrder == ch }?.change },
        )
    }

    /** 仅基于当前可见标签计算边演化状态：只有所有可见标签均已终止时整条边才视作终止。 */
    private fun edgeLatestChange(
        visibleLabels: List<RelationLabel>,
        edgeTimeline: List<TimelinePoint>,
    ): RelationChange? {
        if (visibleLabels.isEmpty()) return null
        if (visibleLabels.all { it.latestChange == RelationChange.END }) return RelationChange.END
        val visibleKeys = visibleLabels.flatMapTo(mutableSetOf()) { it.matchingKeys }
        val visiblePoints = edgeTimeline.filter { pt -> visibleKeys.any { pt.matches(it) } }
        return visiblePoints.lastOrNull { it.change != RelationChange.END }?.change ?: visiblePoints.lastOrNull()?.change
    }

    /** 无序人物对（按 ID 排序归一）。 */
    private fun unordered(pair: Pair2): Pair2 = if (pair.first.value <= pair.second.value) pair else pair.second to pair.first

    /** 由人物与分区方案生成节点；[chapters] 为（按聚焦范围裁剪后的）出场章节阅读序号，升序。 */
    private fun nodeOf(
        revision: AnalysisRevision,
        person: Person,
        chapters: List<Int>,
        plan: PartitionPlan,
    ): GraphNode {
        val placement = plan.placements[person.id]
        val blockIds = plan.blocks.map { it.id }.toSet()
        return GraphNode(
            person = person.id,
            name = person.displayName,
            aliases = person.aliases,
            gender = person.gender,
            importance = person.importance,
            bio = person.profile.orEmpty(),
            appearanceCount = chapters.size,
            chapters = chapters,
            groups =
                revision.affiliations
                    .groupsOf(person.id)
                    .map { it.id }
                    .filter { it.value in blockIds },
            partition = placement?.blockId,
            placementInferred = placement?.inferred ?: false,
            commonName = person.commonName,
        )
    }

    /** 统计未决与否定的记录数；这些记录不进图。 */
    private fun withheldOf(revision: AnalysisRevision): WithheldCounts {
        val verdicts = revision.occurrences.map { it.assessment.verdict }
        return WithheldCounts(
            undetermined = verdicts.count { it is SemanticVerdict.Undetermined },
            refuted = verdicts.count { it == SemanticVerdict.Refuted },
        )
    }
}
