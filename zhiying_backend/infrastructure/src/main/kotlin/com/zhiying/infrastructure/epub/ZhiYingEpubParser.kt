// EPUB 解析适配：实现应用层 EpubParser，串起容器读取、切章、字数统计与「是否参与分析」判定。
package com.zhiying.infrastructure.epub

import com.zhiying.application.error.AppException
import com.zhiying.application.error.ErrorCode
import com.zhiying.application.importbook.EpubParser
import com.zhiying.application.importbook.ParsedBook
import com.zhiying.application.importbook.ParsedChapter
import com.zhiying.domain.library.ChapterInclusion
import com.zhiying.domain.library.ExclusionReason
import com.zhiying.infrastructure.config.ZhiYingProperties
import org.springframework.stereotype.Component

/** 基于 jsoup 的 EPUB 解析器；纯内存，不写盘。 */
@Component
class ZhiYingEpubParser(
    properties: ZhiYingProperties,
) : EpubParser {
    private val settings = properties.`import`
    private val splitter = ChapterSplitter(settings.maxTitleLineLength, settings.minChapterWords)

    /**
     * 解析 EPUB：按 spine 顺序逐份切章，记住前一个空卷扉页作为后续正文章节的卷名，
     * 统计字数并判定是否参与分析。短章保留在书中并标记「过短」；没有任何参与分析的章节时抛 UNREADABLE_BOOK。
     */
    override fun parse(content: ByteArray): ParsedBook {
        val contents = EpubArchive.read(content)
        val chapters = ArrayList<ParsedChapter>()
        var currentVolume: String? = null
        for (doc in contents.documents) {
            currentVolume = parseDocument(doc, currentVolume, chapters)
        }
        if (chapters.none { it.inclusion.included }) {
            throw AppException(ErrorCode.UNREADABLE_BOOK, "无有效章节：所有章节都低于 ${settings.minChapterWords} 字或属于非正文")
        }
        return ParsedBook(contents.title, contents.author, chapters)
    }

    /** 解析单份 spine 文档，追加章节并返回更新后的当前卷名。 */
    private fun parseDocument(
        doc: SpineDocument,
        currentVolume: String?,
        out: MutableList<ParsedChapter>,
    ): String? {
        val raws = splitter.split(doc)
        if (raws.isEmpty()) return volumeTitleOf(doc.tocTitle) ?: currentVolume
        var volume = currentVolume
        for (raw in raws) {
            val words = countWords(raw.text)
            val inclusion = ChapterInclusion.judge(raw.title, raw.text, words, settings.minChapterWords)
            volume = nextVolume(volume, raw.title, inclusion, raws.size == 1)
            out += ParsedChapter(raw.title, raw.text, words, raw.href, inclusion, if (inclusion.included) volume else null)
        }
        return volume
    }

    /** 仅含卷标题的短页切换当前卷，后置说明/附录清空卷上下文，其余保持不变。 */
    private fun nextVolume(
        current: String?,
        title: String,
        inclusion: ChapterInclusion,
        singleChunk: Boolean,
    ): String? {
        val reason = (inclusion as? ChapterInclusion.Excluded)?.reason ?: return current
        return when {
            singleChunk && reason == ExclusionReason.TOO_SHORT -> volumeTitleOf(title) ?: current
            reason == ExclusionReason.BACK_MATTER || reason == ExclusionReason.APPENDIX -> null
            else -> current
        }
    }
}

private val ENGLISH_WORD = Regex("[a-zA-Z]+")

/** 卷扉页标题：中文卷/部/篇/辑/编/册、尾声/序幕/终篇/番外，或英文 Book/Part/Volume/Epilogue 等。 */
private val VOLUME_TITLE =
    Regex(
        "^(?:第\\s*[\\d一二三四五六七八九十百千]+\\s*[卷部篇辑编册]|[卷部篇]\\s*[\\d一二三四五六七八九十百千]+|" +
            "[上中下前后续终][卷部篇册]|尾声|序幕|终篇|外传|番外|" +
            "(?:Volume|Vol\\.?|Book|Part|Act)\\s+(?:\\d+|[IVXLCDM]+|One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten)|" +
            "Epilogue|Prologue)(?:$|[\\s\\u3000：:·—\\-－、.。（(])",
        RegexOption.IGNORE_CASE,
    )

/** 若标题匹配卷扉页规则，返回去空白后的卷名，否则返回 null。 */
private fun volumeTitleOf(title: String?): String? = title?.trim()?.takeIf { it.isNotEmpty() && VOLUME_TITLE.containsMatchIn(it) }

/** 字数统计：CJK 汉字按字计，连续英文字母序列按一词计；EPUB 与 TXT 共用。 */
internal fun countWords(text: String): Int = text.count { it in '一'..'鿿' || it in '㐀'..'䶿' } + ENGLISH_WORD.findAll(text).count()
