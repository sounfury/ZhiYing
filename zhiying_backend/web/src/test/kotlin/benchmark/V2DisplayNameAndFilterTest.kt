// V2 人物展示名与路人过滤回归测试：覆盖无正式姓名路人阈值、别名频次排序去噪与图上常用名五道保护门禁。
package benchmark

import com.zhiying.domain.affiliations.Affiliations
import com.zhiying.domain.graph.GraphProjection
import com.zhiying.domain.graph.GraphQuery
import com.zhiying.domain.identity.Gender
import com.zhiying.domain.library.BookId
import com.zhiying.domain.library.Chapter
import com.zhiying.domain.library.ChapterId
import com.zhiying.domain.library.TextRevision
import com.zhiying.domain.v2.ChunkObservation
import com.zhiying.domain.v2.LocalEntity
import com.zhiying.domain.v2.LocalName
import com.zhiying.domain.v2.LocalNameKind
import com.zhiying.domain.v2.LocalRelation
import com.zhiying.domain.v2.ResolvedGroup
import com.zhiying.domain.v2.V2Assembler
import org.junit.jupiter.api.Test

class V2DisplayNameAndFilterTest {
    @Test
    fun `无正式姓名的低频硬关系人物仍按路人阈值隐藏`() {
        val book = BookId("anonymous-filter")
        val ch1 = Chapter(ChapterId("c1"), book, 1, "第一章", TextRevision(1), "婴儿出生并被收养。")
        val ch2 = Chapter(ChapterId("c2"), book, 2, "第二章", TextRevision(1), "养母继续照料孩子。")
        val parent1 = LocalEntity("c1#1:parent", "parent", ch1.id, 1, listOf(LocalName("安娜", LocalNameKind.FORMAL)), Gender.FEMALE)
        val parent2 = LocalEntity("c2#1:parent", "parent", ch2.id, 2, listOf(LocalName("安娜", LocalNameKind.FORMAL)), Gender.FEMALE)
        val unnamedChild =
            LocalEntity("c1#1:child", "child", ch1.id, 1, listOf(LocalName("澡堂里刚产下的婴儿", LocalNameKind.APPELLATION)), Gender.UNKNOWN)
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
