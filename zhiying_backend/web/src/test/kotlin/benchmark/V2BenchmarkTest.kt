// V2 三阶段离线测试：验证段落编号切块、关系槽位召回、二分容错、演化时间线与社区发现，不调用外部模型。
package benchmark

import com.sun.net.httpserver.HttpServer
import com.zhiying.application.account.AccountStore
import com.zhiying.application.graphquery.GraphResult
import com.zhiying.application.graphquery.RevisionStore
import com.zhiying.application.llm.CancelSignal
import com.zhiying.application.llm.ModelCallBudget
import com.zhiying.application.llm.ModelCallControl
import com.zhiying.application.llm.ModelCallPoint
import com.zhiying.application.llm.ModelProviders
import com.zhiying.application.llm.ModelSettings
import com.zhiying.application.llm.ProviderDraft
import com.zhiying.application.llm.ThinkingStyle
import com.zhiying.application.settings.AppSettings
import com.zhiying.application.v2.V2Config
import com.zhiying.application.v2.V2Pipeline
import com.zhiying.domain.affiliations.Affiliations
import com.zhiying.domain.graph.ChapterFocus
import com.zhiying.domain.graph.ChapterMode
import com.zhiying.domain.graph.GraphProjection
import com.zhiying.domain.graph.GraphQuery
import com.zhiying.domain.identity.Gender
import com.zhiying.domain.identity.PersonId
import com.zhiying.domain.library.BookId
import com.zhiying.domain.library.Chapter
import com.zhiying.domain.library.ChapterId
import com.zhiying.domain.library.EvidenceId
import com.zhiying.domain.library.EvidenceRef
import com.zhiying.domain.library.TextRevision
import com.zhiying.domain.relations.AssessmentSource
import com.zhiying.domain.relations.BuiltInRelationTypes
import com.zhiying.domain.relations.CandidateId
import com.zhiying.domain.relations.OccurrenceId
import com.zhiying.domain.relations.RelationAssessment
import com.zhiying.domain.relations.RelationOccurrence
import com.zhiying.domain.relations.RelationTypeId
import com.zhiying.domain.relations.SemanticVerdict
import com.zhiying.domain.v2.ChapterChunker
import com.zhiying.domain.v2.ChunkObservation
import com.zhiying.domain.v2.CommunityDetection
import com.zhiying.domain.v2.EntityBlocking
import com.zhiying.domain.v2.LocalEntity
import com.zhiying.domain.v2.LocalName
import com.zhiying.domain.v2.LocalNameKind
import com.zhiying.domain.v2.LocalRelation
import com.zhiying.domain.v2.RelationChange
import com.zhiying.domain.v2.ResolvedGroup
import com.zhiying.domain.v2.V2Assembler
import com.zhiying.web.graph.GraphResponse
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.getBean
import org.springframework.context.ApplicationContext
import tools.jackson.module.kotlin.jacksonObjectMapper
import java.net.InetSocketAddress
import java.util.concurrent.ConcurrentLinkedQueue

internal class Stub(
    private val respond: ((String) -> Pair<Int, String>)? = null,
) : AutoCloseable {
    private val json = jacksonObjectMapper()
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val url get() = "http://127.0.0.1:${server.address.port}/v1"
    val replies = ConcurrentLinkedQueue<String>()
    val requests =
        java.util.concurrent.atomic
            .AtomicInteger()

    init {
        server.createContext("/") { exchange ->
            requests.incrementAndGet()
            val reqBody = exchange.requestBody.use { it.readBytes().toString(Charsets.UTF_8) }
            val (status, content) = respond?.invoke(reqBody) ?: (200 to (replies.poll() ?: ""))
            val body =
                if (status == 200) {
                    val message = mapOf("role" to "assistant", "content" to content)
                    val choice = mapOf("index" to 0, "message" to message, "finish_reason" to "stop")
                    val usage = mapOf("prompt_tokens" to 7, "completion_tokens" to 3, "total_tokens" to 10)
                    json.writeValueAsBytes(
                        mapOf(
                            "id" to "c",
                            "created" to 1,
                            "object" to "chat.completion",
                            "model" to "test",
                            "choices" to listOf(choice),
                            "usage" to usage,
                        ),
                    )
                } else {
                    content.toByteArray(Charsets.UTF_8)
                }
            exchange.responseHeaders.set("Content-Type", "application/json")
            exchange.sendResponseHeaders(status, body.size.toLong())
            exchange.responseBody.use { it.write(body) }
        }
        server.start()
    }

    override fun close() = server.stop(0)
}

internal fun ApplicationContext.configureStub(stub: Stub): String {
    val admin = requireNotNull(getBean<AccountStore>().administrator())
    val draft = ProviderDraft("stub", stub.url, "local-only", ThinkingStyle.NONE)
    val id = getBean<ModelProviders>().create(admin, draft)
    val settings = getBean<ModelSettings>()
    ModelCallPoint.entries.forEach { settings.save(admin, it, id, "test", false) }
    return id
}

class V2BenchmarkTest {
    @Test
    fun `版本保存再读取后按原章序裁剪时间线并输出冻结字段`() {
        withLibrary("../eval/benchmarks", live = false) { context ->
            val book = BookId("timeline")
            val chapters = listOf(2, 4, 6).map { Chapter(ChapterId("c$it"), book, it, "第${it}章", TextRevision(1), "甲和乙") }
            val changes = listOf(RelationChange.ESTABLISH, RelationChange.CHANGE, RelationChange.END)
            val observations =
                chapters.mapIndexed { index, chapter ->
                    val chunk = "${chapter.id.value}#1"
                    val people =
                        listOf("甲", "乙").map {
                            LocalEntity("$chunk:$it", it, chapter.id, chapter.order, listOf(LocalName(it, LocalNameKind.FORMAL)))
                        }
                    val relation =
                        LocalRelation(
                            "$chunk:r",
                            chapter.id,
                            chapter.order,
                            people[1].ref,
                            people[0].ref,
                            "未婚妻",
                            change = changes[index],
                            note = "婚约${chapter.order}",
                            quotes = listOf(chapter.span(0, 3)),
                        )
                    ChunkObservation(chunk, chapter.id, chapter.order, people, listOf(relation), emptyList(), "婚约")
                }
            val entities = observations.flatMap { it.entities }
            val groups =
                entities.groupBy { it.label }.map { (name, members) ->
                    ResolvedGroup(members.map { it.ref }.toSet(), name, emptyList(), Gender.UNKNOWN, null)
                }
            val (persons, refs, appearances) = V2Assembler.buildPersons(groups, entities.associateBy { it.ref })
            val revision =
                V2Assembler
                    .assemble(
                        book,
                        chapters,
                        persons,
                        refs,
                        appearances,
                        observations,
                        emptyMap(),
                        emptyMap(),
                        Affiliations(emptyList(), emptyList()),
                    ).revision
                    .withMethod("v2", true)
            val store = context.getBean<RevisionStore>()
            store.save(revision)
            val restored = requireNotNull(store.find(revision.id))
            check(
                restored.timelines == revision.timelines && restored.timelines
                    .single()
                    .points
                    .map { it.change } == changes,
            )
            val json = jacksonObjectMapper()

            fun edge(focus: ChapterFocus?) =
                GraphProjection
                    .project(restored, GraphQuery(minAppearance = 1, chapterFocus = focus))
                    .let { GraphResponse.from(GraphResult(it, 6)) }
                    .let { json.readTree(json.writeValueAsString(it))["edges"][0] }
            val single = edge(ChapterFocus(4, 4, ChapterMode.SINGLE))
            check(single["latest_change"].asString() == "change")
            check(single["tags"][0]["latest_change"].asString() == "change")
            check(single["tags"][0]["focus_change"].asString() == "change")
            check(single["timeline"].size() == 2)
            val point = single["timeline"][1]
            check(point["chapter_id"].asInt() == 4 && point["type_id"].asString() == "engaged_to")
            check(
                point["type_name"].asString() ==
                    restored.timelines
                        .single()
                        .points[1]
                        .typeName,
            )
            check(point["term"].asString() == "未婚妻" && point["change"].asString() == "change")
            check(point["note"].asString() == "婚约4")
            val range = edge(ChapterFocus(4, 6, ChapterMode.RANGE))
            check(range["timeline"].size() == 2 && range["timeline"][0]["chapter_id"].asInt() == 4)
            check(range["tags"][0]["focus_change"].isNull && range["latest_change"].asString() == "end")
            check(edge(null)["timeline"][0]["change"].asString() == "establish")
        }
    }

    @Test
    fun `段落编号保留精确坐标且超长块可确定性二分`() {
        val text = "第一段很短。\n\n第二段包含重要人物甲与乙。\n第三段交代了后续发展。"
        val chapter = Chapter(ChapterId("c1"), BookId("b1"), 1, "第一章", TextRevision(1), text)
        val chunks = ChapterChunker.chunk(chapter, maxChars = 22, overlapChars = 8)
        check(chunks.size == 2)
        for (chunk in chunks) {
            for (p in chunk.paragraphs) {
                check(text.substring(p.span.start, p.span.end) == p.text)
            }
        }
        check(chunks[1].overlapHint.isNotBlank())
        val whole = ChapterChunker.chunk(chapter, maxChars = 200).single()
        val (left, right) = requireNotNull(whole.splitHalf())
        check(left.paragraphs.size + right.paragraphs.size == 3 && right.overlapHint.isNotBlank())
    }

    @Test
    fun `多信号召回通过硬关系槽位把无名妻子与后章真名连入同一候选簇`() {
        val ch1 = ChapterId("c1")
        val ch3 = ChapterId("c3")
        val father1 = LocalEntity("c1#1:p1", "p1", ch1, 1, listOf(LocalName("费奥多尔", LocalNameKind.FORMAL)), Gender.MALE)
        val wifeAnon = LocalEntity("c1#1:p2", "p2", ch1, 1, listOf(LocalName("第二个妻子", LocalNameKind.APPELLATION)), Gender.FEMALE)
        val father3 = LocalEntity("c3#1:p1", "p1", ch3, 3, listOf(LocalName("费奥多尔", LocalNameKind.FORMAL)), Gender.MALE)
        val wifeNamed = LocalEntity("c3#1:p2", "p2", ch3, 3, listOf(LocalName("索菲娅", LocalNameKind.FORMAL)), Gender.FEMALE)
        val outsider = LocalEntity("c3#1:p3", "p3", ch3, 3, listOf(LocalName("波列诺夫", LocalNameKind.FORMAL)), Gender.MALE)
        val obs1 =
            ChunkObservation(
                "c1#1",
                ch1,
                1,
                listOf(father1, wifeAnon),
                listOf(LocalRelation("r1", ch1, 1, wifeAnon.ref, father1.ref, "妻子", note = "第二任妻子", quotes = emptyList())),
                emptyList(),
                "第一章",
            )
        val obs3 =
            ChunkObservation(
                "c3#1",
                ch3,
                3,
                listOf(father3, wifeNamed, outsider),
                listOf(LocalRelation("r2", ch3, 3, wifeNamed.ref, father3.ref, "太太", note = "第二位太太索菲娅", quotes = emptyList())),
                emptyList(),
                "第三章",
            )
        val blocking = EntityBlocking.cluster(listOf(obs1, obs3))
        check(blocking.resolved.any { group -> group.singleOrNull()?.ref == outsider.ref })
        val wifeCluster =
            blocking.ambiguous.firstOrNull { c ->
                val refs = c.entities.map { it.ref }.toSet()
                wifeAnon.ref in refs && wifeNamed.ref in refs
            }
        check(wifeCluster != null) { "无字符重叠的「第二个妻子」和「索菲娅」应经关系槽位进入同一候选簇" }
    }

    @Test
    fun `加权模块度社区发现把两个弱连接家族分成不同社区`() {
        val lib = BuiltInRelationTypes.library()
        val ch = ChapterId("c1")
        val ids = (1..6).map { PersonId("p$it") }

        fun edge(
            i: Int,
            a: PersonId,
            b: PersonId,
            typeId: String,
        ): RelationOccurrence {
            val cid = CandidateId("c$i")
            val key = lib[RelationTypeId(typeId)]!!.keyFor(a, b)!!
            return RelationOccurrence(
                OccurrenceId("o$i"),
                key,
                ch,
                cid,
                listOf(EvidenceRef(EvidenceId("e$i"), ch, "关系")),
                RelationAssessment(cid, SemanticVerdict.Supported, "关系", AssessmentSource.CHAPTER_READING),
            )
        }
        val occs =
            listOf(
                edge(1, ids[0], ids[1], "parent_of"),
                edge(2, ids[0], ids[2], "parent_of"),
                edge(3, ids[1], ids[2], "sibling_of"),
                edge(4, ids[3], ids[4], "parent_of"),
                edge(5, ids[3], ids[5], "parent_of"),
                edge(6, ids[4], ids[5], "sibling_of"),
                edge(7, ids[2], ids[3], "acquaintance_of"),
            )
        val communities = CommunityDetection.detect(ids, occs, lib)
        check(communities.size == 2)
        val sets = communities.map { it.members.toSet() }.toSet()
        check(sets == setOf(setOf(ids[0], ids[1], ids[2]), setOf(ids[3], ids[4], ids[5])))
    }

    @Test
    fun `本地协议桩跑通V2三阶段含二分容错与关系演化时间线`() {
        withLibrary("../eval/benchmarks", live = false) { context ->
            Stub().use { stub ->
                context.configureStub(stub)
                val ch1 = Chapter(ChapterId("c1"), BookId("b1"), 1, "第一章", TextRevision(1), "甲是丙的徒弟。\n乙与甲订婚。")
                val ch2 = Chapter(ChapterId("c2"), BookId("b1"), 2, "第二章", TextRevision(1), "甲与乙最终决裂。\n丁是甲的堂舅。")
                // 块 1 先返坏 JSON 触发二分，再分别返回两半；块 2 正常返回；阶段 2 合并甲；阶段 3 归并新词「堂舅」并归纳势力。
                stub.replies.addAll(
                    listOf(
                        "not-json",
                        """{"persons":[{"id":"p1","names":[{"name":"甲","kind":"formal"}],"gender":"male","role":"徒弟"},{"id":"p2","names":[{"name":"丙","kind":"formal"}],"gender":"male","role":"师父"}],"relations":[{"person":"p1","term":"徒弟","of":"p2","state":"establish","verdict":"supported","p":[1],"note":"拜师"}],"interactions":[],"summary":"拜师"}""",
                        """{"persons":[{"id":"p1","names":[{"name":"甲","kind":"formal"}],"gender":"male","role":"未婚夫"},{"id":"p2","names":[{"name":"乙","kind":"formal"}],"gender":"female","role":"未婚妻"}],"relations":[{"person":"p2","term":"未婚妻","of":"p1","state":"establish","verdict":"supported","p":[2],"note":"订婚"}],"interactions":[],"summary":"订婚"}""",
                        """{"persons":[{"id":"p1","names":[{"name":"甲","kind":"formal"},{"name":"阿甲","kind":"alias"}],"gender":"male","role":"主角"},{"id":"p2","names":[{"name":"乙","kind":"formal"}],"gender":"female","role":"前未婚妻"},{"id":"p3","names":[{"name":"丁","kind":"formal"}],"gender":"male","role":"堂舅"}],"relations":[{"person":"p1","term":"未婚夫","of":"p2","state":"end","verdict":"supported","p":[1],"note":"两人决裂解除婚约"},{"person":"p3","term":"堂舅","of":"p1","directed":true,"state":"establish","verdict":"supported","p":[2],"note":"堂舅"}],"interactions":[],"summary":"决裂与堂舅出场"}""",
                        """{"persons":[{"members":["E1","E2","E3"],"formal_name":"甲","aliases":["阿甲"],"gender":"male","profile":"丙的徒弟，曾与乙订婚后决裂"}]}""",
                        """{"term_mappings":[{"term":"堂舅","action":"book_type","name":"堂舅","definition":"母系堂舅与外甥","hardness":"hard","directed":true,"source_role":"堂舅","target_role":"外甥"}],"verdicts":[]}""",
                        """{"groups":[{"name":"师门","chapter_order":1,"basis":"甲拜丙为师","members":[{"person":"P1","role":"徒弟"},{"person":"P2","role":"师父"}]}]}""",
                    ),
                )
                val settings = context.getBean<ModelSettings>()
                val control =
                    ModelCallControl(
                        ModelCallBudget(),
                        CancelSignal.NEVER,
                        settings.snapshot(),
                        context.getBean<AppSettings>().promptSnapshot(),
                    )
                val pipeline = context.getBean<V2Pipeline>()
                val result = pipeline.run(BookId("b1"), listOf(ch1, ch2), control, V2Config(concurrency = 1))
                check(result.chunkCosts.first().splits == 1)
                check(result.revision.persons.any { it.displayName == "甲" && "阿甲" in it.aliases })
                check(result.revision.types.match("堂舅") != null)
                val engagedArc =
                    result.timelines.first { arc ->
                        arc.points.any { it.change == RelationChange.ESTABLISH && it.typeId == "engaged_to" } &&
                            arc.points.any { it.change == RelationChange.END && it.typeId == "engaged_to" }
                    }
                check(engagedArc.latestChange == RelationChange.END)
                check(result.revision.affiliations.groups.size == 1)
                check(stub.replies.isEmpty())
            }
        }
    }
}
