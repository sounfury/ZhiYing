// 分析任务的响应载荷：任务快照、SSE 进度 / 完成事件、章抽取结果。字段名用 snake_case，chapter_id 为阅读序号。
package com.zhiying.web.analysis

import com.zhiying.application.analyze.run.AnalysisEvent
import com.zhiying.application.analyze.run.AnalysisTask
import com.zhiying.application.analyze.run.ChapterRun
import com.zhiying.application.analyze.run.ChapterRunStatus
import com.zhiying.application.analyze.run.StoredExtraction
import com.zhiying.application.analyze.run.TaskStatus
import com.zhiying.domain.extraction.ChapterExtraction
import com.zhiying.domain.library.Chapter
import com.zhiying.domain.library.TextSpan
import com.zhiying.domain.relations.BuiltInRelationTypes
import com.zhiying.domain.relations.Orientation
import com.zhiying.domain.revision.AnalysisRevision
import com.zhiying.domain.v2.LocalNameKind
import com.zhiying.domain.v2.LocalVerdict

/** 载荷构造；返回有序 Map，由 Jackson 序列化成 JSON。 */
internal object AnalysisPayloads {
    /** 章状态字符串：有警告的完成章为 partial，沿用的抽取视为 done。 */
    fun chapterStatus(c: ChapterRun): String =
        when (c.status) {
            ChapterRunStatus.PENDING -> "pending"
            ChapterRunStatus.RUNNING -> "running"
            ChapterRunStatus.DONE, ChapterRunStatus.REUSED -> if (c.warnings.isEmpty()) "done" else "partial"
            ChapterRunStatus.FAILED -> "failed"
            ChapterRunStatus.CANCELLED -> "cancelled"
        }

    /** 章计数：互斥，加起来不超过任务章数。 */
    private fun counts(t: AnalysisTask): Map<String, Int> =
        mapOf(
            "success_count" to t.chaptersDone,
            "failure_count" to t.chaptersFailed,
            "running_count" to t.chapters.count { it.status == ChapterRunStatus.RUNNING },
            "queued_count" to t.chapters.count { it.status == ChapterRunStatus.PENDING },
        )

    /** 用量字段。 */
    private fun usage(
        t: AnalysisTask,
        includeUsage: Boolean,
    ): Map<String, Any?> =
        if (!includeUsage) {
            emptyMap()
        } else {
            mapOf(
                "llm_requests" to t.usage.requests,
                "input_tokens" to t.usage.inputTokens,
                "output_tokens" to t.usage.outputTokens,
                "total_tokens" to t.usage.totalTokens,
            )
        }

    /** 任务快照（页面刷新、断线重连用）；从未分析过传 null 得到 idle 快照。 */
    fun snapshot(
        t: AnalysisTask?,
        includeUsage: Boolean,
    ): Map<String, Any?> {
        if (t == null) return mapOf("active" to false, "status" to "idle", "phase" to "idle", "chapters" to emptyList<Any>())
        return linkedMapOf(
            "task_id" to t.id.value,
            "kind" to t.kind.name.lowercase(),
            "active" to t.active,
            "status" to t.status.name.lowercase(),
            "phase" to t.phase.name.lowercase(),
            "total_chapters" to t.chapters.size,
            "started_at" to t.startedAt.toString(),
            "finished_at" to t.finishedAt?.toString(),
            "revision_id" to t.revisionId?.value,
            "message" to t.message,
            "chapters" to t.chapters.map(::chapterEntry),
        ) + counts(t) + usage(t, includeUsage)
    }

    /** 快照里的一章。 */
    private fun chapterEntry(c: ChapterRun): Map<String, Any?> =
        linkedMapOf(
            "chapter_id" to c.order,
            "title" to c.title,
            "status" to chapterStatus(c),
            "reused" to (c.status == ChapterRunStatus.REUSED),
            "units_done" to c.unitsDone,
            "units_total" to c.unitsTotal,
            "last_error" to (c.error ?: ""),
            "warnings" to c.warnings,
        )

    /** SSE progress 事件：章级变化带该章，阶段切换只有 phase 与计数。 */
    fun progress(
        e: AnalysisEvent,
        includeUsage: Boolean,
    ): Map<String, Any?> {
        val t = e.task
        val base = linkedMapOf<String, Any?>()
        e.chapter?.let { c ->
            base["chapter_id"] = c.order
            base["status"] = chapterStatus(c)
            base["retry"] = false
            base["units_done"] = c.unitsDone
            base["units_total"] = c.unitsTotal
            c.error?.let { base["error"] = it }
        }
        e.newPersons?.let { base["new_persons"] = it }
        base["done"] = t.chaptersDone
        base["total"] = t.chapters.size
        base["phase"] = t.phase.name.lowercase()
        return base + counts(t) + usage(t, includeUsage)
    }

    /** SSE done 事件：任务终态；失败章的原因逐章列出，published 表示本次是否产生了新的已发布结果。 */
    fun done(
        t: AnalysisTask?,
        includeUsage: Boolean,
    ): Map<String, Any?> {
        if (t == null) {
            return mapOf("status" to "idle", "phase" to "idle", "chapters_done" to 0, "chapters_failed" to 0, "stopped" to false)
        }
        val failed = t.chapters.filter { it.status == ChapterRunStatus.FAILED }
        return linkedMapOf(
            "task_id" to t.id.value,
            "status" to if (t.status == TaskStatus.COMPLETED) "analyzed" else t.status.name.lowercase(),
            "phase" to t.phase.name.lowercase(),
            "stopped" to (t.status == TaskStatus.CANCELLED),
            "published" to (t.revisionId != null),
            "revision_id" to t.revisionId?.value,
            "message" to t.message,
            "chapters_done" to t.chaptersDone,
            "chapters_failed" to failed.size,
            "chapters_done_ids" to t.chapters.filter { it.succeeded }.map { it.order },
            "chapters_failed_ids" to failed.map { it.order },
            "chapters_partial_ids" to t.chapters.filter { it.succeeded && it.warnings.isNotEmpty() }.map { it.order },
            "errors" to failed.map { mapOf("chapter_id" to it.order, "error" to (it.error ?: "")) },
            "total" to t.chapters.size,
        ) + usage(t, includeUsage)
    }

    /**
     * 章抽取结果。[chapter] 用于把引文区间还原成原文；[revision] 提供局部人物到全书 ID 的映射及本书新类型。
     */
    fun extraction(
        order: Int,
        stored: StoredExtraction,
        chapter: Chapter,
        revision: AnalysisRevision? = null,
    ): Map<String, Any?> {
        val x = stored.extraction
        return linkedMapOf(
            "chapter_id" to order,
            "extraction_id" to x.id.value,
            "task_id" to stored.taskId.value,
            "created_at" to stored.createdAt.toString(),
            "model" to x.provenance.model,
            "prompt_version" to x.provenance.promptVersion,
            "analysis_status" to if (stored.warnings.isEmpty()) "complete" else "partial",
            "warnings" to stored.warnings,
            "summary" to x.summary,
            "persons" to persons(x, revision),
            "relations" to relations(x, chapter, revision),
            "interactions" to
                x.chunks.flatMap { chunk ->
                    chunk.interactions.mapIndexed { index, interaction ->
                        mapOf(
                            "id" to "${chunk.chunkId}:i${index + 1}",
                            "participants" to listOf(interaction.personARef, interaction.personBRef),
                            "description" to interaction.note,
                            "evidence" to evidence(interaction.note, interaction.quotes, chapter),
                        )
                    }
                },
        )
    }

    private fun persons(
        x: ChapterExtraction,
        revision: AnalysisRevision?,
    ): List<Map<String, Any?>> =
        x.chunks.flatMap { it.entities }.map { person ->
            val mappedId = revision?.localPersonRefs?.get(person.ref)?.value
            linkedMapOf(
                "local_id" to person.ref,
                "existing_person_id" to mappedId,
                "basis" to person.role.orEmpty(),
                "profile" to person.role,
                "gender" to person.gender.name.lowercase(),
                "importance" to null,
                "names" to person.names.map {
                    val kind = when (it.kind) {
                        LocalNameKind.CONTEXT -> "context_only"
                        LocalNameKind.APPELLATION -> "stable_appellation"
                        else -> it.kind.name.lowercase()
                    }
                    mapOf("name" to it.name, "kind" to kind, "basis" to person.role.orEmpty())
                },
            )
        }

    private fun relations(
        x: ChapterExtraction,
        chapter: Chapter,
        revision: AnalysisRevision?,
    ): List<Map<String, Any?>> {
        val library = revision?.types ?: BuiltInRelationTypes.library()
        return x.chunks.flatMap { it.relations }.map { rel ->
            val match = library.match(rel.term)
            val reversed = match?.orientation == Orientation.REVERSED
            val type = if (match != null) {
                mapOf("type_id" to match.type.id.value)
            } else {
                mapOf(
                    "new_type" to mapOf(
                        "name" to rel.term, "definition" to rel.note, "hardness" to "medium",
                        "directed" to (rel.directedHint ?: false), "source_role" to null, "target_role" to null,
                    ),
                )
            }
            val uncertain = rel.verdict == LocalVerdict.UNCERTAIN
            linkedMapOf(
                "id" to rel.id,
                "source" to if (reversed) rel.ofRef else rel.personRef,
                "target" to if (reversed) rel.personRef else rel.ofRef,
                "type" to type,
                "description" to rel.note,
                "evidence" to listOf(evidence(rel.note, rel.quotes, chapter)),
                "verdict" to if (uncertain) "undetermined" else rel.verdict.name.lowercase(),
                "undetermined_reason" to if (uncertain) "insufficient_context" else null,
                "assessment_basis" to rel.note,
                "change" to rel.change.name.lowercase(),
            )
        }
    }

    private fun evidence(note: String, quotes: List<TextSpan>, chapter: Chapter): Map<String, Any?> =
        mapOf(
            "note" to note,
            "quotes" to quotes.map { mapOf("start" to it.start, "end" to it.end, "text" to chapter.read(it)) },
        )
}
