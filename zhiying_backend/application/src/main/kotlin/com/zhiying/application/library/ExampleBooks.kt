// 示例书目录与访问规则：公开已发布版本，管理员可在后台动态设为/取消示例书，示例不能删除或清空。
package com.zhiying.application.library

import com.zhiying.application.analyze.run.BookAnalysisStatus
import com.zhiying.application.error.AppException
import com.zhiying.application.error.ErrorCode
import com.zhiying.application.graphquery.RevisionStore
import com.zhiying.application.settings.AppSettings
import com.zhiying.application.settings.SettingsJson
import com.zhiying.domain.library.BookId
import org.springframework.stereotype.Service

private val EXAMPLE_SLUG_PATTERN = Regex("[a-z0-9]+(?:-[a-z0-9]+)*")
private const val EXAMPLE_SETTINGS_GROUP = "examples"

/** 由基础设施装配；固定 slug 对应条目 ID，调整书 ID 不改变宣传链接。 */
data class ExampleSettings(
    val books: Map<String, String>,
) {
    init {
        require(books.keys.all { it.matches(EXAMPLE_SLUG_PATTERN) }) { "示例链接名称只能用小写字母、数字与连字符" }
        require(books.values.all { it.isNotBlank() } && books.values.distinct().size == books.size) { "示例书 ID 不能为空或重复" }
    }
}

@Service
class ExampleBooks(
    private val settings: ExampleSettings,
    private val revisions: RevisionStore,
    private val items: ShelfItems,
    private val shelves: ShelfItemStore,
    private val store: AppSettings,
    private val json: SettingsJson,
) {
    private fun effectiveBooks(): Map<String, String> {
        val merged = LinkedHashMap(settings.books)
        for ((slug, raw) in store.list(EXAMPLE_SETTINGS_GROUP)) {
            val itemId = (json.decode(raw) as? String)?.trim().orEmpty()
            if (itemId.isEmpty()) {
                merged.remove(slug)
            } else {
                merged.entries.removeIf { it.value == itemId }
                merged[slug] = itemId
            }
        }
        return merged
    }

    fun slug(id: BookId): String? =
        effectiveBooks()
            .entries
            .firstOrNull { it.value == id.value }
            ?.key

    fun ids(): List<BookId> = effectiveBooks().values.map(::BookId)

    fun existingIds(): List<BookId> = ids().filter { shelves.find(it) != null }

    fun isPublished(id: BookId): Boolean = slug(id) != null && shelves.find(id)?.let { revisions.publishedId(it.bookId) } != null

    /** 把指定书架条目设为示例书并绑定固定链接标识；同一本书改绑会清理旧标识，冲突则拒绝。 */
    @Synchronized
    fun assign(
        id: BookId,
        rawSlug: String,
        actorId: String,
    ): String {
        val slug = rawSlug.trim().lowercase()
        if (!slug.matches(EXAMPLE_SLUG_PATTERN)) {
            throw AppException(ErrorCode.INVALID_ARGUMENT, "示例链接标识只能用小写字母、数字与连字符（如 brothers-karamazov）")
        }
        val current = effectiveBooks()
        val holder = current[slug]
        if (holder != null && holder != id.value) {
            throw AppException(ErrorCode.INVALID_ARGUMENT, "示例链接标识「$slug」已被其他书占用")
        }
        val previous = current.entries.firstOrNull { it.value == id.value }?.key
        if (previous != null && previous != slug) {
            clearSlug(previous, actorId)
        }
        store.put(EXAMPLE_SETTINGS_GROUP, slug, json.encode(id.value), actorId)
        return slug
    }

    /** 取消指定书架条目的示例书身份；若来自静态配置则写入空值覆盖。 */
    @Synchronized
    fun remove(
        id: BookId,
        actorId: String,
    ) {
        val currentSlug = slug(id) ?: return
        clearSlug(currentSlug, actorId)
    }

    private fun clearSlug(
        slug: String,
        actorId: String,
    ) {
        if (slug in settings.books) {
            store.put(EXAMPLE_SETTINGS_GROUP, slug, json.encode(""), actorId)
        } else {
            store.delete(EXAMPLE_SETTINGS_GROUP, slug)
        }
    }

    fun requireRemovable(id: BookId) {
        if (slug(id) != null) throw AppException(ErrorCode.READ_ONLY, "示例书不能删除或清空分析")
    }

    /** 维护任务不会改变访客看到的状态或已读章范围。 */
    fun publishedStatus(id: BookId): BookAnalysisStatus {
        val revision = revisions.findPublished(items.resultBookId(id)) ?: throw AppException(ErrorCode.NOT_FOUND)
        return BookAnalysisStatus(
            state = BookAnalysisStatus.State.ANALYZED,
            chaptersDone = revision.analyzedChapters.mapNotNull { revision.chapterOrder[it] }.sorted(),
        )
    }
}
