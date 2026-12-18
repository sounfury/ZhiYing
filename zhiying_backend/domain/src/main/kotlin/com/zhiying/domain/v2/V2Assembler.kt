// V2 关系装配与演化时间线：把局部关系映射到正式人物、应用内置与归并类型、纯规则软兜底并构建可评测的 AnalysisRevision。
package com.zhiying.domain.v2

import com.zhiying.domain.affiliations.Affiliations
import com.zhiying.domain.identity.Gender
import com.zhiying.domain.identity.Importance
import com.zhiying.domain.identity.NameBinding
import com.zhiying.domain.identity.NameKind
import com.zhiying.domain.identity.Person
import com.zhiying.domain.identity.PersonId
import com.zhiying.domain.library.BookId
import com.zhiying.domain.library.Chapter
import com.zhiying.domain.library.ChapterId
import com.zhiying.domain.library.EvidenceId
import com.zhiying.domain.library.EvidenceRef
import com.zhiying.domain.relations.AssessmentSource
import com.zhiying.domain.relations.BuiltInRelationTypes
import com.zhiying.domain.relations.CandidateId
import com.zhiying.domain.relations.Direction
import com.zhiying.domain.relations.Hardness
import com.zhiying.domain.relations.OccurrenceId
import com.zhiying.domain.relations.Orientation
import com.zhiying.domain.relations.PersonPair
import com.zhiying.domain.relations.RelationAssessment
import com.zhiying.domain.relations.RelationKey
import com.zhiying.domain.relations.RelationOccurrence
import com.zhiying.domain.relations.RelationType
import com.zhiying.domain.relations.RelationTypeId
import com.zhiying.domain.relations.RelationTypeLibrary
import com.zhiying.domain.relations.SemanticVerdict
import com.zhiying.domain.relations.TypeOrigin
import com.zhiying.domain.relations.UndeterminedReason
import com.zhiying.domain.relations.termGenderConflict
import com.zhiying.domain.revision.AnalysisRevision
import com.zhiying.domain.revision.RevisionId
import java.util.UUID

/** 阶段 3 对未知称谓的归并结论：映射到内置类型，或登记为本书新类型。 */
sealed interface TermMapping {
    data class BuiltIn(
        val typeId: String,
        val reversed: Boolean = false,
    ) : TermMapping

    data class BookType(
        val name: String,
        val definition: String,
        val hardness: Hardness,
        val direction: Direction,
    ) : TermMapping

    data object Drop : TermMapping
}

/** 阶段 3 汇总后的结果，含可评测的 AnalysisRevision 与按对整理的演化时间线。 */
data class V2AssemblyResult(
    val revision: AnalysisRevision,
    val timelines: List<RelationArc>,
    val selfLoopsDropped: Int,
)

/** 纯计算装配器：从阶段 1~3 的确定性结果构造一致的 AnalysisRevision。 */
object V2Assembler {
    private data class CandidatePerson(
        val group: ResolvedGroup,
        val members: List<LocalEntity>,
        val gender: Gender,
        val profile: String?,
        val formalKey: String?,
        val stableKeys: Set<String>,
    )

    /** 从阶段 2 归并组构建正式人物列表、局部实体映射与出场章节；纯语境泛称绝不单独入册，重跑时优先复用上一版可信 ID。 */
    fun buildPersons(
        groups: List<ResolvedGroup>,
        entitiesByRef: Map<String, LocalEntity>,
        previousPersons: List<Person> = emptyList(),
    ): Triple<List<Person>, Map<String, PersonId>, Map<PersonId, Set<ChapterId>>> {
        val candidates = groups.mapNotNull { toCandidate(it, entitiesByRef) }
        val assignedIds = assignPersonIds(candidates, previousPersons)
        val persons = mutableListOf<Person>()
        val refToPerson = linkedMapOf<String, PersonId>()
        val appearances = linkedMapOf<PersonId, MutableSet<ChapterId>>()
        candidates.forEachIndexed { idx, cand ->
            val personId = assignedIds[idx]
            val bindings = buildBindings(personId, cand.group, cand.members)
            if (bindings.isEmpty()) return@forEachIndexed
            persons += Person(personId, bindings, cand.profile, cand.gender)
            val chapters = appearances.getOrPut(personId) { linkedSetOf() }
            for (m in cand.members) {
                refToPerson[m.ref] = personId
                chapters += m.chapterId
            }
        }
        return Triple(persons, refToPerson, appearances)
    }

    /** 装配关系记录、纯规则软兜底、确定性重要度、有向演化时间线与最终版本。 */
    fun assemble(
        bookId: BookId,
        chapters: List<Chapter>,
        persons: List<Person>,
        refToPerson: Map<String, PersonId>,
        appearances: Map<PersonId, Set<ChapterId>>,
        observations: List<ChunkObservation>,
        termMappings: Map<String, TermMapping>,
        verdictOverrides: Map<String, Pair<LocalVerdict, String>>,
        affiliations: Affiliations,
    ): V2AssemblyResult {
        val library = registerBookTypes(BuiltInRelationTypes.library(), termMappings)
        val genderById = persons.associate { it.id to it.gender }
        val mapped = mapRelations(observations, refToPerson, genderById, library, termMappings, verdictOverrides)
        val softAdded = buildRuleSoftFallbacks(observations, refToPerson, mapped.strongHistory, library)
        val deduped = dedupeOccurrences(mapped.occurrences + softAdded)
        val rankedPersons = assignImportance(persons, appearances, deduped, library, chapters.size)
        val chapterOrder = chapters.associate { it.id to it.order }
        val timelines =
            mapped.timelines.entries.map { (pair, points) ->
                RelationArc(pair.first, pair.second, points.sortedBy { it.chapterOrder })
            }
        val revision =
            AnalysisRevision(
                id = RevisionId("v2-${UUID.randomUUID()}"),
                bookId = bookId,
                analyzedChapters = chapters.mapTo(linkedSetOf()) { it.id },
                persons = rankedPersons,
                types = library,
                occurrences = deduped,
                affiliations = affiliations,
                appearances = appearances,
                chapterOrder = chapterOrder,
                timelines = timelines,
                localPersonRefs = refToPerson,
            )
        return V2AssemblyResult(revision, timelines, mapped.selfLoops)
    }

    private fun toCandidate(
        group: ResolvedGroup,
        entitiesByRef: Map<String, LocalEntity>,
    ): CandidatePerson? {
        val members = group.memberRefs.mapNotNull { entitiesByRef[it] }.sortedBy { it.chapterOrder }
        if (members.isEmpty() || members.none { it.stableNames.isNotEmpty() }) return null
        val gender =
            if (group.gender != Gender.UNKNOWN) {
                group.gender
            } else {
                members.firstNotNullOfOrNull { m -> m.gender.takeIf { it != Gender.UNKNOWN } } ?: Gender.UNKNOWN
            }
        val profile =
            group.profile?.takeIf { it.isNotBlank() }
                ?: members.firstNotNullOfOrNull { it.role?.takeIf { r -> r.isNotBlank() } }
        val contextOnly = contextOnlyNormalized(members)
        val formal =
            group.formalName?.trim()?.takeIf { it.isNotEmpty() && EntityBlocking.normalize(it) !in contextOnly }
                ?: members.firstNotNullOf { it.stableNames.firstOrNull()?.name }
        val stableKeys =
            buildSet {
                add(EntityBlocking.normalize(formal))
                members.flatMap { it.stableNames }.forEach { add(EntityBlocking.normalize(it.name)) }
                group.aliases
                    .map { EntityBlocking.normalize(it) }
                    .filter { it.isNotEmpty() && it !in contextOnly }
                    .forEach { add(it) }
            }.filterTo(linkedSetOf()) { it.isNotEmpty() }
        return CandidatePerson(group, members, gender, profile, EntityBlocking.normalize(formal).ifEmpty { null }, stableKeys)
    }

    /** 优先按正式名、再按稳定别名交集复用上一版无冲突 ID；新人物分配永不撞车的随机后缀 ID。 */
    private fun assignPersonIds(
        candidates: List<CandidatePerson>,
        previousPersons: List<Person>,
    ): List<PersonId> {
        val assigned = arrayOfNulls<PersonId>(candidates.size)
        val usedPrev = mutableSetOf<PersonId>()
        matchByDisplayName(candidates, previousPersons, assigned, usedPrev)
        matchByStableOverlap(candidates, previousPersons, assigned, usedPrev)
        return assigned.map { it ?: PersonId("v2p-${UUID.randomUUID().toString().replace("-", "").take(ID_HEX_LENGTH)}") }
    }

    private fun matchByDisplayName(
        candidates: List<CandidatePerson>,
        previousPersons: List<Person>,
        assigned: Array<PersonId?>,
        usedPrev: MutableSet<PersonId>,
    ) {
        val prevByDisplay = previousPersons.groupBy { EntityBlocking.normalize(it.displayName) }
        val candByFormal = candidates.withIndex().groupBy { it.value.formalKey }
        for ((idx, cand) in candidates.withIndex()) {
            val key = cand.formalKey ?: continue
            if (candByFormal[key].orEmpty().size != 1) continue
            val matches = prevByDisplay[key].orEmpty().filter { it.id !in usedPrev && gendersCompatible(it.gender, cand.gender) }
            if (matches.size == 1) {
                assigned[idx] = matches.single().id
                usedPrev += matches.single().id
            }
        }
    }

    private fun matchByStableOverlap(
        candidates: List<CandidatePerson>,
        previousPersons: List<Person>,
        assigned: Array<PersonId?>,
        usedPrev: MutableSet<PersonId>,
    ) {
        val prevKeys = previousPersons.associateWith { p -> p.names.mapTo(linkedSetOf()) { EntityBlocking.normalize(it) } }
        for ((idx, cand) in candidates.withIndex()) {
            if (assigned[idx] != null || cand.stableKeys.isEmpty()) continue
            val matched = uniqueOverlapMatch(cand, previousPersons, prevKeys, usedPrev) ?: continue
            assigned[idx] = matched.id
            usedPrev += matched.id
        }
    }

    private fun uniqueOverlapMatch(
        cand: CandidatePerson,
        previousPersons: List<Person>,
        prevKeys: Map<Person, Set<String>>,
        usedPrev: Set<PersonId>,
    ): Person? {
        val scored =
            previousPersons
                .mapNotNull { prev ->
                    if (prev.id in usedPrev || !gendersCompatible(prev.gender, cand.gender)) return@mapNotNull null
                    val overlap = prevKeys.getValue(prev).intersect(cand.stableKeys).size
                    if (overlap == 0) null else prev to overlap
                }.sortedByDescending { it.second }
        val best = scored.firstOrNull() ?: return null
        return best.first.takeIf { scored.size == 1 || best.second > scored[1].second }
    }

    private fun gendersCompatible(
        a: Gender,
        b: Gender,
    ): Boolean = a == Gender.UNKNOWN || b == Gender.UNKNOWN || a == b

    private data class StrongHistory(
        val earliestAdmittedOrder: Map<PersonPair, Int>,
        val undeterminedPairs: Set<PersonPair>,
    )

    private data class MappedRelations(
        val occurrences: List<RelationOccurrence>,
        val strongHistory: StrongHistory,
        val timelines: Map<PersonPair, List<TimelinePoint>>,
        val selfLoops: Int,
    )

    private data class SingleMapped(
        val occurrence: RelationOccurrence,
        val pair: PersonPair,
        val strong: Boolean,
        val chapterOrder: Int,
        val point: TimelinePoint,
    )

    private fun mapRelations(
        observations: List<ChunkObservation>,
        refToPerson: Map<String, PersonId>,
        genderById: Map<PersonId, Gender>,
        library: RelationTypeLibrary,
        termMappings: Map<String, TermMapping>,
        verdictOverrides: Map<String, Pair<LocalVerdict, String>>,
    ): MappedRelations {
        val state = RelationMapState()
        for (rel in observations.flatMap { it.relations }) {
            val p = refToPerson[rel.personRef] ?: continue
            val o = refToPerson[rel.ofRef] ?: continue
            if (p == o) {
                state.selfLoops++
                continue
            }
            val single = mapOneRelation(rel, p to o, genderById, library, termMappings, verdictOverrides) ?: continue
            state.record(single)
        }
        return state.toResult()
    }

    private class RelationMapState {
        val occurrences = mutableListOf<RelationOccurrence>()
        val timelineBuckets = linkedMapOf<PersonPair, MutableList<TimelinePoint>>()
        val earliestStrong = mutableMapOf<PersonPair, Int>()
        val undeterminedStrong = mutableSetOf<PersonPair>()
        var selfLoops = 0

        fun record(single: SingleMapped) {
            occurrences += single.occurrence
            if (single.occurrence.admitted) {
                if (single.strong) earliestStrong.merge(single.pair, single.chapterOrder, ::minOf)
                timelineBuckets.getOrPut(single.pair) { mutableListOf() } += single.point
            } else if (single.strong && single.occurrence.assessment.verdict is SemanticVerdict.Undetermined) {
                undeterminedStrong += single.pair
            }
        }

        fun toResult() = MappedRelations(occurrences, StrongHistory(earliestStrong, undeterminedStrong), timelineBuckets, selfLoops)
    }

    private fun mapOneRelation(
        rel: LocalRelation,
        ends: Pair<PersonId, PersonId>,
        genderById: Map<PersonId, Gender>,
        library: RelationTypeLibrary,
        termMappings: Map<String, TermMapping>,
        verdictOverrides: Map<String, Pair<LocalVerdict, String>>,
    ): SingleMapped? {
        val (type, reversed) = resolveType(rel.term, library, termMappings) ?: return null
        val source = if (reversed) ends.second else ends.first
        val target = if (reversed) ends.first else ends.second
        val key = type.keyFor(source, target) ?: return null
        val conflict = type.termGenderConflict(key, rel.term) { genderById[it] ?: Gender.UNKNOWN }
        val (verdict, note) =
            if (conflict != null) {
                LocalVerdict.REFUTED to conflict
            } else {
                verdictOverrides[rel.id] ?: (rel.verdict to rel.note)
            }
        val occ = toOccurrence(rel, key, verdict, note)
        val point = TimelinePoint(rel.chapterOrder, type.id.value, type.name, rel.term, rel.change, note, key.first, key.second)
        return SingleMapped(occ, PersonPair.of(source, target), type.hardness.strong, rel.chapterOrder, point)
    }

    private fun contextOnlyNormalized(members: List<LocalEntity>): Set<String> {
        val stable = members.flatMap { it.stableNames }.mapTo(mutableSetOf()) { EntityBlocking.normalize(it.name) }
        val context =
            members
                .flatMap { it.names }
                .filter { it.kind == LocalNameKind.CONTEXT }
                .mapTo(mutableSetOf()) { EntityBlocking.normalize(it.name) }
        return context - stable
    }

    private fun buildBindings(
        personId: PersonId,
        group: ResolvedGroup,
        members: List<LocalEntity>,
    ): List<NameBinding> {
        val result = mutableListOf<NameBinding>()
        val seen = mutableSetOf<String>()
        val firstChapter = members.first().chapterId
        val contextOnly = contextOnlyNormalized(members)

        fun add(
            raw: String,
            kind: NameKind,
            chapterId: ChapterId,
            basis: String,
        ) {
            val name = raw.trim()
            if (name.isEmpty() || EntityBlocking.normalize(name) in contextOnly || !seen.add("$kind:$name")) return
            result += NameBinding(name, personId, kind, chapterId, basis.ifBlank { "正文提及" })
        }
        addGroupFormal(group, members, firstChapter, ::add)
        addMemberBindings(members, ::add)
        group.aliases.forEach { add(it, NameKind.ALIAS, firstChapter, "阶段2归并别名") }
        ensurePrimaryBinding(result, personId, members, firstChapter)
        return result
    }

    private fun addGroupFormal(
        group: ResolvedGroup,
        members: List<LocalEntity>,
        firstChapter: ChapterId,
        add: (String, NameKind, ChapterId, String) -> Unit,
    ) {
        val formal = group.formalName?.trim()?.takeIf { it.isNotEmpty() } ?: return
        val src = members.firstOrNull { m -> m.stableNames.any { it.name.trim() == formal } }?.chapterId ?: firstChapter
        val hasFormal = members.any { m -> m.names.any { it.kind == LocalNameKind.FORMAL && it.name.trim() == formal } }
        add(formal, if (hasFormal) NameKind.FORMAL else NameKind.STABLE_APPELLATION, src, "阶段2归并")
    }

    private fun addMemberBindings(
        members: List<LocalEntity>,
        add: (String, NameKind, ChapterId, String) -> Unit,
    ) {
        for (m in members) {
            val basis = m.role?.takeIf { it.isNotBlank() } ?: "第${m.chapterOrder}章提及"
            for (n in m.stableNames) {
                val kind =
                    when (n.kind) {
                        LocalNameKind.FORMAL -> NameKind.FORMAL
                        LocalNameKind.ALIAS -> NameKind.ALIAS
                        LocalNameKind.APPELLATION -> NameKind.STABLE_APPELLATION
                        LocalNameKind.CONTEXT -> continue
                    }
                add(n.name, kind, m.chapterId, basis)
            }
        }
    }

    private fun ensurePrimaryBinding(
        result: MutableList<NameBinding>,
        personId: PersonId,
        members: List<LocalEntity>,
        firstChapter: ChapterId,
    ) {
        if (result.any { it.kind != NameKind.ALIAS }) return
        val fallback =
            result.firstOrNull()?.name
                ?: members.firstNotNullOfOrNull { it.stableNames.firstOrNull()?.name }
                ?: return
        result.add(0, NameBinding(fallback.trim(), personId, NameKind.STABLE_APPELLATION, firstChapter, "正文稳定称呼"))
    }

    private fun registerBookTypes(
        base: RelationTypeLibrary,
        mappings: Map<String, TermMapping>,
    ): RelationTypeLibrary {
        var lib = base
        for (mapping in mappings.values.filterIsInstance<TermMapping.BookType>()) {
            if (lib.match(mapping.name) != null) continue
            val id = RelationTypeId("book:${mapping.name}")
            if (lib[id] != null) continue
            lib =
                lib.register(
                    RelationType(id, mapping.name, mapping.definition, mapping.hardness, mapping.direction, origin = TypeOrigin.BOOK),
                )
        }
        return lib
    }

    private fun resolveType(
        term: String,
        library: RelationTypeLibrary,
        mappings: Map<String, TermMapping>,
    ): Pair<RelationType, Boolean>? {
        val clean = term.trim()
        library.match(clean)?.let { return it.type to (it.orientation == Orientation.REVERSED) }
        library[RelationTypeId(clean)]?.let { return it to false }
        return when (val mapped = mappings[clean]) {
            is TermMapping.BuiltIn -> library[RelationTypeId(mapped.typeId)]?.let { it to mapped.reversed }
            is TermMapping.BookType -> library.match(mapped.name)?.let { it.type to (it.orientation == Orientation.REVERSED) }
            TermMapping.Drop, null -> null
        }
    }

    private fun toOccurrence(
        rel: LocalRelation,
        key: RelationKey,
        verdict: LocalVerdict,
        note: String,
    ): RelationOccurrence {
        val cid = CandidateId("c-${rel.id}")
        val ev = EvidenceRef(EvidenceId("e-${rel.id}"), rel.chapterId, note.ifBlank { rel.term }, rel.quotes)
        val sem =
            when (verdict) {
                LocalVerdict.SUPPORTED -> SemanticVerdict.Supported
                LocalVerdict.REFUTED -> SemanticVerdict.Refuted
                LocalVerdict.UNCERTAIN -> SemanticVerdict.Undetermined(UndeterminedReason.INSUFFICIENT_CONTEXT)
            }
        return RelationOccurrence(
            id = OccurrenceId("o-${rel.id}"),
            key = key,
            chapterId = rel.chapterId,
            candidate = cid,
            evidence = listOf(ev),
            assessment = RelationAssessment(cid, sem, note.ifBlank { rel.term }, AssessmentSource.CHAPTER_READING),
            term = rel.term,
        )
    }

    /** 纯规则软兜底：遵守未决保护、独立有效依据与章节时序，早期相识在后期确立强关系前仍保留。 */
    private fun buildRuleSoftFallbacks(
        observations: List<ChunkObservation>,
        refToPerson: Map<String, PersonId>,
        strongHistory: StrongHistory,
        library: RelationTypeLibrary,
    ): List<RelationOccurrence> {
        val acquaintance = library[RelationTypeId("acquaintance_of")] ?: return emptyList()
        val seen = mutableSetOf<Pair<ChapterId, PersonPair>>()
        return observations.flatMap { it.interactions }.mapIndexedNotNull { idx, interaction ->
            toSoftFallback(idx, interaction, refToPerson, strongHistory, seen, acquaintance)
        }
    }

    private fun toSoftFallback(
        idx: Int,
        interaction: LocalInteraction,
        refToPerson: Map<String, PersonId>,
        strongHistory: StrongHistory,
        seen: MutableSet<Pair<ChapterId, PersonPair>>,
        acquaintance: RelationType,
    ): RelationOccurrence? {
        if (interaction.note.isBlank() || interaction.quotes.isEmpty()) return null
        val a = refToPerson[interaction.personARef] ?: return null
        val b = refToPerson[interaction.personBRef] ?: return null
        if (a == b) return null
        val pair = PersonPair.of(a, b)
        val earliestStrong = strongHistory.earliestAdmittedOrder[pair] ?: Int.MAX_VALUE
        if (pair in strongHistory.undeterminedPairs || earliestStrong <= interaction.chapterOrder) return null
        if (!seen.add(interaction.chapterId to pair)) return null
        val key = acquaintance.keyFor(pair.first, pair.second) ?: return null
        val cid = CandidateId("c-soft-$idx")
        val note = interaction.note.trim()
        val ev = EvidenceRef(EvidenceId("e-soft-$idx"), interaction.chapterId, note, interaction.quotes)
        return RelationOccurrence(
            id = OccurrenceId("o-soft-$idx"),
            key = key,
            chapterId = interaction.chapterId,
            candidate = cid,
            evidence = listOf(ev),
            assessment = RelationAssessment(cid, SemanticVerdict.Supported, note, AssessmentSource.RULE),
            term = "相识",
        )
    }

    /** 同章同一规范关系键去重：优先保留已准入记录，并合并多段原文证据。 */
    private fun dedupeOccurrences(all: List<RelationOccurrence>): List<RelationOccurrence> {
        val grouped = all.groupBy { it.chapterId to it.key }
        return grouped.values.map { list ->
            val primary = list.firstOrNull { it.admitted } ?: list.first()
            val mergedEvidence = list.filter { it.admitted == primary.admitted }.flatMap { it.evidence }.distinctBy { it.note to it.quotes }
            primary.copy(evidence = mergedEvidence.ifEmpty { primary.evidence })
        }
    }

    /** 按出场章数与关系连接度确定性计算重要度，保证前端节点半径和缩放文字优先级生效。 */
    private fun assignImportance(
        persons: List<Person>,
        appearances: Map<PersonId, Set<ChapterId>>,
        occurrences: List<RelationOccurrence>,
        library: RelationTypeLibrary,
        chapterCount: Int,
    ): List<Person> {
        if (persons.isEmpty()) return persons
        val (allNeighbors, strongNeighbors) = collectNeighbors(occurrences, library)
        val protagonistIds = selectProtagonists(persons, appearances, allNeighbors, strongNeighbors, chapterCount)
        return persons.map { p ->
            val appCount = appearances[p.id]?.size ?: 0
            val strongDeg = strongNeighbors[p.id]?.size ?: 0
            val totalDeg = allNeighbors[p.id]?.size ?: 0
            p.copy(importance = importanceTier(p.id in protagonistIds, appCount, strongDeg, totalDeg))
        }
    }

    private fun collectNeighbors(
        occurrences: List<RelationOccurrence>,
        library: RelationTypeLibrary,
    ): Pair<Map<PersonId, Set<PersonId>>, Map<PersonId, Set<PersonId>>> {
        val all = linkedMapOf<PersonId, MutableSet<PersonId>>()
        val strong = linkedMapOf<PersonId, MutableSet<PersonId>>()
        for (occ in occurrences) {
            if (!occ.admitted) continue
            addUndirectedEdge(all, occ.key.first, occ.key.second)
            if (library[occ.key.type]?.hardness?.strong == true) addUndirectedEdge(strong, occ.key.first, occ.key.second)
        }
        return all to strong
    }

    private fun addUndirectedEdge(
        graph: MutableMap<PersonId, MutableSet<PersonId>>,
        a: PersonId,
        b: PersonId,
    ) {
        graph.getOrPut(a) { mutableSetOf() } += b
        graph.getOrPut(b) { mutableSetOf() } += a
    }

    private fun selectProtagonists(
        persons: List<Person>,
        appearances: Map<PersonId, Set<ChapterId>>,
        allNeighbors: Map<PersonId, Set<PersonId>>,
        strongNeighbors: Map<PersonId, Set<PersonId>>,
        chapterCount: Int,
    ): Set<PersonId> {
        val minChapters = if (chapterCount <= 1) 1 else maxOf(2, (chapterCount + 3) / 4)
        val maxCount = ((persons.size * PROTAGONIST_RATIO_PERCENT + 99) / 100).coerceIn(1, MAX_PROTAGONISTS)
        val connected = persons.filter { (allNeighbors[it.id]?.size ?: 0) >= 1 }
        val primary = connected.filter { (appearances[it.id]?.size ?: 0) >= minChapters }
        val pool = primary.ifEmpty { connected.filter { (appearances[it.id]?.size ?: 0) >= minOf(2, chapterCount.coerceAtLeast(1)) } }
        return pool
            .sortedWith(
                compareByDescending<Person> { importanceScore(it.id, appearances, allNeighbors, strongNeighbors) }
                    .thenByDescending { appearances[it.id]?.size ?: 0 }
                    .thenBy { it.id.value },
            ).take(maxCount)
            .mapTo(mutableSetOf()) { it.id }
    }

    private fun importanceTier(
        isProtagonist: Boolean,
        appCount: Int,
        strongDeg: Int,
        totalDeg: Int,
    ): Importance =
        when {
            isProtagonist -> Importance.PROTAGONIST
            appCount >= 2 || strongDeg >= 1 || totalDeg >= 2 -> Importance.SUPPORTING
            else -> Importance.MINOR
        }

    private fun importanceScore(
        id: PersonId,
        appearances: Map<PersonId, Set<ChapterId>>,
        allNeighbors: Map<PersonId, Set<PersonId>>,
        strongNeighbors: Map<PersonId, Set<PersonId>>,
    ): Double =
        (appearances[id]?.size ?: 0) * 2.0 +
            (strongNeighbors[id]?.size ?: 0) * 1.5 +
            (allNeighbors[id]?.size ?: 0) * 0.5

    private const val ID_HEX_LENGTH = 12
    private const val PROTAGONIST_RATIO_PERCENT = 15
    private const val MAX_PROTAGONISTS = 5
}
