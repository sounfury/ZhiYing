// 章抽取存储格式 V2，保留块顺序、局部人物引用、演化状态和原文区间。
package com.zhiying.infrastructure.persistence.analysis

import com.zhiying.domain.extraction.ChapterExtraction
import com.zhiying.domain.extraction.ExtractionId
import com.zhiying.domain.extraction.ExtractionProvenance
import com.zhiying.domain.library.ChapterId
import com.zhiying.domain.library.TextRevision
import com.zhiying.domain.v2.ChunkObservation

internal const val EXTRACTION_FORMAT_VERSION = 2

internal data class ExtractionRecord(
    val formatVersion: Int,
    val id: String,
    val chapterId: String,
    val textRevision: Int,
    val model: String,
    val promptVersion: String,
    val chunks: List<ChunkObservation>,
    val summary: String,
)

internal fun ChapterExtraction.toRecord(): ExtractionRecord = ExtractionRecord(
    EXTRACTION_FORMAT_VERSION, id.value, chapterId.value, textRevision.number,
    provenance.model, provenance.promptVersion, chunks, summary,
)

internal fun ExtractionRecord.toDomain(): ChapterExtraction {
    check(formatVersion == EXTRACTION_FORMAT_VERSION) { "不支持的章抽取存储格式: $formatVersion" }
    return ChapterExtraction(
        ExtractionId(id), ChapterId(chapterId), ExtractionProvenance(TextRevision(textRevision), model, promptVersion),
        chunks, summary,
    )
}
