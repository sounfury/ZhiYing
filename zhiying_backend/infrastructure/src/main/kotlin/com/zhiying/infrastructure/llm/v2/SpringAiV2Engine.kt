// V2 三阶段基础设施实现：基于 ModelInvoker 执行无工具 JSON 抽取、全局实体归并、关系调和与社区势力命名。
package com.zhiying.infrastructure.llm.v2

import com.zhiying.application.llm.ModelCallControl
import com.zhiying.application.v2.EntityBatchResult
import com.zhiying.application.v2.FactionRequest
import com.zhiying.application.v2.FactionResult
import com.zhiying.application.v2.ReconcileResult
import com.zhiying.application.v2.UncertainRelationSample
import com.zhiying.application.v2.UnknownTermSample
import com.zhiying.application.v2.V2ChunkExtractor
import com.zhiying.application.v2.V2EntityResolver
import com.zhiying.application.v2.V2ExtractOutcome
import com.zhiying.application.v2.V2GraphSynthesizer
import com.zhiying.domain.affiliations.AffiliationGroup
import com.zhiying.domain.affiliations.Affiliations
import com.zhiying.domain.affiliations.GroupId
import com.zhiying.domain.affiliations.Membership
import com.zhiying.domain.identity.Gender
import com.zhiying.domain.identity.PersonId
import com.zhiying.domain.library.EvidenceId
import com.zhiying.domain.library.EvidenceRef
import com.zhiying.domain.relations.Direction
import com.zhiying.domain.relations.Hardness
import com.zhiying.domain.relations.RelationTypeId
import com.zhiying.domain.relations.RelationTypeLibrary
import com.zhiying.domain.v2.ChunkObservation
import com.zhiying.domain.v2.EntityBlocking
import com.zhiying.domain.v2.EntityCluster
import com.zhiying.domain.v2.LocalEntity
import com.zhiying.domain.v2.LocalInteraction
import com.zhiying.domain.v2.LocalName
import com.zhiying.domain.v2.LocalNameKind
import com.zhiying.domain.v2.LocalRelation
import com.zhiying.domain.v2.LocalVerdict
import com.zhiying.domain.v2.RelationChange
import com.zhiying.domain.v2.ResolvedGroup
import com.zhiying.domain.v2.TermMapping
import com.zhiying.domain.v2.TextChunk
import com.zhiying.infrastructure.llm.CallMeter
import com.zhiying.infrastructure.llm.CallSpec
import com.zhiying.infrastructure.llm.InvokeResult
import com.zhiying.infrastructure.llm.LlmJson
import com.zhiying.infrastructure.llm.ModelInvoker
import org.springframework.ai.chat.messages.SystemMessage
import org.springframework.ai.chat.messages.UserMessage
import org.springframework.stereotype.Component
import tools.jackson.databind.JsonNode

/** V2 引擎实现；只复用现有 ModelInvoker 的并发、重试、预算与用量统计，并对所有模型回复做严格结构与白名单校验。 */
@Component
class SpringAiV2Engine(
    private val invoker: ModelInvoker,
) : V2ChunkExtractor,
    V2EntityResolver,
    V2GraphSynthesizer {
    override fun extract(
        chunk: TextChunk,
        library: RelationTypeLibrary,
        control: ModelCallControl,
    ): V2ExtractOutcome {
        val model = requireNotNull(control.models).reading
        val spec = CallSpec(model.model, model.thinking, provider = model.providerId, providerVersion = model.providerVersion)
        val meter = CallMeter()
        val system = control.prompts?.system("reading") ?: V2Prompts.stage1System
        val messages = listOf(SystemMessage(system), UserMessage(V2Prompts.stage1User(chunk)))
        return when (val res = invoker.invoke(messages, spec, control, meter)) {
            is InvokeResult.Failed -> V2ExtractOutcome.Failed(res.failure, res.message, meter.stats())
            is InvokeResult.Reply -> parseStage1Reply(chunk, res, meter)
        }
    }

    override fun resolve(
        clusters: List<EntityCluster>,
        relationSummaryByRef: Map<String, List<String>>,
        control: ModelCallControl,
    ): EntityBatchResult {
        val model = requireNotNull(control.models).postProcess
        val spec = CallSpec(model.model, model.thinking, provider = model.providerId, providerVersion = model.providerVersion)
        val allEntities = clusters.flatMap { it.entities }
        val codeByRef = allEntities.withIndex().associate { (i, e) -> e.ref to "E${i + 1}" }
        val refByCode = codeByRef.entries.associate { (ref, code) -> code to ref }
        val meter = CallMeter()
        val user = V2Prompts.stage2User(clusters, codeByRef, relationSummaryByRef)
        val system = control.prompts?.system("entity") ?: V2Prompts.stage2System
        val parsed =
            invokeValidatedJson<Stage2Reply>(system, user, spec, control, meter) { root ->
                root.get("persons")?.isArray == true
            }
        return EntityBatchResult(buildResolvedGroups(parsed, clusters, refByCode), meter.stats())
    }

    override fun reconcile(
        unknownTerms: List<UnknownTermSample>,
        uncertain: List<UncertainRelationSample>,
        library: RelationTypeLibrary,
        control: ModelCallControl,
    ): ReconcileResult {
        val model = requireNotNull(control.models).postProcess
        val spec = CallSpec(model.model, model.thinking, provider = model.providerId, providerVersion = model.providerVersion)
        val meter = CallMeter()
        val user = V2Prompts.stage3ReconcileUser(unknownTerms, uncertain)
        val system = control.prompts?.system("reconcile") ?: V2Prompts.stage3ReconcileSystem
        val parsed =
            invokeValidatedJson<Stage3ReconcileReply>(system, user, spec, control, meter) { root ->
                (unknownTerms.isEmpty() || root.get("term_mappings")?.isArray == true) &&
                    (uncertain.isEmpty() || root.get("verdicts")?.isArray == true)
            }
        val mappings = parseTermMappings(parsed.termMappings.orEmpty(), unknownTerms.mapTo(mutableSetOf()) { it.term }, library)
        val overrides = parseVerdictOverrides(parsed.verdicts.orEmpty(), uncertain.mapTo(mutableSetOf()) { it.relationId })
        return ReconcileResult(mappings, overrides, meter.stats())
    }

    private fun parseTermMappings(
        rows: List<TermMappingDto>,
        allowedTerms: Set<String>,
        library: RelationTypeLibrary,
    ): Map<String, TermMapping> {
        val mappings = linkedMapOf<String, TermMapping>()
        for (item in rows) {
            val term = item.term?.trim().orEmpty()
            if (term !in allowedTerms) continue
            toTermMapping(item, library)?.let { mappings[term] = it }
        }
        return mappings
    }

    private fun parseVerdictOverrides(
        rows: List<VerdictDto>,
        allowedIds: Set<String>,
    ): Map<String, Pair<LocalVerdict, String>> {
        val overrides = linkedMapOf<String, Pair<LocalVerdict, String>>()
        for (v in rows) {
            val id = v.id?.trim().orEmpty()
            if (id !in allowedIds) continue
            overrides[id] = parseStrictVerdict(v.verdict) to v.note?.trim().orEmpty()
        }
        return overrides
    }

    override fun induceFactions(
        request: FactionRequest,
        control: ModelCallControl,
    ): FactionResult {
        val model = requireNotNull(control.models).affiliation
        val spec = CallSpec(model.model, model.thinking, provider = model.providerId, providerVersion = model.providerVersion)
        val meter = CallMeter()
        val codeByPerson = request.persons.withIndex().associate { (i, p) -> p.id to "P${i + 1}" }
        val personByCode = codeByPerson.entries.associate { (id, code) -> code to id }
        val user =
            V2Prompts.stage3FactionUser(
                request.communities,
                request.persons,
                request.occurrences,
                request.library,
                request.summaries,
                codeByPerson,
            )
        val system =
            control.prompts?.system("affiliation")
                ?: V2Prompts.stage3FactionSystem.replace("{{min_groups}}", "5").replace("{{max_groups}}", "12")
        val parsed =
            invokeValidatedJson<Stage3FactionReply>(system, user, spec, control, meter) { root ->
                root.get("groups")?.isArray == true
            }
        val chapterByOrder = request.chapters.associateBy { it.order }
        val groups = mutableListOf<AffiliationGroup>()
        val memberships = mutableListOf<Membership>()
        val seenMember = mutableSetOf<Pair<GroupId, PersonId>>()
        parsed.groups.orEmpty().forEachIndexed { idx, g ->
            val name = g.name?.trim().orEmpty()
            val cid = g.chapterOrder?.let { chapterByOrder[it]?.id }
            if (name.isEmpty() || cid == null) return@forEachIndexed
            val gid = GroupId("v2g-${idx + 1}")
            val basis = g.basis?.trim()?.takeIf { it.isNotEmpty() } ?: name
            val ev = EvidenceRef(EvidenceId("v2ge-${idx + 1}"), cid, basis)
            val validMembers =
                g.members.orEmpty().mapNotNull { m ->
                    val pid = m.person?.trim()?.let { personByCode[it] } ?: return@mapNotNull null
                    if (!seenMember.add(gid to pid)) return@mapNotNull null
                    Membership(gid, pid, m.role?.trim()?.takeIf { it.isNotEmpty() }, ev)
                }
            if (validMembers.isNotEmpty()) {
                groups += AffiliationGroup(gid, name, ev)
                memberships += validMembers
            }
        }
        return FactionResult(Affiliations(groups, memberships), meter.stats())
    }

    private fun parseStage1Reply(
        chunk: TextChunk,
        reply: InvokeResult.Reply,
        meter: CallMeter,
    ): V2ExtractOutcome {
        val gen = reply.response.result ?: return V2ExtractOutcome.Malformed("空回复", meter.stats())
        if (gen.metadata.finishReason.equals("length", ignoreCase = true)) {
            return V2ExtractOutcome.Malformed("输出超长被截断", meter.stats())
        }
        val root =
            parseJsonTree(gen.output.text.orEmpty())
                ?: return V2ExtractOutcome.Malformed("JSON 解析失败", meter.stats())
        val interactionsNode = root.get("interactions")
        val validShape =
            root.get("persons")?.isArray == true &&
                root.get("relations")?.isArray == true &&
                (interactionsNode == null || interactionsNode.isNull || interactionsNode.isArray)
        if (!validShape) {
            return V2ExtractOutcome.Malformed("模型回复缺少必需字段（persons/relations）", meter.stats())
        }
        val dto =
            try {
                LlmJson.toolMapper.treeToValue(root, Stage1Reply::class.java)
            } catch (_: Exception) {
                return V2ExtractOutcome.Malformed("JSON 结构反序列化失败", meter.stats())
            }
        return V2ExtractOutcome.Success(toObservation(chunk, dto), meter.stats())
    }

    /** 宽容转换单块 JSON：保留全部合法条目，缺登记人物按名称自动兜底，不因单条格式小错放弃整块。 */
    private fun toObservation(
        chunk: TextChunk,
        dto: Stage1Reply,
    ): ChunkObservation {
        val entities = mutableListOf<LocalEntity>()
        val refByKey = linkedMapOf<String, String>()
        collectEntities(chunk, dto.persons.orEmpty(), entities, refByKey)
        val resolver: (String?) -> String? = { raw -> resolveOrCreateRef(chunk, raw, entities, refByKey) }
        val relations = dto.relations.orEmpty().mapIndexedNotNull { idx, r -> toLocalRelation(chunk, idx, r, resolver) }
        val interactions = dto.interactions.orEmpty().mapNotNull { i -> toLocalInteraction(chunk, i, resolver) }
        return ChunkObservation(
            chunk.id,
            chunk.chapterId,
            chunk.chapterOrder,
            entities,
            relations,
            interactions,
            dto.summary?.trim().orEmpty(),
        )
    }

    private fun collectEntities(
        chunk: TextChunk,
        rows: List<Stage1PersonDto>,
        entities: MutableList<LocalEntity>,
        refByKey: MutableMap<String, String>,
    ) {
        rows.forEachIndexed { idx, p ->
            val localId = p.id?.trim()?.takeIf { it.isNotEmpty() } ?: "p${idx + 1}"
            val names =
                p.names.orEmpty().mapNotNull { n ->
                    n.name
                        ?.trim()
                        ?.takeIf { it.isNotEmpty() }
                        ?.let { LocalName(it, parseNameKind(n.kind)) }
                }
            if (names.isEmpty()) return@forEachIndexed
            val ref = "${chunk.id}:$localId"
            entities += LocalEntity(ref, localId, chunk.chapterId, chunk.chapterOrder, names, parseGender(p.gender), p.role?.trim())
            refByKey[localId] = ref
            names.forEach { n -> refByKey.putIfAbsent(EntityBlocking.normalize(n.name), ref) }
        }
    }

    private fun resolveOrCreateRef(
        chunk: TextChunk,
        raw: String?,
        entities: MutableList<LocalEntity>,
        refByKey: MutableMap<String, String>,
    ): String? {
        val key = raw?.trim().orEmpty()
        if (key.isEmpty()) return null
        refByKey[key]?.let { return it }
        val norm = EntityBlocking.normalize(key)
        refByKey[norm]?.let { return it }
        if (key.startsWith("p") && key.drop(1).all { it.isDigit() }) return null
        val autoId = "auto${entities.size + 1}"
        val ref = "${chunk.id}:$autoId"
        entities += LocalEntity(ref, autoId, chunk.chapterId, chunk.chapterOrder, listOf(LocalName(key, LocalNameKind.APPELLATION)))
        refByKey[norm] = ref
        return ref
    }

    private fun toLocalRelation(
        chunk: TextChunk,
        idx: Int,
        r: Stage1RelationDto,
        resolveRef: (String?) -> String?,
    ): LocalRelation? {
        val pRef = resolveRef(r.person) ?: return null
        val oRef = resolveRef(r.of) ?: return null
        val term = r.term?.trim().orEmpty()
        if (pRef == oRef || term.isEmpty()) return null
        return LocalRelation(
            id = "${chunk.id}:r${idx + 1}",
            chapterId = chunk.chapterId,
            chapterOrder = chunk.chapterOrder,
            personRef = pRef,
            ofRef = oRef,
            term = term,
            directedHint = r.directed,
            change = parseChange(r.state),
            verdict = parseStrictVerdict(r.verdict),
            note = r.note?.trim()?.takeIf { it.isNotEmpty() } ?: term,
            quotes = chunk.spansFor(r.p.orEmpty()),
        )
    }

    private fun toLocalInteraction(
        chunk: TextChunk,
        i: Stage1InteractionDto,
        resolveRef: (String?) -> String?,
    ): LocalInteraction? {
        val a = resolveRef(i.a) ?: return null
        val b = resolveRef(i.b) ?: return null
        if (a == b) return null
        return LocalInteraction(chunk.chapterId, chunk.chapterOrder, a, b, i.note?.trim().orEmpty(), chunk.spansFor(i.p.orEmpty()))
    }

    /** 校验阶段 2 返回分组：禁止跨簇合并、禁止纯语境泛称单独成组、过滤纯语境别名；漏掉的有稳定称呼实体安全回退保留。 */
    private fun buildResolvedGroups(
        reply: Stage2Reply,
        clusters: List<EntityCluster>,
        refByCode: Map<String, String>,
    ): List<ResolvedGroup> {
        val allEntities = clusters.flatMap { it.entities }
        val entityByRef = allEntities.associateBy { it.ref }
        val clusterOfRef = clusters.flatMap { c -> c.entities.map { it.ref to c.id } }.toMap()
        val used = mutableSetOf<String>()
        val groups = mutableListOf<ResolvedGroup>()
        for (p in reply.persons.orEmpty()) {
            val candidateRefs =
                p.members
                    .orEmpty()
                    .mapNotNull { code -> refByCode[code.trim()] }
                    .distinct()
            val unusedRefs = candidateRefs.filter { it !in used }
            if (unusedRefs.isEmpty()) continue
            val clusterIds = unusedRefs.mapNotNullTo(mutableSetOf()) { clusterOfRef[it] }
            if (clusterIds.size > 1) continue
            used += unusedRefs
            toValidatedGroup(p, unusedRefs.mapNotNull { entityByRef[it] })?.let { groups += it }
        }
        for (e in allEntities) {
            if (e.ref in used || e.stableNames.isEmpty()) continue
            groups +=
                ResolvedGroup(
                    memberRefs = setOf(e.ref),
                    formalName = e.stableNames.first().name,
                    aliases = e.stableNames.drop(1).map { it.name },
                    gender = e.gender,
                    profile = e.role,
                )
        }
        return groups
    }

    private fun toValidatedGroup(
        dto: Stage2PersonDto,
        members: List<LocalEntity>,
    ): ResolvedGroup? {
        if (members.none { it.stableNames.isNotEmpty() }) return null
        val stableNorms = members.flatMap { it.stableNames }.mapTo(mutableSetOf()) { EntityBlocking.normalize(it.name) }
        val contextOnly =
            members
                .flatMap { it.names }
                .filter { it.kind == LocalNameKind.CONTEXT }
                .mapTo(mutableSetOf()) { EntityBlocking.normalize(it.name) } - stableNorms
        val formal =
            dto.formalName?.trim()?.takeIf { it.isNotEmpty() && EntityBlocking.normalize(it) !in contextOnly }
                ?: members.firstNotNullOf { it.stableNames.firstOrNull()?.name }
        val aliases =
            dto.aliases
                .orEmpty()
                .map { it.trim() }
                .filter { it.isNotEmpty() && it != formal && EntityBlocking.normalize(it) !in contextOnly }
                .distinct()
        return ResolvedGroup(
            memberRefs = members.mapTo(linkedSetOf()) { it.ref },
            formalName = formal,
            aliases = aliases,
            gender = parseGender(dto.gender),
            profile = dto.profile?.trim()?.takeIf { it.isNotEmpty() },
        )
    }

    private fun toTermMapping(
        item: TermMappingDto,
        library: RelationTypeLibrary,
    ): TermMapping? =
        when (item.action?.trim()?.lowercase()) {
            "builtin" -> {
                item.typeId
                    ?.trim()
                    ?.takeIf { it.isNotEmpty() && library[RelationTypeId(it)] != null }
                    ?.let { TermMapping.BuiltIn(it, item.reversed == true) }
            }

            "book_type" -> {
                val name = item.name?.trim().orEmpty()
                val def = item.definition?.trim().orEmpty()
                if (name.isEmpty() || def.isEmpty()) return null
                val hardness =
                    when (item.hardness?.trim()?.lowercase()) {
                        "hard" -> Hardness.HARD
                        "soft" -> Hardness.SOFT
                        else -> Hardness.MEDIUM
                    }
                val dir =
                    if (item.directed == true) {
                        Direction
                            .Directed(
                                item.sourceRole
                                    ?.trim()
                                    .orEmpty()
                                    .ifBlank { name },
                                item.targetRole
                                    ?.trim()
                                    .orEmpty()
                                    .ifBlank { "对象" },
                            )
                    } else {
                        Direction.Undirected
                    }
                TermMapping.BookType(name, def, hardness, dir)
            }

            "drop" -> {
                TermMapping.Drop
            }

            else -> {
                null
            }
        }

    private inline fun <reified T : Any> invokeValidatedJson(
        system: String,
        user: String,
        spec: CallSpec,
        control: ModelCallControl,
        meter: CallMeter,
        validate: (JsonNode) -> Boolean,
    ): T {
        val messages = listOf(SystemMessage(system), UserMessage(user))
        val res = invoker.invoke(messages, spec, control, meter)
        if (res is InvokeResult.Failed) error("模型调用失败 ${res.failure}：${res.message}")
        val reply = (res as InvokeResult.Reply).response.result ?: error("模型调用失败 UNEXPECTED_REPLY：模型回复为空")
        check(!reply.metadata.finishReason.equals("length", ignoreCase = true)) { "模型调用失败 UNEXPECTED_REPLY：模型回复被截断" }
        val root = parseJsonTree(reply.output.text.orEmpty()) ?: error("模型调用失败 UNEXPECTED_REPLY：模型回复无法解析")
        check(validate(root)) { "模型调用失败 UNEXPECTED_REPLY：模型回复缺少必需结构字段" }
        return try {
            LlmJson.toolMapper.treeToValue(root, T::class.java)
        } catch (e: Exception) {
            error("模型调用失败 UNEXPECTED_REPLY：模型回复反序列化失败：${e.message}")
        }
    }

    private fun parseJsonTree(raw: String): JsonNode? {
        val cleaned = extractJsonObject(raw) ?: return null
        return try {
            LlmJson.toolMapper.readTree(cleaned)?.takeIf { it.isObject }
        } catch (_: Exception) {
            null
        }
    }

    private fun extractJsonObject(raw: String): String? {
        val trimmed =
            raw
                .trim()
                .removePrefix("```json")
                .removePrefix("```")
                .removeSuffix("```")
                .trim()
        val start = trimmed.indexOf('{')
        val end = trimmed.lastIndexOf('}')
        return if (start >= 0 && end > start) trimmed.substring(start, end + 1) else null
    }

    private fun parseNameKind(raw: String?): LocalNameKind =
        when (raw?.trim()?.lowercase()) {
            "formal" -> LocalNameKind.FORMAL
            "alias" -> LocalNameKind.ALIAS
            "context", "context_only" -> LocalNameKind.CONTEXT
            else -> LocalNameKind.APPELLATION
        }

    private fun parseGender(raw: String?): Gender =
        when (raw?.trim()?.lowercase()) {
            "male" -> Gender.MALE
            "female" -> Gender.FEMALE
            else -> Gender.UNKNOWN
        }

    private fun parseChange(raw: String?): RelationChange =
        when (raw?.trim()?.lowercase()) {
            "establish" -> RelationChange.ESTABLISH
            "change" -> RelationChange.CHANGE
            "end" -> RelationChange.END
            else -> RelationChange.ONGOING
        }

    /** 只将显式 supported 视为成立；缺失或未知取值一律按 UNCERTAIN 保守处理。 */
    private fun parseStrictVerdict(raw: String?): LocalVerdict =
        when (raw?.trim()?.lowercase()) {
            "supported" -> LocalVerdict.SUPPORTED
            "refuted" -> LocalVerdict.REFUTED
            else -> LocalVerdict.UNCERTAIN
        }
}

// ── 宽松 DTO：顶层结构经 JsonNode 校验，单条异常不影响其余合法条目 ──

private data class Stage1Reply(
    val persons: List<Stage1PersonDto>? = null,
    val relations: List<Stage1RelationDto>? = null,
    val interactions: List<Stage1InteractionDto>? = null,
    val summary: String? = null,
)

private data class Stage1NameDto(
    val name: String? = null,
    val kind: String? = null,
)

private data class Stage1PersonDto(
    val id: String? = null,
    val names: List<Stage1NameDto>? = null,
    val gender: String? = null,
    val role: String? = null,
)

private data class Stage1RelationDto(
    val person: String? = null,
    val term: String? = null,
    val of: String? = null,
    val directed: Boolean? = null,
    val state: String? = null,
    val verdict: String? = null,
    val p: List<Int>? = null,
    val note: String? = null,
)

private data class Stage1InteractionDto(
    val a: String? = null,
    val b: String? = null,
    val p: List<Int>? = null,
    val note: String? = null,
)

private data class Stage2Reply(
    val persons: List<Stage2PersonDto>? = null,
)

private data class Stage2PersonDto(
    val members: List<String>? = null,
    val formalName: String? = null,
    val aliases: List<String>? = null,
    val gender: String? = null,
    val profile: String? = null,
)

private data class Stage3ReconcileReply(
    val termMappings: List<TermMappingDto>? = null,
    val verdicts: List<VerdictDto>? = null,
)

private data class TermMappingDto(
    val term: String? = null,
    val action: String? = null,
    val typeId: String? = null,
    val reversed: Boolean? = null,
    val name: String? = null,
    val definition: String? = null,
    val hardness: String? = null,
    val directed: Boolean? = null,
    val sourceRole: String? = null,
    val targetRole: String? = null,
)

private data class VerdictDto(
    val id: String? = null,
    val verdict: String? = null,
    val note: String? = null,
)

private data class Stage3FactionReply(
    val groups: List<FactionGroupDto>? = null,
)

private data class FactionGroupDto(
    val name: String? = null,
    val chapterOrder: Int? = null,
    val basis: String? = null,
    val members: List<FactionMemberDto>? = null,
)

private data class FactionMemberDto(
    val person: String? = null,
    val role: String? = null,
)
