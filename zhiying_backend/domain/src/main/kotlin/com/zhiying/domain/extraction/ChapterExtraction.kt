// V2 不可变章抽取快照，保存阅读输入版本与按正文顺序合并的小块观察。
package com.zhiying.domain.extraction

import com.zhiying.domain.library.ChapterId
import com.zhiying.domain.library.TextRevision
import com.zhiying.domain.v2.ChunkObservation

/** 一次章抽取的身份。 */
@JvmInline
value class ExtractionId(val value: String) {
    init {
        require(value.isNotBlank()) { "抽取 ID 不能为空" }
    }
}

/** 抽取的输入版本：正文修订、模型与提示词版本；任一变化都应产生新的抽取记录，而不是复用旧结果。 */
data class ExtractionProvenance(
    val textRevision: TextRevision,
    val model: String,
    val promptVersion: String,
) {
    init {
        require(model.isNotBlank()) { "必须记录抽取所用模型" }
        require(promptVersion.isNotBlank()) { "必须记录提示词版本" }
    }
}

class ChapterExtraction(
    val id: ExtractionId,
    val chapterId: ChapterId,
    val provenance: ExtractionProvenance,
    val chunks: List<ChunkObservation>,
    val summary: String = chunks.map { it.summary }.filter { it.isNotBlank() }.joinToString(" "),
) {
    val textRevision: TextRevision get() = provenance.textRevision

    init {
        require(chunks.all { it.chapterId == chapterId }) { "块观察必须属于本章" }
    }

    /** 分叉保留块内引用的对应关系，只替换来源章及其原文坐标所属章。 */
    fun relocate(newId: ExtractionId, target: ChapterId): ChapterExtraction {
        val relocated = chunks.map { chunk ->
            chunk.copy(
                chapterId = target,
                entities = chunk.entities.map { it.copy(chapterId = target) },
                relations = chunk.relations.map { rel ->
                    rel.copy(chapterId = target, quotes = rel.quotes.map { it.copy(chapterId = target) })
                },
                interactions = chunk.interactions.map { interaction ->
                    interaction.copy(chapterId = target, quotes = interaction.quotes.map { it.copy(chapterId = target) })
                },
            )
        }
        return ChapterExtraction(newId, target, provenance, relocated, summary)
    }
}
