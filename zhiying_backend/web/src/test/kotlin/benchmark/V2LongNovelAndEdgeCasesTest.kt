// V2 长篇压测与核心边界回归测试：覆盖超大歧义簇层级归并、调和与社区分批、反向硬槽位、纯语境拦截、软兜底与有向时间线筛选。
package benchmark

import com.zhiying.application.llm.ModelCallControl
import com.zhiying.application.llm.ModelCallStats
import com.zhiying.application.llm.ModelSettings
import com.zhiying.application.v2.EntityBatchResult
import com.zhiying.application.v2.FactionRequest
import com.zhiying.application.v2.FactionResult
import com.zhiying.application.v2.ReconcileResult
import com.zhiying.application.v2.UncertainRelationSample
import com.zhiying.application.v2.UnknownTermSample
import com.zhiying.application.v2.V2ChunkExtractor
import com.zhiying.application.v2.V2Config
import com.zhiying.application.v2.V2EntityResolver
import com.zhiying.application.v2.V2ExtractOutcome
import com.zhiying.application.v2.V2GraphSynthesizer
import com.zhiying.application.v2.V2Pipeline
import com.zhiying.domain.affiliations.AffiliationGroup
import com.zhiying.domain.affiliations.Affiliations
import com.zhiying.domain.affiliations.GroupId
import com.zhiying.domain.affiliations.Membership
import com.zhiying.domain.graph.ChapterFocus
import com.zhiying.domain.graph.ChapterMode
import com.zhiying.domain.graph.GraphProjection
import com.zhiying.domain.graph.GraphQuery
import com.zhiying.domain.identity.Gender
import com.zhiying.domain.identity.Importance
import com.zhiying.domain.library.BookId
import com.zhiying.domain.library.Chapter
import com.zhiying.domain.library.ChapterId
import com.zhiying.domain.library.EvidenceId
import com.zhiying.domain.library.EvidenceRef
import com.zhiying.domain.library.TextRevision
import com.zhiying.domain.relations.BuiltInRelationTypes
import com.zhiying.domain.relations.Direction
import com.zhiying.domain.relations.Hardness
import com.zhiying.domain.relations.RelationTypeId
import com.zhiying.domain.relations.RelationTypeLibrary
import com.zhiying.domain.v2.ChapterChunker
import com.zhiying.domain.v2.ChunkObservation
import com.zhiying.domain.v2.EntityBlocking
import com.zhiying.domain.v2.EntityCluster
import com.zhiying.domain.v2.EntityPreFolder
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
import com.zhiying.domain.v2.V2Assembler
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.getBean
import java.util.concurrent.atomic.AtomicInteger

class V2LongNovelAndEdgeCasesTest {
    @Test
    fun `无正式姓名的低频硬关系人物仍按路人阈值隐藏`() {
        val book = BookId("anonymous-filter")
        val ch1 = Chapter(ChapterId("c1"), book, 1, "第一章", TextRevision(1), "婴儿出生并被收养。")
        val ch2 = Chapter(ChapterId("c2"), book, 2, "第二章", TextRevision(1), "养母继续照料孩子。")
        val parent1 = LocalEntity("c1#1:parent", "parent", ch1.id, 1, listOf(LocalName("安娜", LocalNameKind.FORMAL)), Gender.FEMALE)
        val parent2 = LocalEntity("c2#1:parent", "parent", ch2.id, 2, listOf(LocalName("安娜", LocalNameKind.FORMAL)), Gender.FEMALE)
        val unnamedChild = LocalEntity("c1#1:child", "child", ch1.id, 1, listOf(LocalName("澡堂里刚产下的婴儿", LocalNameKind.APPELLATION)), Gender.UNKNOWN)
        val obs1 =
            ChunkObservation(
                "c1#1",
                ch1.id,
                1,
                listOf(parent1, unnamedChild),
                listOf(LocalRelation("r1", ch1.id, 1, parent1.ref, unnamedChild.ref, "母亲", note = "亲子", quotes = emptyList())),
                emptyList(),
                "出生",
            )
        val obs2 = ChunkObservation("c2#1", ch2.id, 2, listOf(parent2), emptyList(), emptyList(), "照料")
        val entities = listOf(parent1, parent2, unnamedChild)
        val groups =
            listOf(
                ResolvedGroup(setOf(parent1.ref, parent2.ref), "安娜", emptyList(), Gender.FEMALE, null),
                ResolvedGroup(setOf(unnamedChild.ref), "澡堂里刚产下的婴儿", emptyList(), Gender.UNKNOWN, null),
            )
        val (persons, refs, appearances) = V2Assembler.buildPersons(groups, entities.associateBy { it.ref })
        val revision =
            V2Assembler
                .assemble(
                    book,
                    listOf(ch1, ch2),
                    persons,
                    refs,
                    appearances,
                    listOf(obs1, obs2),
                    emptyMap(),
                    emptyMap(),
                    Affiliations(emptyList(), emptyList()),
                ).revision
        val childId = revision.persons.first { it.displayName == "澡堂里刚产下的婴儿" }.id
        val view = GraphProjection.project(revision, GraphQuery(minAppearance = 2))
        check(view.nodes.none { it.person == childId }) { "无正式姓名且只出场一章的婴儿不应因亲子硬关系绕过路人过滤" }
        check(view.filter.hidden.any { it.person == childId }) { "被过滤人物应进入隐藏列表" }
        check(view.nodes.any { it.name == "安娜" }) { "达到出场阈值的正式姓名人物应保留" }
    }

    @Test
    fun `硬关系槽位规范化支持反向称谓，快路径拦截同姓同名性别冲突`() {
        val c1 = ChapterId("c1")
        val c2 = ChapterId("c2")
        val zhang1 = LocalEntity("c1#1:p1", "p1", c1, 1, listOf(LocalName("张某", LocalNameKind.FORMAL)), Gender.MALE)
        val wife2 = LocalEntity("c1#1:p2", "p2", c1, 1, listOf(LocalName("第二个妻子", LocalNameKind.APPELLATION)), Gender.FEMALE)
        val zhang2 = LocalEntity("c2#1:p1", "p1", c2, 2, listOf(LocalName("张某", LocalNameKind.FORMAL)), Gender.MALE)
        val li2 = LocalEntity("c2#1:p2", "p2", c2, 2, listOf(LocalName("李梅", LocalNameKind.FORMAL)), Gender.FEMALE)
        val child1 = LocalEntity("c1#1:p3", "p3", c1, 1, listOf(LocalName("阿廖沙", LocalNameKind.FORMAL)), Gender.MALE)
        val momAnon = LocalEntity("c1#1:p4", "p4", c1, 1, listOf(LocalName("无名妇人", LocalNameKind.APPELLATION)), Gender.FEMALE)
        val child2 = LocalEntity("c2#1:p3", "p3", c2, 2, listOf(LocalName("阿廖沙", LocalNameKind.FORMAL)), Gender.MALE)
        val sofia = LocalEntity("c2#1:p4", "p4", c2, 2, listOf(LocalName("索菲亚", LocalNameKind.FORMAL)), Gender.FEMALE)
        val linM = LocalEntity("c1#1:p5", "p5", c1, 1, listOf(LocalName("林青", LocalNameKind.FORMAL)), Gender.MALE)
        val linF = LocalEntity("c2#1:p5", "p5", c2, 2, listOf(LocalName("林青", LocalNameKind.FORMAL)), Gender.FEMALE)
        val ivan = LocalEntity("c1#1:p6", "p6", c1, 1, listOf(LocalName("伊万", LocalNameKind.FORMAL)), Gender.MALE)
        val katya = LocalEntity("c2#1:p6", "p6", c2, 2, listOf(LocalName("卡捷琳娜·伊万诺夫娜", LocalNameKind.FORMAL)), Gender.FEMALE)
        val son1 = LocalEntity("c1#1:p7", "p7", c1, 1, listOf(LocalName("上尉的儿子", LocalNameKind.APPELLATION)), Gender.MALE)
        val son2 = LocalEntity("c2#1:p7", "p7", c2, 2, listOf(LocalName("上帝的儿子", LocalNameKind.APPELLATION)), Gender.MALE)

        val obs1 =
            ChunkObservation(
                "c1#1",
                c1,
                1,
                listOf(zhang1, wife2, child1, momAnon, linM, ivan, son1),
                listOf(
                    LocalRelation("r1", c1, 1, wife2.ref, zhang1.ref, "妻子", note = "妻", quotes = emptyList()),
                    LocalRelation("r2", c1, 1, momAnon.ref, child1.ref, "母亲", note = "母", quotes = emptyList()),
                ),
                emptyList(),
                "ch1",
            )
        val obs2 =
            ChunkObservation(
                "c2#1",
                c2,
                2,
                listOf(zhang2, li2, child2, sofia, linF, katya, son2),
                listOf(
                    LocalRelation("r3", c2, 2, zhang2.ref, li2.ref, "丈夫", note = "夫", quotes = emptyList()),
                    LocalRelation("r4", c2, 2, child2.ref, sofia.ref, "儿子", note = "子", quotes = emptyList()),
                ),
                emptyList(),
                "ch2",
            )
        val blocking = EntityBlocking.cluster(listOf(obs1, obs2))
        val clusterRefSets = blocking.ambiguous.map { c -> c.entities.map { it.ref }.toSet() }
        check(clusterRefSets.any { wife2.ref in it && li2.ref in it }) { "无向夫妻反向表达应共享同一硬槽位" }
        check(clusterRefSets.any { momAnon.ref in it && sofia.ref in it }) { "有向亲子反向表达应共享同一规范槽位" }
        check(clusterRefSets.any { linM.ref in it && linF.ref in it }) { "同名男女冲突不能走快路径静默合并" }
        check(clusterRefSets.none { ivan.ref in it && katya.ref in it }) { "单名不应因父称子串误连到异性全名" }
        check(clusterRefSets.none { son1.ref in it && son2.ref in it }) { "通用描述性称谓不应因共享「儿子」串成同簇" }
    }

    @Test
    fun `纯语境泛称不入名册，严格校验空回复、缺失verdict、白名单、跨簇合并与无效团体章号`() {
        withLibrary("../eval/benchmarks", live = false) { ctx ->
            Stub().use { stub ->
                ctx.configureStub(stub)
                val settings = ctx.getBean<ModelSettings>()
                val extractor = ctx.getBean<V2ChunkExtractor>()
                val resolver = ctx.getBean<V2EntityResolver>()
                val synthesizer = ctx.getBean<V2GraphSynthesizer>()
                val ctrl = ModelCallControl(models = settings.snapshot())
                val ch1 = Chapter(ChapterId("c1"), BookId("b"), 1, "第一章", TextRevision(1), "甲是乙的徒弟。父亲在门外。")
                val chunk = ChapterChunker.chunk(ch1).single()

                stub.replies.add("{}")
                val emptyOut = extractor.extract(chunk, BuiltInRelationTypes.library(), ctrl)
                check(emptyOut is V2ExtractOutcome.Malformed)

                stub.replies.add(
                    """{"persons":[{"id":"p1","names":[{"name":"甲","kind":"formal"}],"gender":"male"},{"id":"p2","names":[{"name":"乙","kind":"formal"}],"gender":"male"},{"id":"p3","names":[{"name":"父亲","kind":"context"}],"gender":"male"}],"relations":[{"person":"p1","term":"徒弟","of":"p2","p":[1],"note":"传闻"}],"interactions":[],"summary":"s"}""",
                )
                val okOut = extractor.extract(chunk, BuiltInRelationTypes.library(), ctrl) as V2ExtractOutcome.Success
                check(
                    okOut.observation.relations
                        .single()
                        .verdict == LocalVerdict.UNCERTAIN,
                )

                val c1 = EntityCluster("C1", listOf(okOut.observation.entities[0]), setOf("c1"))
                val c2 = EntityCluster("C2", listOf(okOut.observation.entities[1], okOut.observation.entities[2]), setOf("c2"))
                stub.replies.add(
                    """{"persons":[{"members":["E1","E2"],"formal_name":"非法跨簇","aliases":[],"gender":"male"},{"members":["E3"],"formal_name":"父亲","aliases":[],"gender":"male"}]}""",
                )
                val resolved = resolver.resolve(listOf(c1, c2), emptyMap(), ctrl)
                check(resolved.groups.none { it.formalName == "非法跨簇" })
                check(resolved.groups.none { it.formalName == "父亲" })
                check(resolved.groups.map { it.formalName }.toSet() == setOf("甲", "乙"))

                val sample = UncertainRelationSample("c1#1:r1", 1, "甲", "乙", "徒弟", "传闻")
                stub.replies
                    .add(
                        """{"term_mappings":[],"verdicts":[{"id":"c1#1:r1","note":"缺判断"},{"id":"unknown-id","verdict":"supported","note":"伪造"}]}""",
                    )
                val rec = synthesizer.reconcile(emptyList(), listOf(sample), BuiltInRelationTypes.library(), ctrl)
                check(rec.verdictOverrides.keys == setOf("c1#1:r1"))
                check(rec.verdictOverrides.getValue("c1#1:r1").first == LocalVerdict.UNCERTAIN)

                val (persons, _, _) = V2Assembler.buildPersons(resolved.groups, okOut.observation.entities.associateBy { it.ref })
                stub.replies.add(
                    """{"groups":[{"name":"无章号帮","basis":"空","members":[{"person":"P1","role":"帮主"}]},{"name":"越界帮","chapter_order":99,"basis":"越界","members":[{"person":"P1","role":"帮主"}]}]}""",
                )
                val fac =
                    synthesizer.induceFactions(
                        FactionRequest(emptyList(), persons, emptyList(), BuiltInRelationTypes.library(), emptyList(), listOf(ch1)),
                        ctrl,
                    )
                check(fac.affiliations.groups.isEmpty())
            }
        }
    }

    @Test
    fun `软兜底遵守未决保护与时序折叠，称谓性别矛盾不出图，有向时间线与单段二分精准`() {
        val book = BookId("edge")
        val ch1 = Chapter(ChapterId("c1"), book, 1, "第一章", TextRevision(1), "甲与乙在码头初识并交谈。丙与丁亦有传闻。")
        val ch2 = Chapter(ChapterId("c2"), book, 2, "第二章", TextRevision(1), "甲与乙最终结为夫妻。甲此前暗恋乙无果。")
        val ch3 = Chapter(ChapterId("c3"), book, 3, "第三章", TextRevision(1), "乙转而倾慕甲。")
        val jia1 = LocalEntity("c1#1:p1", "p1", ch1.id, 1, listOf(LocalName("甲", LocalNameKind.FORMAL)), Gender.MALE)
        val yi1 = LocalEntity("c1#1:p2", "p2", ch1.id, 1, listOf(LocalName("乙", LocalNameKind.FORMAL)), Gender.FEMALE)
        val bing1 = LocalEntity("c1#1:p3", "p3", ch1.id, 1, listOf(LocalName("丙", LocalNameKind.FORMAL)), Gender.MALE)
        val ding1 = LocalEntity("c1#1:p4", "p4", ch1.id, 1, listOf(LocalName("丁", LocalNameKind.FORMAL)), Gender.MALE)
        val jia2 = LocalEntity("c2#1:p1", "p1", ch2.id, 2, listOf(LocalName("甲", LocalNameKind.FORMAL)), Gender.MALE)
        val yi2 = LocalEntity("c2#1:p2", "p2", ch2.id, 2, listOf(LocalName("乙", LocalNameKind.FORMAL)), Gender.FEMALE)
        val jia3 = LocalEntity("c3#1:p1", "p1", ch3.id, 3, listOf(LocalName("甲", LocalNameKind.FORMAL)), Gender.MALE)
        val yi3 = LocalEntity("c3#1:p2", "p2", ch3.id, 3, listOf(LocalName("乙", LocalNameKind.FORMAL)), Gender.FEMALE)

        val obs1 =
            ChunkObservation(
                "c1#1",
                ch1.id,
                1,
                listOf(jia1, yi1, bing1, ding1),
                listOf(
                    LocalRelation(
                        "r-u",
                        ch1.id,
                        1,
                        bing1.ref,
                        ding1.ref,
                        "师父",
                        verdict = LocalVerdict.UNCERTAIN,
                        note = "疑似师徒",
                        quotes = listOf(ch1.span(12, 18)),
                    ),
                    LocalRelation(
                        "r-gender",
                        ch1.id,
                        1,
                        jia1.ref,
                        bing1.ref,
                        "母亲",
                        verdict = LocalVerdict.SUPPORTED,
                        note = "错标",
                        quotes = listOf(ch1.span(0, 5)),
                    ),
                ),
                listOf(
                    LocalInteraction(ch1.id, 1, jia1.ref, yi1.ref, "码头初识交谈", listOf(ch1.span(0, 10))),
                    LocalInteraction(ch1.id, 1, bing1.ref, ding1.ref, "茶馆交谈", listOf(ch1.span(12, 18))),
                    LocalInteraction(ch1.id, 1, jia1.ref, ding1.ref, "", emptyList()),
                ),
                "初识",
            )
        val obs2 =
            ChunkObservation(
                "c2#1",
                ch2.id,
                2,
                listOf(jia2, yi2),
                listOf(
                    LocalRelation(
                        "r-marry",
                        ch2.id,
                        2,
                        jia2.ref,
                        yi2.ref,
                        "夫妻",
                        change = RelationChange.ESTABLISH,
                        verdict = LocalVerdict.SUPPORTED,
                        note = "成婚",
                        quotes = listOf(ch2.span(0, 8)),
                    ),
                    LocalRelation(
                        "r-love1",
                        ch2.id,
                        2,
                        jia2.ref,
                        yi2.ref,
                        "暗恋",
                        change = RelationChange.END,
                        verdict = LocalVerdict.SUPPORTED,
                        note = "甲单恋结束",
                        quotes = listOf(ch2.span(9, 17)),
                    ),
                ),
                emptyList(),
                "成婚",
            )
        val obs3 =
            ChunkObservation(
                "c3#1",
                ch3.id,
                3,
                listOf(jia3, yi3),
                listOf(
                    LocalRelation(
                        "r-love2",
                        ch3.id,
                        3,
                        yi3.ref,
                        jia3.ref,
                        "暗恋",
                        change = RelationChange.ESTABLISH,
                        verdict = LocalVerdict.SUPPORTED,
                        note = "乙倾慕甲",
                        quotes = listOf(ch3.span(0, 5)),
                    ),
                ),
                emptyList(),
                "倾慕",
            )
        val allEntities = listOf(jia1, yi1, bing1, ding1, jia2, yi2, jia3, yi3)
        val groups =
            allEntities.groupBy { it.label }.map { (name, list) ->
                ResolvedGroup(list.mapTo(linkedSetOf()) { it.ref }, name, emptyList(), list.first().gender, null)
            }
        val (persons, refs, apps) = V2Assembler.buildPersons(groups, allEntities.associateBy { it.ref })
        val rev =
            V2Assembler
                .assemble(
                    book,
                    listOf(ch1, ch2, ch3),
                    persons,
                    refs,
                    apps,
                    listOf(obs1, obs2, obs3),
                    emptyMap(),
                    emptyMap(),
                    Affiliations(emptyList(), emptyList()),
                ).revision

        val jiaId = rev.persons.first { it.displayName == "甲" }.id
        val yiId = rev.persons.first { it.displayName == "乙" }.id
        val bingId = rev.persons.first { it.displayName == "丙" }.id
        val dingId = rev.persons.first { it.displayName == "丁" }.id

        val fullView = GraphProjection.project(rev, GraphQuery(minAppearance = 1))
        check(fullView.edges.none { setOf(it.first, it.second) == setOf(bingId, dingId) })
        check(fullView.edges.none { setOf(it.first, it.second) == setOf(jiaId, dingId) })
        check(fullView.edges.none { setOf(it.first, it.second) == setOf(jiaId, bingId) })

        val ch1View = GraphProjection.project(rev, GraphQuery(minAppearance = 1, chapterFocus = ChapterFocus(1, 1, ChapterMode.SINGLE)))
        check(ch1View.edges.flatMap { it.labels }.any { it.key.type == RelationTypeId("acquaintance_of") })
        val fullJiaYiFolded = fullView.edges.filter { setOf(it.first, it.second) == setOf(jiaId, yiId) }.flatMap { it.folded }
        check(fullJiaYiFolded.any { it.key.type == RelationTypeId("acquaintance_of") })

        val loveOnly = GraphProjection.project(rev, GraphQuery(minAppearance = 1, types = setOf(RelationTypeId("romantic_interest_in"))))
        val jiaToYi = loveOnly.edges.first { it.first == jiaId && it.second == yiId }
        val yiToJia = loveOnly.edges.first { it.first == yiId && it.second == jiaId }
        check(jiaToYi.latestChange == RelationChange.END && jiaToYi.timeline.size == 1)
        check(yiToJia.latestChange == RelationChange.ESTABLISH && yiToJia.timeline.size == 1)
        val marryOnly = GraphProjection.project(rev, GraphQuery(minAppearance = 1, types = setOf(RelationTypeId("spouse_of"))))
        val marryEdge = marryOnly.edges.single()
        check(marryEdge.latestChange == RelationChange.ESTABLISH && marryEdge.timeline.all { it.typeId == "spouse_of" })

        val longPara = (1..20).joinToString("") { "这是第${it}句很长的单段小说正文内容。" }
        val longCh = Chapter(ChapterId("clong"), book, 1, "单段长章", TextRevision(1), longPara)
        val singleChunk = ChapterChunker.chunk(longCh, maxChars = 4000, overlapChars = 30).single()
        val (left, right) = requireNotNull(singleChunk.splitHalf(overlapChars = 30))
        check(
            longPara.substring(
                left.paragraphs
                    .single()
                    .span.start,
                left.paragraphs
                    .single()
                    .span.end,
            ) == left.paragraphs.single().text,
        )
        check(
            longPara.substring(
                right.paragraphs
                    .single()
                    .span.start,
                right.paragraphs
                    .single()
                    .span.end,
            ) == right.paragraphs.single().text,
        )
        check(right.overlapHint.length == 30)
    }

    @Test
    fun `六十章长篇构造压测验证超大簇层级归并、调和与社区势力分批上限及重要度分层`() {
        val book = BookId("epic-60")
        val chapters = (1..60).map { i -> Chapter(ChapterId("c$i"), book, i, "第${i}章", TextRevision(1), "第${i}章长篇正文。") }
        val maxBatch = 18
        val maxStage2Seen = AtomicInteger(0)
        val reconcileCalls = AtomicInteger(0)
        val factionCalls = AtomicInteger(0)
        val maxFactionCoreSeen = AtomicInteger(0)

        val pipeline =
            V2Pipeline(
                extractor = buildEpicExtractor(),
                resolver = buildBoundedResolver(maxBatch, maxStage2Seen),
                synthesizer = buildBoundedSynthesizer(reconcileCalls, factionCalls, maxFactionCoreSeen),
            )
        val result = pipeline.run(book, chapters, ModelCallControl(), V2Config(concurrency = 4, entityBatchMaxEntities = maxBatch))

        check(maxStage2Seen.get() in 1..maxBatch) { "阶段2单次请求实体数超限：${maxStage2Seen.get()}" }
        check(reconcileCalls.get() >= 2) { "30+未知称谓/未决关系应拆分为多批调和" }
        check(factionCalls.get() >= 2) { "60人应按社区拆分为多批势力归纳" }
        check(maxFactionCoreSeen.get() <= 45) { "单批社区核心人数超过预算：${maxFactionCoreSeen.get()}" }
        check(result.revision.persons.count { it.displayName.startsWith("家族") } == 6) { "108次局部提及应跨轮归并为6位核心人物" }
        check(
            result.revision.affiliations.groups
                .any { it.name == "长篇同盟" },
        )
        val tiers =
            result.revision.persons
                .mapNotNull { it.importance }
                .toSet()
        check(Importance.PROTAGONIST in tiers && Importance.SUPPORTING in tiers && Importance.MINOR in tiers)
    }

    @Test
    fun `阶段二预折合防同块错合、支持稳定称呼精确召回与语境去章号防孤片，并支持反向轮换与回复异常拆半`() {
        // 1. 正常无同块冲突的同名跨章实体直接折成 1 个，带「第N章」前缀的同锚点语境实体跨章折成 1 个
        val cleanSameName =
            (1..10).map { i ->
                LocalEntity(
                    "c$i#1:p1",
                    "p1",
                    ChapterId("c$i"),
                    i,
                    listOf(LocalName("阿辽沙", LocalNameKind.FORMAL)),
                    if (i == 2) Gender.UNKNOWN else Gender.MALE,
                    "修道士$i",
                )
            }
        val ctx1 = LocalEntity("c1#1:ctx", "ctx", ChapterId("c1"), 1, listOf(LocalName("父亲", LocalNameKind.CONTEXT)), Gender.MALE)
        val ctx2 = LocalEntity("c2#1:ctx", "ctx", ChapterId("c2"), 2, listOf(LocalName("父亲", LocalNameKind.CONTEXT)), Gender.MALE)
        val summary = mapOf(ctx1.ref to listOf("第1章: 本人是「米嘉」的父亲"), ctx2.ref to listOf("第2章: 本人是「米嘉」的父亲"))
        val cleanFolded = EntityPreFolder.fold(EntityCluster("C1", cleanSameName + ctx1 + ctx2, setOf("同名")), summary)
        check(cleanFolded.cluster.entities.size == 2 && cleanFolded.originByRef.values.sumOf { it.size } == 12)

        // 2. P0 回归：同名同性双人在不同章出现顺序互换（医生/律师），严禁跨章错预折合，须全部原样交模型裁决
        val doc1 = LocalEntity("k1#1:p1", "p1", ChapterId("k1"), 1, listOf(LocalName("林青", LocalNameKind.FORMAL)), Gender.MALE, "医生")
        val law1 = LocalEntity("k1#1:p2", "p2", ChapterId("k1"), 1, listOf(LocalName("林青", LocalNameKind.FORMAL)), Gender.MALE, "律师")
        val law2 = LocalEntity("k2#1:p1", "p1", ChapterId("k2"), 2, listOf(LocalName("林青", LocalNameKind.FORMAL)), Gender.MALE, "律师")
        val doc2 = LocalEntity("k2#1:p2", "p2", ChapterId("k2"), 2, listOf(LocalName("林青", LocalNameKind.FORMAL)), Gender.MALE, "医生")
        val dupFolded = EntityPreFolder.fold(EntityCluster("C2", listOf(doc1, law1, law2, doc2), setOf("同名")), emptyMap())
        check(dupFolded.cluster.entities.size == 4) { "存在同块冲突时禁止跨章预折合，实际：${dupFolded.cluster.entities.size}" }

        // 3. P1 回归：稳定 APPELLATION（「王掌柜」）连续多章出现应精确召回并归为同一人
        val wangObs =
            (1..3).map { i ->
                val chId = ChapterId("w$i")
                val e = LocalEntity("w$i#1:p1", "p1", chId, i, listOf(LocalName("王掌柜", LocalNameKind.APPELLATION)), Gender.MALE)
                ChunkObservation("w$i#1", chId, i, listOf(e), emptyList(), emptyList(), "茶馆")
            }
        val wangBlocking = EntityBlocking.cluster(wangObs)
        check(
            wangBlocking.ambiguous.size == 1 && wangBlocking.ambiguous
                .single()
                .entities.size == 3,
        )

        // 4. P1 回归：18 稳定 + 1 纯语境，以及满片（2 稳定 + 2 纯语境，上限 2）均不得产生全纯语境孤片
        val eighteenStable =
            (1..18).map { i ->
                LocalEntity("s$i#1:p1", "p1", ChapterId("s$i"), i, listOf(LocalName("甲$i", LocalNameKind.FORMAL)), Gender.MALE)
            }
        val lonelyCtx = LocalEntity("s19#1:ctx", "ctx", ChapterId("s19"), 19, listOf(LocalName("老者", LocalNameKind.CONTEXT)), Gender.MALE)
        val balanced = EntityPreFolder.buildBalancedSlices(eighteenStable + lonelyCtx, maxEntities = 18)
        check(balanced.size == 2 && balanced.all { slice -> slice.any { it.stableNames.isNotEmpty() } && slice.size <= 18 })
        val fullCtxTest =
            listOf(
                LocalEntity("f1#1:p1", "p1", ChapterId("f1"), 1, listOf(LocalName("王英", LocalNameKind.FORMAL)), Gender.FEMALE),
                LocalEntity("f2#1:p1", "p1", ChapterId("f2"), 2, listOf(LocalName("赵芳", LocalNameKind.FORMAL)), Gender.FEMALE),
                LocalEntity("f3#1:p1", "p1", ChapterId("f3"), 3, listOf(LocalName("夫人", LocalNameKind.CONTEXT)), Gender.FEMALE),
                LocalEntity("f4#1:p1", "p1", ChapterId("f4"), 4, listOf(LocalName("太太", LocalNameKind.CONTEXT)), Gender.FEMALE),
            )
        val fullCtxSummary =
            mapOf(
                "f3#1:p1" to listOf("第3章: 本人是「李明」的妻子"),
                "f4#1:p1" to listOf("第4章: 「李明」是本人的丈夫"),
            )
        val sortedFull = EntityPreFolder.sortForSlicing(fullCtxTest, fullCtxSummary, reverseName = false)
        val balancedFull = EntityPreFolder.buildBalancedSlices(sortedFull, maxEntities = 2)
        check(balancedFull.size == 2 && balancedFull.all { slice -> slice.any { it.stableNames.isNotEmpty() } && slice.size == 2 })

        // 5. P1 回归：首轮正向无缩减时触发第 2 轮反向切片完成同姓合并，且 UNEXPECTED_REPLY 异常也能触发拆半重试
        val book = BookId("reverse-and-split")
        val chapters = (1..4).map { i -> Chapter(ChapterId("t$i"), book, i, "第${i}章", TextRevision(1), "测试第${i}章正文。") }
        val obs =
            chapters.map { ch ->
                val e1 =
                    LocalEntity(
                        "${ch.id.value}#1:a",
                        "a",
                        ch.id,
                        ch.order,
                        listOf(LocalName("林一${ch.order}", LocalNameKind.FORMAL), LocalName("林氏", LocalNameKind.ALIAS)),
                        Gender.MALE,
                    )
                val e2 =
                    LocalEntity(
                        "${ch.id.value}#1:b",
                        "b",
                        ch.id,
                        ch.order,
                        listOf(LocalName("林二${ch.order}", LocalNameKind.FORMAL), LocalName("林氏", LocalNameKind.ALIAS)),
                        Gender.MALE,
                    )
                ChunkObservation("${ch.id.value}#1", ch.id, ch.order, listOf(e1, e2), emptyList(), emptyList(), "摘要")
            }
        val splitCalls = AtomicInteger(0)
        val replyErrThenSplit =
            object : V2EntityResolver {
                override fun resolve(
                    clusters: List<EntityCluster>,
                    relationSummaryByRef: Map<String, List<String>>,
                    control: ModelCallControl,
                ): EntityBatchResult {
                    val count = clusters.sumOf { it.entities.size }
                    if (count >= 6) error("模型调用失败 UNEXPECTED_REPLY：模型回复被截断")
                    splitCalls.incrementAndGet()
                    val gs =
                        clusters.flatMap { c ->
                            c.entities.map { e ->
                                ResolvedGroup(setOf(e.ref), e.stableNames.first().name, emptyList(), e.gender, null)
                            }
                        }
                    return EntityBatchResult(gs, ModelCallStats(requests = 1))
                }
            }
        val noopSynth = buildBoundedSynthesizer(AtomicInteger(0), AtomicInteger(0), AtomicInteger(0))
        val merged =
            V2Pipeline(buildEpicExtractor(), replyErrThenSplit, noopSynth).merge(book, chapters, obs, ModelCallControl(), V2Config())
        check(splitCalls.get() == 2 && merged.revision.persons.size == 8)

        // 6. 验证首轮无缩减时第 2 轮反向切片会被执行（正序 [A1,B2]/[C1,D2] 分开，反序 [A1,C1]/[B2,D2] 同片）
        val seenSlices = mutableListOf<Set<String>>()
        val reverseOnlyMerge =
            object : V2EntityResolver {
                override fun resolve(
                    clusters: List<EntityCluster>,
                    relationSummaryByRef: Map<String, List<String>>,
                    control: ModelCallControl,
                ): EntityBatchResult {
                    val entities = clusters.flatMap { it.entities }
                    val names = entities.map { it.label }.toSet()
                    seenSlices += names
                    val groups =
                        if ("A1" in names && "C1" in names) {
                            val pair = entities.filter { it.label in setOf("A1", "C1") }
                            val rest = entities.filterNot { it in pair }
                            listOf(ResolvedGroup(pair.mapTo(linkedSetOf()) { it.ref }, "A1", listOf("C1"), Gender.MALE, null)) +
                                rest.map { ResolvedGroup(setOf(it.ref), it.label, emptyList(), it.gender, null) }
                        } else {
                            entities.map { ResolvedGroup(setOf(it.ref), it.label, emptyList(), it.gender, null) }
                        }
                    return EntityBatchResult(groups, ModelCallStats(requests = 1))
                }
            }
        val revObs =
            listOf("A1", "B2", "C1", "D2").mapIndexed { i, nm ->
                val chId = ChapterId("t${i + 1}")
                val e =
                    LocalEntity(
                        "t${i + 1}#1:e",
                        "e",
                        chId,
                        i + 1,
                        listOf(LocalName(nm, LocalNameKind.FORMAL), LocalName("卡氏", LocalNameKind.ALIAS)),
                        Gender.MALE,
                    )
                ChunkObservation("t${i + 1}#1", chId, i + 1, listOf(e), emptyList(), emptyList(), "摘要")
            }
        val revMerged =
            V2Pipeline(buildEpicExtractor(), reverseOnlyMerge, noopSynth).merge(
                book,
                chapters,
                revObs,
                ModelCallControl(),
                V2Config(concurrency = 1, entityBatchMaxEntities = 2),
            )
        check(seenSlices.take(2).none { setOf("A1", "C1") == it }) { "首轮正向切片 A1 与 C1 应分开：$seenSlices" }
        check(seenSlices.drop(2).any { setOf("A1", "C1") == it }) { "第二轮反向切片 A1 与 C1 应同片：$seenSlices" }
        check(revMerged.revision.persons.size == 3) { "首轮无缩减后应通过反向切片合并为 3 人" }
    }

    private fun buildEpicExtractor(): V2ChunkExtractor =
        object : V2ChunkExtractor {
            override fun extract(
                chunk: TextChunk,
                library: RelationTypeLibrary,
                control: ModelCallControl,
            ): V2ExtractOutcome {
                val ord = chunk.chapterOrder
                val entities = mutableListOf<LocalEntity>()
                val relations = mutableListOf<LocalRelation>()
                if (ord <= 18) {
                    for (k in 1..6) {
                        val ref = "${chunk.id}:fam$k"
                        val names = listOf(LocalName("家族$k", LocalNameKind.FORMAL), LocalName("林氏族人", LocalNameKind.ALIAS))
                        entities += LocalEntity(ref, "fam$k", chunk.chapterId, ord, names, Gender.MALE, "族人$k")
                    }
                    relations +=
                        LocalRelation(
                            "${chunk.id}:rf1",
                            chunk.chapterId,
                            ord,
                            "${chunk.id}:fam1",
                            "${chunk.id}:fam2",
                            "哥哥",
                            note = "手足",
                            quotes = listOf(chunk.paragraphs.first().span),
                        )
                    relations +=
                        LocalRelation(
                            "${chunk.id}:rf2",
                            chunk.chapterId,
                            ord,
                            "${chunk.id}:fam2",
                            "${chunk.id}:fam3",
                            "朋友",
                            note = "交好",
                            quotes = listOf(chunk.paragraphs.first().span),
                        )
                }
                val soloRef = "${chunk.id}:s$ord"
                val peerRef = "${chunk.id}:p$ord"
                entities +=
                    LocalEntity(
                        soloRef,
                        "s$ord",
                        chunk.chapterId,
                        ord,
                        listOf(LocalName("人物$ord", LocalNameKind.FORMAL)),
                        Gender.MALE,
                        "角色$ord",
                    )
                if (ord <= 30) {
                    entities +=
                        LocalEntity(
                            peerRef,
                            "p$ord",
                            chunk.chapterId,
                            ord,
                            listOf(LocalName("伙伴$ord", LocalNameKind.FORMAL)),
                            Gender.FEMALE,
                            "伙伴$ord",
                        )
                    relations +=
                        LocalRelation(
                            "${chunk.id}:ru",
                            chunk.chapterId,
                            ord,
                            soloRef,
                            peerRef,
                            "自定义关系$ord",
                            verdict = LocalVerdict.UNCERTAIN,
                            note = "待裁决$ord",
                            quotes = listOf(chunk.paragraphs.first().span),
                        )
                    relations +=
                        LocalRelation(
                            "${chunk.id}:rk",
                            chunk.chapterId,
                            ord,
                            soloRef,
                            peerRef,
                            "同事",
                            note = "共事$ord",
                            quotes = listOf(chunk.paragraphs.first().span),
                        )
                }
                return V2ExtractOutcome.Success(
                    ChunkObservation(chunk.id, chunk.chapterId, ord, entities, relations, emptyList(), "第${ord}章摘要"),
                    ModelCallStats(requests = 1),
                )
            }
        }

    private fun buildBoundedResolver(
        maxBatch: Int,
        maxSeen: AtomicInteger,
    ): V2EntityResolver =
        object : V2EntityResolver {
            override fun resolve(
                clusters: List<EntityCluster>,
                relationSummaryByRef: Map<String, List<String>>,
                control: ModelCallControl,
            ): EntityBatchResult {
                val total = clusters.sumOf { it.entities.size }
                maxSeen.accumulateAndGet(total, ::maxOf)
                check(total <= maxBatch) { "单次实体归并请求超限：$total > $maxBatch" }
                val groups =
                    clusters.flatMap { cluster ->
                        cluster.entities
                            .groupBy { e -> e.names.first { it.kind == LocalNameKind.FORMAL }.name }
                            .map { (name, list) ->
                                ResolvedGroup(list.mapTo(linkedSetOf()) { it.ref }, name, listOf("林氏族人"), Gender.MALE, "核心族人")
                            }
                    }
                return EntityBatchResult(groups, ModelCallStats(requests = 1))
            }
        }

    private fun buildBoundedSynthesizer(
        reconcileCalls: AtomicInteger,
        factionCalls: AtomicInteger,
        maxFactionCore: AtomicInteger,
    ): V2GraphSynthesizer =
        object : V2GraphSynthesizer {
            override fun reconcile(
                unknownTerms: List<UnknownTermSample>,
                uncertain: List<UncertainRelationSample>,
                library: RelationTypeLibrary,
                control: ModelCallControl,
            ): ReconcileResult {
                reconcileCalls.incrementAndGet()
                check(unknownTerms.size <= 25 && uncertain.size <= 25)
                val terms = unknownTerms.associate { it.term to TermMapping.BookType(it.term, "定义", Hardness.MEDIUM, Direction.Undirected) }
                val verdicts = uncertain.associate { it.relationId to (LocalVerdict.SUPPORTED to "确认") }
                return ReconcileResult(terms, verdicts, ModelCallStats(requests = 1))
            }

            override fun induceFactions(
                request: FactionRequest,
                control: ModelCallControl,
            ): FactionResult {
                val idx = factionCalls.incrementAndGet()
                val coreCount = request.communities.sumOf { it.members.size }
                maxFactionCore.accumulateAndGet(coreCount, ::maxOf)
                check(coreCount <= 45)
                val gid = GroupId("g-$idx")
                val ev = EvidenceRef(EvidenceId("ge-$idx"), request.chapters.first().id, "同盟依据")
                val members =
                    request.communities
                        .first()
                        .members
                        .take(3)
                        .map { Membership(gid, it, "成员", ev) }
                return FactionResult(Affiliations(listOf(AffiliationGroup(gid, "长篇同盟", ev)), members), ModelCallStats(requests = 1))
            }
        }

    @Test
    fun `别名按全书频次优先排序并过滤跨人单块错标噪声，同时保留独特低频别名`() {
        val entities = mutableListOf<LocalEntity>()
        val aRefs = linkedSetOf<String>()
        val bRefs = linkedSetOf<String>()
        // 人物 A（共 16 块）：第 1 章出现罕见别名与同姓，第 2..16 章高频出现「小辽」，第 10 章单块错标为人物 B 的主导称呼，第 12 章有独特低频别名「目击者」
        for (ord in 1..16) {
            val cid = ChapterId("ch-$ord")
            val ref = "ch-$ord#1:a"
            val names =
                when (ord) {
                    1 -> {
                        listOf(
                            LocalName("全名甲·卡拉", LocalNameKind.FORMAL),
                            LocalName("早现罕见名", LocalNameKind.ALIAS),
                            LocalName("卡拉", LocalNameKind.ALIAS),
                            LocalName("老头儿", LocalNameKind.APPELLATION),
                        )
                    }

                    10 -> {
                        listOf(LocalName("小辽", LocalNameKind.FORMAL), LocalName("乙的常用名", LocalNameKind.ALIAS))
                    }

                    12 -> {
                        listOf(LocalName("小辽", LocalNameKind.FORMAL), LocalName("目击者", LocalNameKind.ALIAS))
                    }

                    else -> {
                        listOf(LocalName("小辽", LocalNameKind.FORMAL), LocalName("老头儿", LocalNameKind.APPELLATION))
                    }
                }
            entities += LocalEntity(ref, "a", cid, ord, names, Gender.MALE, "人物甲")
            aRefs += ref
        }
        // 人物 B（共 10 块）：主导称呼为「乙的常用名」与共享姓氏「卡拉」
        for (ord in 1..10) {
            val cid = ChapterId("ch-$ord")
            val ref = "ch-$ord#1:b"
            val names =
                listOf(
                    LocalName("全名乙·卡拉", LocalNameKind.FORMAL),
                    LocalName("乙的常用名", LocalNameKind.FORMAL),
                )
            entities += LocalEntity(ref, "b", cid, ord, names, Gender.MALE, "人物乙")
            bRefs += ref
        }
        val groups =
            listOf(
                ResolvedGroup(aRefs, "全名甲·卡拉", emptyList(), Gender.MALE, "人物甲简介"),
                ResolvedGroup(bRefs, "全名乙·卡拉", emptyList(), Gender.MALE, "人物乙简介"),
            )
        val (persons, _, _) = V2Assembler.buildPersons(groups, entities.associateBy { it.ref })
        val personA = persons.first { it.displayName == "全名甲·卡拉" }
        check(personA.aliases.first() == "小辽") { "高频称呼应排在别名首位，实际：${personA.aliases}" }
        check("乙的常用名" !in personA.aliases) { "被他人主导的单块错标称呼应被过滤，实际：${personA.aliases}" }
        check("目击者" in personA.aliases) { "未被他人主导的真实低频别名应保留，实际：${personA.aliases}" }
        check(personA.aliases.indexOf("早现罕见名") < personA.aliases.indexOf("老头儿")) {
            "泛称应排在个人称呼之后，实际：${personA.aliases}"
        }
        check(personA.aliases.indexOf("早现罕见名") < personA.aliases.indexOf("卡拉")) {
            "多人共享姓氏应排在个人称呼之后，实际：${personA.aliases}"
        }
        check(personA.commonName == "小辽" && personA.graphName == "小辽") {
            "长全名应经保护门禁选出高频常用名「小辽」，实际：${personA.commonName}"
        }
    }

    @Test
    fun `图上常用名五道保护门禁：拦截贬称纯别名、短正式名、共享姓氏与跨人撞名`() {
        val entities = mutableListOf<LocalEntity>()

        fun addMany(
            prefix: String,
            count: Int,
            names: (Int) -> List<LocalName>,
        ): Set<String> =
            (1..count).mapTo(linkedSetOf()) { ord ->
                val ref = "ch-$ord#1:$prefix"
                entities += LocalEntity(ref, prefix, ChapterId("ch-$ord"), ord, names(ord), Gender.FEMALE, prefix)
                ref
            }

        // 1. 纯 ALIAS 贬称（formalCount == 0）不能取代正式名
        val derogatoryRefs =
            addMany("derog", 6) { ord ->
                if (ord == 1) {
                    listOf(LocalName("索菲亚·伊万诺夫娜", LocalNameKind.FORMAL), LocalName("鬼号婆娘", LocalNameKind.ALIAS))
                } else {
                    listOf(LocalName("鬼号婆娘", LocalNameKind.ALIAS))
                }
            }
        // 2. 中文短正式名（<= 4 字）不缩成小名
        val shortChineseRefs =
            addMany("shortCn", 6) { ord ->
                if (ord == 1) {
                    listOf(LocalName("贾宝玉", LocalNameKind.FORMAL), LocalName("宝玉", LocalNameKind.FORMAL))
                } else {
                    listOf(LocalName("宝玉", LocalNameKind.FORMAL))
                }
            }
        // 3. 跨人撞名自动回退：两人各自候选都指向「斯涅吉辽夫」时，长名者回退正式名
        val collideLongRefs =
            addMany("colLong", 6) { ord ->
                if (ord == 1) {
                    listOf(LocalName("尼古拉·伊里奇·斯涅吉辽夫", LocalNameKind.FORMAL), LocalName("斯涅吉辽夫", LocalNameKind.FORMAL))
                } else {
                    listOf(LocalName("斯涅吉辽夫", LocalNameKind.FORMAL))
                }
            }
        val collideOtherRefs =
            addMany("colOther", 2) {
                listOf(LocalName("斯涅吉辽夫", LocalNameKind.FORMAL))
            }
        // 4. 正常长译名 + 显著高频 FORMAL 常用名：通过全部门禁
        val passRefs =
            addMany("pass", 6) { ord ->
                if (ord == 1) {
                    listOf(LocalName("阿列克塞·费奥多罗维奇·卡拉马佐夫", LocalNameKind.FORMAL), LocalName("阿辽沙", LocalNameKind.FORMAL))
                } else {
                    listOf(LocalName("阿辽沙", LocalNameKind.FORMAL))
                }
            }

        val groups =
            listOf(
                ResolvedGroup(derogatoryRefs, "索菲亚·伊万诺夫娜", emptyList(), Gender.FEMALE, "贬称拦截"),
                ResolvedGroup(shortChineseRefs, "贾宝玉", emptyList(), Gender.MALE, "短名保护"),
                ResolvedGroup(collideLongRefs, "尼古拉·伊里奇·斯涅吉辽夫", emptyList(), Gender.MALE, "撞名长者"),
                ResolvedGroup(collideOtherRefs, "斯涅吉辽夫", emptyList(), Gender.MALE, "撞名另一人"),
                ResolvedGroup(passRefs, "阿列克塞·费奥多罗维奇·卡拉马佐夫", emptyList(), Gender.MALE, "合规常用名"),
            )
        val (persons, _, _) = V2Assembler.buildPersons(groups, entities.associateBy { it.ref })
        val byDisplay = persons.associateBy { it.displayName }

        check(byDisplay.getValue("索菲亚·伊万诺夫娜").commonName == null) { "纯 ALIAS 贬称不应替换正式名" }
        check(byDisplay.getValue("贾宝玉").commonName == null) { "<=4 字短正式名不应被替换" }
        check(byDisplay.getValue("尼古拉·伊里奇·斯涅吉辽夫").commonName == null) { "跨人撞名应自动回退正式名" }
        check(byDisplay.getValue("阿列克塞·费奥多罗维奇·卡拉马佐夫").commonName == "阿辽沙") { "合规高频常用名应生效" }
    }
}
