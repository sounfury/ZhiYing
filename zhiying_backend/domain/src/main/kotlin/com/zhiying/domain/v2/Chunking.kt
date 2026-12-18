// V2 段落编号与小块切分：为每段建立精确的 UTF-16 坐标，按目标字数切分为无状态小块并附只读衔接尾巴。
package com.zhiying.domain.v2

import com.zhiying.domain.library.Chapter
import com.zhiying.domain.library.ChapterId
import com.zhiying.domain.library.TextRevision
import com.zhiying.domain.library.TextSpan

/** 章内带编号的一段正文，对应精确的 UTF-16 原文区间。 */
data class NumberedParagraph(
    val number: Int,
    val text: String,
    val span: TextSpan,
)

/** 阶段 1 的单个无状态阅读块，包含本块段落、前一块只读衔接及所属章信息。 */
data class TextChunk(
    val id: String,
    val chapterId: ChapterId,
    val chapterOrder: Int,
    val chapterTitle: String,
    val revision: TextRevision,
    val index: Int,
    val total: Int,
    val paragraphs: List<NumberedParagraph>,
    val overlapHint: String,
) {
    /** 本块正文总字数（不含衔接提示）。 */
    val chars: Int get() = paragraphs.sumOf { it.text.length }

    /** 拼装带 `[P1]` 编号的正文供模型读取。 */
    fun renderedText(): String = paragraphs.joinToString("\n") { "[P${it.number}] ${it.text}" }

    /** 按段号列表解析真实原文区间；忽略越界编号，不因单条编号偏差中断整块。 */
    fun spansFor(numbers: List<Int>): List<TextSpan> {
        val byNumber = paragraphs.associateBy { it.number }
        return numbers.distinct().mapNotNull { byNumber[it]?.span }
    }

    /** 截断或格式失败时的确定性二分拆分；多段按段对半，单段超长时按句或中点对半并重算精确坐标。 */
    fun splitHalf(overlapChars: Int = DEFAULT_OVERLAP_CHARS): Pair<TextChunk, TextChunk>? {
        if (paragraphs.size >= 2) {
            val mid = paragraphs.size / 2
            val left = paragraphs.subList(0, mid)
            val right = paragraphs.subList(mid, paragraphs.size)
            val hint = ChapterChunker.tailText(left, overlapChars)
            return copy(id = "${id}a", paragraphs = left) to copy(id = "${id}b", paragraphs = right, overlapHint = hint)
        }
        val only = paragraphs.singleOrNull() ?: return null
        val (leftPara, rightPara) = ChapterChunker.splitParagraphHalf(only) ?: return null
        val hint = if (overlapChars <= 0) "" else leftPara.text.takeLast(overlapChars)
        return copy(id = "${id}a", paragraphs = listOf(leftPara)) to
            copy(id = "${id}b", paragraphs = listOf(rightPara), overlapHint = hint)
    }

    companion object {
        const val DEFAULT_MAX_CHARS = 4000
        const val DEFAULT_OVERLAP_CHARS = 240
    }
}

/** 纯规则切段与分块工具。 */
object ChapterChunker {

    /** 把一章正文按自然段编号并切成小块；超长单段按句末标点再切。 */
    fun chunk(
        chapter: Chapter,
        maxChars: Int = TextChunk.DEFAULT_MAX_CHARS,
        overlapChars: Int = TextChunk.DEFAULT_OVERLAP_CHARS,
    ): List<TextChunk> {
        val paragraphs = numberParagraphs(chapter, maxChars)
        if (paragraphs.isEmpty()) return emptyList()
        val groups = pack(paragraphs, maxChars)
        return groups.mapIndexed { idx, group ->
            val hint = if (idx == 0) "" else tailText(groups[idx - 1], overlapChars)
            TextChunk(
                id = "${chapter.id.value}#${idx + 1}",
                chapterId = chapter.id,
                chapterOrder = chapter.order,
                chapterTitle = chapter.title,
                revision = chapter.revision,
                index = idx + 1,
                total = groups.size,
                paragraphs = group,
                overlapHint = hint,
            )
        }
    }

    /** 把正文切成带精确 UTF-16 坐标的段落列表。 */
    fun numberParagraphs(chapter: Chapter, maxChars: Int): List<NumberedParagraph> {
        val raw = splitNonBlankLines(chapter.text)
        val slices = raw.flatMap { (start, end) -> splitIfTooLong(chapter.text, start, end, maxChars) }
        return slices.mapIndexed { idx, (start, end) ->
            NumberedParagraph(
                number = idx + 1,
                text = chapter.text.substring(start, end),
                span = TextSpan(chapter.id, chapter.revision, start, end),
            )
        }
    }

    private fun splitNonBlankLines(text: String): List<Pair<Int, Int>> {
        val result = mutableListOf<Pair<Int, Int>>()
        var lineStart = 0
        var i = 0
        while (i <= text.length) {
            if (i == text.length || text[i] == '\n') {
                trimRange(text, lineStart, i)?.let { result += it }
                lineStart = i + 1
            }
            i++
        }
        return result
    }

    private fun trimRange(text: String, start: Int, end: Int): Pair<Int, Int>? {
        var s = start
        var e = end
        while (s < e && text[s].isWhitespace()) s++
        while (e > s && text[e - 1].isWhitespace()) e--
        return if (s < e) s to e else null
    }

    private fun splitIfTooLong(text: String, start: Int, end: Int, maxChars: Int): List<Pair<Int, Int>> {
        if (end - start <= maxChars) return listOf(start to end)
        val parts = mutableListOf<Pair<Int, Int>>()
        var cursor = start
        while (cursor < end) {
            val limit = minOf(end, cursor + maxChars)
            val cut = if (limit == end) end else findSentenceCut(text, cursor, limit)
            trimRange(text, cursor, cut)?.let { parts += it }
            cursor = cut
        }
        return parts
    }

    private fun findSentenceCut(text: String, start: Int, limit: Int): Int {
        val floor = start + (limit - start) / 2
        for (pos in limit - 1 downTo floor) {
            if (text[pos] in SENTENCE_ENDS) return pos + 1
        }
        return limit
    }

    private fun pack(paragraphs: List<NumberedParagraph>, maxChars: Int): List<List<NumberedParagraph>> {
        val groups = mutableListOf<List<NumberedParagraph>>()
        var current = mutableListOf<NumberedParagraph>()
        var size = 0
        for (p in paragraphs) {
            if (current.isNotEmpty() && size + p.text.length > maxChars) {
                groups += current
                current = mutableListOf()
                size = 0
            }
            current += p
            size += p.text.length
        }
        if (current.isNotEmpty()) groups += current
        return groups
    }

    internal fun splitParagraphHalf(p: NumberedParagraph): Pair<NumberedParagraph, NumberedParagraph>? {
        val text = p.text
        if (text.length < MIN_SINGLE_PARAGRAPH_SPLIT) return null
        val mid = text.length / 2
        val cut = findBalancedCut(text, mid)
        val leftRange = trimRange(text, 0, cut) ?: return null
        val rightRange = trimRange(text, cut, text.length) ?: return null
        val base = p.span.start
        val left = NumberedParagraph(
            p.number,
            text.substring(leftRange.first, leftRange.second),
            TextSpan(p.span.chapterId, p.span.revision, base + leftRange.first, base + leftRange.second),
        )
        val right = NumberedParagraph(
            p.number,
            text.substring(rightRange.first, rightRange.second),
            TextSpan(p.span.chapterId, p.span.revision, base + rightRange.first, base + rightRange.second),
        )
        return left to right
    }

    private fun findBalancedCut(text: String, mid: Int): Int {
        val minCut = text.length / 4
        val maxCut = text.length - minCut
        for (delta in 0..(mid - minCut)) {
            val rightPos = mid + delta
            if (rightPos < maxCut && text[rightPos] in SENTENCE_ENDS) return rightPos + 1
            val leftPos = mid - delta
            if (leftPos > minCut && text[leftPos] in SENTENCE_ENDS) return leftPos + 1
        }
        return mid
    }

    internal fun tailText(paragraphs: List<NumberedParagraph>, maxChars: Int): String {
        if (maxChars <= 0) return ""
        val joined = paragraphs.joinToString("\n") { it.text }
        return if (joined.length <= maxChars) joined else joined.takeLast(maxChars)
    }

    private const val SENTENCE_ENDS = "。！？!?；;"
    private const val MIN_SINGLE_PARAGRAPH_SPLIT = 120
}
