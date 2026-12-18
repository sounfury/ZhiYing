// V2 领域模型：无状态块观察、关系演化状态、多信号候选簇、时间线与结果汇总类型。
package com.zhiying.domain.v2

import com.zhiying.domain.identity.Gender
import com.zhiying.domain.identity.PersonId
import com.zhiying.domain.library.ChapterId
import com.zhiying.domain.library.TextSpan
import com.zhiying.domain.relations.RelationKey

/** 局部名称种类：区分正式名、别名、无名稳定称呼与仅限当前语境的泛称。 */
enum class LocalNameKind { FORMAL, ALIAS, APPELLATION, CONTEXT }

/** 局部人物的一条称呼。 */
data class LocalName(val name: String, val kind: LocalNameKind)

/** 阶段 1 抽取到的单块局部人物，不提前绑定全书 ID。 */
data class LocalEntity(
    val ref: String,
    val localId: String,
    val chapterId: ChapterId,
    val chapterOrder: Int,
    val names: List<LocalName>,
    val gender: Gender = Gender.UNKNOWN,
    val role: String? = null,
) {
    /** 除纯语境泛称之外的可用于全书识别的名称。 */
    val stableNames: List<LocalName> get() = names.filter { it.kind != LocalNameKind.CONTEXT }

    /** 是否拥有正式姓名。 */
    val hasFormalName: Boolean get() = names.any { it.kind == LocalNameKind.FORMAL }

    /** 用于展示和调试的首选名。 */
    val label: String get() = (stableNames.firstOrNull() ?: names.first()).name
}

/** 关系在当前情节中的演化状态。 */
enum class RelationChange { ESTABLISH, ONGOING, CHANGE, END }

/** 关系在当前段落的语义确定度。 */
enum class LocalVerdict { SUPPORTED, UNCERTAIN, REFUTED }

/** 阶段 1 抽取到的一条局部关系观察，直接携带段落还原出的原文区间。 */
data class LocalRelation(
    val id: String,
    val chapterId: ChapterId,
    val chapterOrder: Int,
    val personRef: String,
    val ofRef: String,
    val term: String,
    val directedHint: Boolean? = null,
    val change: RelationChange = RelationChange.ONGOING,
    val verdict: LocalVerdict = LocalVerdict.SUPPORTED,
    val note: String,
    val quotes: List<TextSpan>,
)

/** 阶段 1 抽取到的一条实际交流观察，供无强关系时的规则兜底使用。 */
data class LocalInteraction(
    val chapterId: ChapterId,
    val chapterOrder: Int,
    val personARef: String,
    val personBRef: String,
    val note: String,
    val quotes: List<TextSpan>,
)

/** 单个阅读块的完整抽取产出。 */
data class ChunkObservation(
    val chunkId: String,
    val chapterId: ChapterId,
    val chapterOrder: Int,
    val entities: List<LocalEntity>,
    val relations: List<LocalRelation>,
    val interactions: List<LocalInteraction>,
    val summary: String,
)

/** 阶段 2 召回的一组候选实体簇；簇内实体可能属于同一个人，也可能只是共享姓氏或关系槽位。 */
data class EntityCluster(
    val id: String,
    val entities: List<LocalEntity>,
    val reasons: Set<String>,
)

/** 阶段 2 产出的单个已归并人物分组。 */
data class ResolvedGroup(
    val memberRefs: Set<String>,
    val formalName: String?,
    val aliases: List<String>,
    val gender: Gender,
    val profile: String?,
)

/** 一对正式人物按章节演化的单条时间线节点；[first]/[second] 保留规范关系键端点，区分相反方向的有向关系。 */
data class TimelinePoint(
    val chapterOrder: Int,
    val typeId: String,
    val typeName: String,
    val term: String,
    val change: RelationChange,
    val note: String,
    val first: PersonId? = null,
    val second: PersonId? = null,
) {
    /** 判断时间线节点是否属于指定规范关系键；无端点信息的旧节点退化按类型匹配。 */
    fun matches(key: RelationKey): Boolean =
        typeId == key.type.value && (first == null || second == null || (first == key.first && second == key.second))
}

/** 一对正式人物的关系演化弧线：按章节顺序记录确立、持续、转折与终止。 */
data class RelationArc(
    val personA: PersonId,
    val personB: PersonId,
    val points: List<TimelinePoint>,
) {
    /** 最新章节记录的演化状态。 */
    val latestChange: RelationChange get() = points.last().change
}
