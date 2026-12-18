// 管理员示例书管理接口：列出本人可设为示例的书，动态绑定或取消公开示例链接标识。
package com.zhiying.web.books

import com.fasterxml.jackson.annotation.JsonProperty
import com.zhiying.application.account.Accounts
import com.zhiying.application.analyze.run.AnalysisQueries
import com.zhiying.application.error.AppException
import com.zhiying.application.error.ErrorCode
import com.zhiying.application.library.BookOverview
import com.zhiying.application.library.BookRepository
import com.zhiying.application.library.ExampleBooks
import com.zhiying.application.library.ShelfItems
import com.zhiying.domain.account.Account
import com.zhiying.domain.library.BookId
import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.DeleteMapping
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestAttribute
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController

@RestController
@RequestMapping("/api/admin/examples")
class ExampleBooksController(
    private val accounts: Accounts,
    private val books: BookRepository,
    private val items: ShelfItems,
    private val examples: ExampleBooks,
    private val analysis: AnalysisQueries,
) {
    /** 列出管理员本人书架上的书与当前已设示例书，按是否示例与导入时间排序。 */
    @GetMapping
    fun list(
        @RequestAttribute("user") user: Account,
    ): List<AdminExampleBookResponse> {
        val admin = accounts.requireAdministrator(user)
        val own = books.listBooks(admin.id)
        val existingExamples = examples.existingIds().map(items::overview)
        return (own + existingExamples)
            .distinctBy { it.itemId }
            .sortedWith(compareByDescending<BookOverview> { examples.slug(it.itemId) != null }.thenByDescending { it.importedAt })
            .map { toResponse(it) }
    }

    /** 将管理员名下（或已是示例）的书设为示例书并绑定固定链接标识。 */
    @PutMapping("/{bookId}")
    fun assign(
        @RequestAttribute("user") user: Account,
        @PathVariable bookId: String,
        @RequestBody body: AssignExampleRequest,
    ): AdminExampleBookResponse {
        val admin = accounts.requireAdministrator(user)
        val id = BookId(bookId)
        requireManageable(admin, id)
        examples.assign(id, body.slug.orEmpty(), admin.id)
        return toResponse(items.overview(id))
    }

    /** 取消指定书的示例书设置。 */
    @DeleteMapping("/{bookId}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    fun remove(
        @RequestAttribute("user") user: Account,
        @PathVariable bookId: String,
    ) {
        val admin = accounts.requireAdministrator(user)
        val id = BookId(bookId)
        requireManageable(admin, id)
        examples.remove(id, admin.id)
    }

    /** 严禁把其他普通用户的私有书设为或改为示例书。 */
    private fun requireManageable(
        admin: Account,
        id: BookId,
    ) {
        val item = items.get(id)
        if (item.userId != admin.id && examples.slug(id) == null) {
            throw AppException(ErrorCode.FORBIDDEN, "只能将自己上传的书设为示例书")
        }
    }

    private fun toResponse(overview: BookOverview): AdminExampleBookResponse {
        val id = overview.itemId
        return AdminExampleBookResponse(
            bookId = id.value,
            title = overview.book.title,
            author = overview.book.author.orEmpty(),
            status =
                analysis
                    .bookStatus(id)
                    .state.name
                    .lowercase(),
            exampleSlug = examples.slug(id),
            published = examples.isPublished(id),
        )
    }
}

data class AssignExampleRequest(
    val slug: String? = null,
)

data class AdminExampleBookResponse(
    @JsonProperty("book_id") val bookId: String,
    val title: String,
    val author: String,
    val status: String,
    @JsonProperty("example_slug") val exampleSlug: String?,
    val published: Boolean,
)
