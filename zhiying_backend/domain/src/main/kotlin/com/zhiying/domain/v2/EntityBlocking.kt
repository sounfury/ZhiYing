// V2 多信号实体召回：用纯代码结合字面重叠与共享强关系槽位构造候选簇，不依赖读章早绑，支持无字符重叠的跨章同人合并。
package com.zhiying.domain.v2

import com.zhiying.domain.identity.Gender
import com.zhiying.domain.relations.BuiltInRelationTypes
import com.zhiying.domain.relations.Orientation
import com.zhiying.domain.relations.RelationTypeId

/** 实体分簇结果：[resolved] 为无需调用模型即可确定的单人/一致组，[ambiguous] 交给阶段 2 批量裁决。 */
data class BlockingResult(
    val resolved: List<List<LocalEntity>>,
    val ambiguous: List<EntityCluster>,
)

/** 纯代码多信号召回器。 */
object EntityBlocking {
    private val NOISE = Regex("[\\s\\-—_·・•.,，。.!！?？:：;；()（）\\[\\]【】'\"“”‘’/\\\\]+")
    private val SEGMENT_SEP = Regex("[·・•\\s]+")
    private val SPOUSE_TYPE = RelationTypeId("spouse_of")
    private val PARENT_TYPE = RelationTypeId("parent_of")
    private val GENERIC_APPELLATIONS =
        setOf(
            "先生",
            "夫人",
            "太太",
            "小姐",
            "女士",
            "老爷",
            "少爷",
            "少奶奶",
            "老太太",
            "老先生",
            "老头",
            "老头子",
            "老人",
            "老妇",
            "老太婆",
            "青年",
            "少年",
            "姑娘",
            "女孩",
            "男孩",
            "女人",
            "男人",
            "孩子",
            "婴儿",
            "父亲",
            "母亲",
            "爸爸",
            "妈妈",
            "儿子",
            "女儿",
            "哥哥",
            "弟弟",
            "姐姐",
            "妹妹",
            "兄长",
            "妻子",
            "丈夫",
            "配偶",
            "未婚妻",
            "未婚夫",
            "祖父",
            "祖母",
            "爷爷",
            "奶奶",
            "叔叔",
            "伯父",
            "舅舅",
            "姑姑",
            "姨妈",
            "外甥",
            "侄子",
            "岳父",
            "岳母",
            "女婿",
            "儿媳",
            "亲戚",
            "神父",
            "神甫",
            "长老",
            "修士",
            "修道士",
            "修士长",
            "修道院长",
            "院长",
            "主教",
            "司祭",
            "教士",
            "僧侣",
            "上帝",
            "基督",
            "耶稣",
            "魔鬼",
            "圣母",
            "大夫",
            "医生",
            "律师",
            "辩护人",
            "检察官",
            "法官",
            "预审官",
            "审判长",
            "警官",
            "警察",
            "局长",
            "省长",
            "县长",
            "市长",
            "官吏",
            "公务员",
            "书吏",
            "秘书",
            "上尉",
            "中校",
            "上校",
            "少校",
            "将军",
            "中尉",
            "少尉",
            "军官",
            "士兵",
            "卫兵",
            "主人",
            "女主人",
            "仆人",
            "男仆",
            "女仆",
            "佣人",
            "管家",
            "老仆",
            "车夫",
            "马夫",
            "门房",
            "厨子",
            "厨娘",
            "厨师",
            "保姆",
            "奶妈",
            "房东",
            "女房东",
            "老板",
            "老板娘",
            "掌柜",
            "伙计",
            "侍者",
            "店主",
            "商人",
            "地主",
            "农民",
            "农夫",
            "庄稼汉",
            "工人",
            "乞丐",
            "犯人",
            "证人",
            "客人",
            "陌生人",
            "邻居",
            "朋友",
            "熟人",
            "同学",
            "同事",
            "老师",
            "学生",
            "教师",
            "家庭教师",
            "师父",
            "师傅",
            "徒弟",
            "弟子",
        )

    /** 规范化姓名字符串，用于字面与包含召回。 */
    fun normalize(name: String): String = name.replace(NOISE, "").lowercase()

    /**
     * 对全书所有块的局部实体分簇。
     *
     * 三路信号：
     * 1. 正式名/别名完全相等（排除通用称谓词）；
     * 2. 长度 ≥ 2 的正式名/别名存在安全包含关系（多段译名按分段对齐，且跳过已知性别冲突）；
     * 3. 缺少正式名的局部实体与另一实体在近唯一硬关系槽位（配偶、父母）上共享同一锚点。
     */
    fun cluster(observations: List<ChunkObservation>): BlockingResult {
        val entities = observations.flatMap { it.entities }
        if (entities.isEmpty()) return BlockingResult(emptyList(), emptyList())
        val refs = entities.map { it.ref }
        val uf = UnionFind(refs)
        val reasons = linkedMapOf<String, MutableSet<String>>()

        fun link(
            a: String,
            b: String,
            reason: String,
        ) {
            if (a == b) return
            uf.union(a, b)
            reasons.getOrPut(a) { linkedSetOf() } += reason
            reasons.getOrPut(b) { linkedSetOf() } += reason
        }
        linkByNames(entities, ::link)
        linkByRelationalSlots(entities, observations.flatMap { it.relations }, ::link)
        val grouped = entities.groupBy { uf.find(it.ref) }.values.toList()
        val resolved = mutableListOf<List<LocalEntity>>()
        val ambiguous = mutableListOf<EntityCluster>()
        grouped.forEachIndexed { idx, members ->
            if (isTrivial(members)) {
                resolved += members
            } else {
                val clusterReasons = members.flatMapTo(linkedSetOf()) { reasons[it.ref].orEmpty() }
                ambiguous += EntityCluster("C${idx + 1}", members, clusterReasons)
            }
        }
        return BlockingResult(resolved, ambiguous)
    }

    /** 只有单个实体，或者所有实体共享唯一相同正式名、未在同块出现、无已知性别冲突且无其他冲突名称时，可直接确定无需调模型。 */
    private fun isTrivial(members: List<LocalEntity>): Boolean {
        if (members.size == 1) return true
        val chunkIds = members.map { it.ref.substringBefore(':') }
        if (chunkIds.size != chunkIds.toSet().size) return false
        val knownGenders = members.map { it.gender }.filterTo(mutableSetOf()) { it != Gender.UNKNOWN }
        if (knownGenders.size > 1) return false
        val formals =
            members.mapNotNull { e ->
                e.names
                    .firstOrNull { it.kind == LocalNameKind.FORMAL }
                    ?.name
                    ?.let(::normalize)
            }
        if (formals.size != members.size || formals.toSet().size != 1) return false
        val allStable = members.flatMap { it.stableNames }.map { normalize(it.name) }.toSet()
        return allStable.size == 1
    }

    private fun linkByNames(
        entities: List<LocalEntity>,
        link: (String, String, String) -> Unit,
    ) {
        linkExactNames(entities, link)
        linkContainedNames(entities, link)
    }

    private fun linkExactNames(
        entities: List<LocalEntity>,
        link: (String, String, String) -> Unit,
    ) {
        val byExact = linkedMapOf<String, MutableList<LocalEntity>>()
        for (e in entities) {
            exactBlockingNames(e).forEach { (_, norm) ->
                byExact.getOrPut(norm) { mutableListOf() } += e
            }
        }
        for ((name, group) in byExact) {
            for (i in 1 until group.size) link(group[0].ref, group[i].ref, "同名:$name")
        }
    }

    private fun linkContainedNames(
        entities: List<LocalEntity>,
        link: (String, String, String) -> Unit,
    ) {
        val indexed =
            entities.mapNotNull { e ->
                val names = formalAliasNames(e).filter { it.second.length >= 2 }
                if (names.isEmpty()) null else e to names
            }
        for (i in indexed.indices) {
            val (a, namesA) = indexed[i]
            for (j in i + 1 until indexed.size) {
                val (b, namesB) = indexed[j]
                if (genderConflict(a, b)) continue
                if (hasSafeContainment(namesA, namesB)) link(a.ref, b.ref, "包含称呼")
            }
        }
    }

    private fun hasSafeContainment(
        a: List<Pair<String, String>>,
        b: List<Pair<String, String>>,
    ): Boolean = a.any { (ra, na) -> b.any { (rb, nb) -> matchesContained(ra, na, rb, nb) } }

    /** 多段译名（含 · 或空格）按完整段对齐，避免单名误命中他人父称；无分隔中文名沿用子串包含。 */
    private fun matchesContained(
        rawA: String,
        normA: String,
        rawB: String,
        normB: String,
    ): Boolean {
        if (normA == normB) return false
        if (!SEGMENT_SEP.containsMatchIn(rawA) && !SEGMENT_SEP.containsMatchIn(rawB)) {
            return normA in normB || normB in normA
        }
        val segA = SEGMENT_SEP.split(rawA).map(::normalize).filter(String::isNotEmpty)
        val segB = SEGMENT_SEP.split(rawB).map(::normalize).filter(String::isNotEmpty)
        val (short, long) =
            when {
                segA.size < segB.size -> segA to segB
                segB.size < segA.size -> segB to segA
                else -> return false
            }
        val first = short.first()
        val aligned = first == long.first() || (short.size == 1 && first == long.last())
        return aligned && short.all { it in long }
    }

    /** 精确同名召回：允许正式名、别名及非泛称、长度 ≥ 2 的稳定称呼（如「王掌柜」）。 */
    private fun exactBlockingNames(entity: LocalEntity): List<Pair<String, String>> =
        entity.names
            .asSequence()
            .filter { it.kind != LocalNameKind.CONTEXT }
            .map { Triple(it.kind, it.name.trim(), normalize(it.name)) }
            .filter { (kind, _, norm) ->
                norm.isNotEmpty() && !isGenericName(norm) && (kind != LocalNameKind.APPELLATION || norm.length >= 2)
            }.map { (_, raw, norm) -> raw to norm }
            .distinctBy { it.second }
            .toList()

    /** 子串包含与槽位锚点召回：仅取正式名与别名，剔除无名称谓与「某人的XX」泛称。 */
    private fun formalAliasNames(entity: LocalEntity): List<Pair<String, String>> =
        entity.names
            .asSequence()
            .filter { it.kind == LocalNameKind.FORMAL || it.kind == LocalNameKind.ALIAS }
            .map { it.name.trim() to normalize(it.name) }
            .filter { (_, norm) -> norm.isNotEmpty() && !isGenericName(norm) }
            .distinctBy { it.second }
            .toList()

    internal fun isGenericName(norm: String): Boolean = norm in GENERIC_APPELLATIONS || '的' in norm

    private fun genderConflict(
        a: LocalEntity,
        b: LocalEntity,
    ): Boolean = a.gender != Gender.UNKNOWN && b.gender != Gender.UNKNOWN && a.gender != b.gender

    /** 无正式名或仅称谓的实体，仅在近唯一硬关系槽位（配偶、按性别区分的父母）上与同类实体连边。 */
    private fun linkByRelationalSlots(
        entities: List<LocalEntity>,
        relations: List<LocalRelation>,
        link: (String, String, String) -> Unit,
    ) {
        val buckets = collectUniqueSlotBuckets(entities.associateBy { it.ref }, relations)
        for ((slot, members) in buckets) {
            val distinct = members.distinctBy { it.ref }
            if (distinct.size < 2 || distinct.none { !it.hasFormalName }) continue
            for (i in 1 until distinct.size) {
                if (!genderConflict(distinct[0], distinct[i])) link(distinct[0].ref, distinct[i].ref, "关系槽位:$slot")
            }
        }
    }

    private fun collectUniqueSlotBuckets(
        byRef: Map<String, LocalEntity>,
        relations: List<LocalRelation>,
    ): Map<String, List<LocalEntity>> {
        val library = BuiltInRelationTypes.library()
        val buckets = linkedMapOf<String, MutableList<LocalEntity>>()
        for (rel in relations) {
            val match = if (rel.verdict == LocalVerdict.REFUTED) null else library.match(rel.term)
            if (match == null) continue
            val (source, target) = slotParticipants(byRef, rel, match.orientation) ?: continue
            when (match.type.id) {
                SPOUSE_TYPE -> {
                    recordSlot(buckets, "spouse", source, target)
                    recordSlot(buckets, "spouse", target, source)
                }

                PARENT_TYPE -> recordSlot(buckets, "parent:${source.gender.name}", source, target)
            }
        }
        return buckets
    }

    /** 槽位两端均须在本批实体中，按称谓方向还原规范主语和宾语。 */
    private fun slotParticipants(
        byRef: Map<String, LocalEntity>,
        relation: LocalRelation,
        orientation: Orientation,
    ): Pair<LocalEntity, LocalEntity>? {
        val person = byRef[relation.personRef] ?: return null
        val other = byRef[relation.ofRef] ?: return null
        return if (orientation == Orientation.REVERSED) other to person else person to other
    }

    private fun recordSlot(
        buckets: MutableMap<String, MutableList<LocalEntity>>,
        prefix: String,
        target: LocalEntity,
        anchor: LocalEntity,
    ) {
        for ((_, norm) in formalAliasNames(anchor)) {
            if (norm.length >= 2) buckets.getOrPut("$prefix:$norm") { mutableListOf() } += target
        }
    }
}

private class UnionFind(
    keys: List<String>,
) {
    private val parent = keys.associateWithTo(linkedMapOf()) { it }

    fun find(x: String): String {
        var root = x
        while (parent[root] != root) root = parent.getValue(root)
        var cur = x
        while (parent[cur] != root) {
            val next = parent.getValue(cur)
            parent[cur] = root
            cur = next
        }
        return root
    }

    fun union(
        a: String,
        b: String,
    ) {
        val ra = find(a)
        val rb = find(b)
        if (ra != rb) parent[rb] = ra
    }
}
