// 章节切分：把一份 spine 文档的 HTML 清洗成纯文本，并按「heading → 章节标记正则 → 整份一章」分层降级切章。
package com.zhiying.infrastructure.epub

import com.zhiying.domain.library.ChapterInclusion
import com.zhiying.domain.library.ExclusionReason
import org.jsoup.Jsoup
import org.jsoup.nodes.Element
import org.jsoup.nodes.Node
import org.jsoup.nodes.TextNode
import java.io.ByteArrayInputStream

/** 切出的一章原始内容：标题、清洗后的正文、来源文件。 */
internal class RawChapter(
    val title: String,
    val text: String,
    val href: String,
)

/**
 * 章节切分器。
 *
 * 入参：[maxTitleLineLength] 正则切章时，标记所在行不超过此长度才视为独立标题；
 * [minChapterWords] 有效章节最低字数，正则切出的段落至少有两段达标才启用切分（避免切碎目录页）。
 */
internal class ChapterSplitter(
    private val maxTitleLineLength: Int,
    private val minChapterWords: Int,
) {
    private companion object {
        const val UNTITLED = "未命名"

        /** 结尾补段落换行的块级标签（含标题、列表等，避免文字粘连）。 */
        val BLOCK_TAGS = setOf("p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "tr")

        /** 章节标记：行首的「第X章/回/节/卷」与「Chapter N」，按此顺序尝试，命中 2 处以上才切分。 */
        val CHAPTER_MARKERS =
            listOf(
                Regex("^[ \t\u3000]*(第[\\d一二三四五六七八九十百千]+[章回节卷])", RegexOption.MULTILINE),
                Regex("^[ \t\u3000]*(Chapter\\s+\\d+)\\b", setOf(RegexOption.MULTILINE, RegexOption.IGNORE_CASE)),
            )

        /** 标题末尾可能附带的右引号，判断句末标点前先剥离。 */
        val TRAILING_QUOTES = charArrayOf('”', '’', '」', '』', '"', '\'')
    }

    /**
     * 切分一份文档。
     *
     * 流程：去脚本样式 → 有 2 个以上 h1/h2 按 heading 切 → 恰好 1 个 heading 整份一章（正文里的「第X章」是引用而非边界）
     * → 0 个 heading 且非目录页才尝试标记正则 → 都不行整份一章。无正文返回空列表。
     */
    fun split(doc: SpineDocument): List<RawChapter> {
        val dom = Jsoup.parse(ByteArrayInputStream(doc.content), null, "")
        dom.select("script, style").remove()
        val body = dom.body()
        val headings = body.select("h1, h2")
        if (headings.size >= 2) return splitByHeadings(body, doc.href)

        val text =
            normalize(
                TextCollector(false)
                    .apply { collect(body) }
                    .parts
                    .first()
                    .toString(),
            )
        if (text.isEmpty()) return emptyList()
        val fallbackTitle = doc.tocTitle ?: dom.title().ifBlank { UNTITLED }
        if (headings.size == 1) return listOf(RawChapter(headings[0].text().ifBlank { fallbackTitle }, text, doc.href))
        val chunks = if (isTocTitle(fallbackTitle)) null else splitByMarkers(text, fallbackTitle)
        return chunks?.map { (title, chunk) -> RawChapter(title, chunk, doc.href) }
            ?: listOf(RawChapter(fallbackTitle, text, doc.href))
    }

    /** 按 h1/h2 位置切分：标题取 heading 文本，正文取到下一个 heading 之前；第一个 heading 之前的内容和空正文丢弃。 */
    private fun splitByHeadings(
        body: Element,
        href: String,
    ): List<RawChapter> {
        val collector = TextCollector(true).apply { collect(body) }
        return collector.titles.mapIndexedNotNull { i, title ->
            val text = normalize(collector.parts[i + 1].toString())
            if (text.isEmpty()) null else RawChapter(title.ifBlank { UNTITLED }, text, href)
        }
    }

    /**
     * 用章节标记切分整段文本：只认独占一行的短标题，且切出段落至少两段达到 [minChapterWords] 才切分；
     * 首个标记前若有内容按 [fallbackTitle] 保留，不静默丢弃。
     * 出参：(标题, 正文) 列表；不满足切分条件返回 null。
     */
    private fun splitByMarkers(
        text: String,
        fallbackTitle: String,
    ): List<Pair<String, String>>? {
        for (marker in CHAPTER_MARKERS) {
            val hits = marker.findAll(text).mapNotNull { headingMatch(text, it) }.toList()
            if (hits.size < 2) continue
            val sections = buildSections(text, hits)
            if (sections.count { countWords(it.second) >= minChapterWords } < 2) continue
            val prefix = text.substring(0, hits.first().first).trim()
            return if (prefix.isEmpty()) sections else listOf(fallbackTitle to prefix) + sections
        }
        return null
    }

    /** 校验正则命中的行是否像独立章节标题：行长不超过 [maxTitleLineLength] 且不以句号/逗号/分号收尾。 */
    private fun headingMatch(
        text: String,
        match: MatchResult,
    ): Pair<Int, String>? {
        val start = match.groups[1]!!.range.first
        val nl = text.indexOf('\n', start)
        val line = text.substring(start, if (nl < 0) text.length else nl).trim()
        if (line.length > maxTitleLineLength) return null
        val tail = line.trimEnd(*TRAILING_QUOTES)
        if (tail.isEmpty() || tail.last() in "。，,;；") return null
        return start to line
    }

    private fun buildSections(
        text: String,
        hits: List<Pair<Int, String>>,
    ): List<Pair<String, String>> =
        hits.mapIndexed { i, (start, title) ->
            val end = hits.getOrNull(i + 1)?.first ?: text.length
            title to text.substring(start, end).trim()
        }

    private fun isTocTitle(title: String): Boolean =
        ChapterInclusion.judge(title, "", 0, 0) == ChapterInclusion.Excluded(ExclusionReason.TABLE_OF_CONTENTS)

    /** 归一化文本：统一换行、去掉行首行尾的普通空白、压缩多余空行。 */
    private fun normalize(raw: String): String =
        raw
            .replace("\r\n", "\n")
            .replace('\r', '\n')
            .replace(Regex("[ \t]+\n"), "\n")
            .replace(Regex("\n[ \t]+"), "\n")
            .replace(Regex("\n{3,}"), "\n\n")
            .trim()

    /**
     * HTML 转纯文本的遍历器：文本节点原样拼接，p/div/br 等块级元素后补 `\n\n`。
     * 入参：[splitOnHeadings] 为 true 时遇到 h1/h2 记录标题并另起一段（heading 自身文本不进正文）。
     * 结果：[parts]（第 0 段是首个 heading 之前的内容）与 [titles]（第 i 个标题对应 parts[i+1]）。
     */
    private class TextCollector(
        private val splitOnHeadings: Boolean,
    ) {
        val parts = mutableListOf(StringBuilder())
        val titles = mutableListOf<String>()

        /** 深度优先遍历 [node] 的子节点。 */
        fun collect(node: Node) {
            for (child in node.childNodes()) {
                if (child is TextNode) {
                    parts.last().append(child.wholeText)
                } else if (child is Element) {
                    collectElement(child)
                }
            }
        }

        private fun collectElement(element: Element) {
            val name = element.normalName()
            when {
                splitOnHeadings && (name == "h1" || name == "h2") -> {
                    titles.add(element.text())
                    parts.add(StringBuilder())
                }

                name == "br" -> {
                    parts.last().append("\n\n")
                }

                else -> {
                    collect(element)
                    if (name in BLOCK_TAGS) parts.last().append("\n\n")
                }
            }
        }
    }
}
