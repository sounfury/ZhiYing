/** 后台示例书管理卡片：列出管理员本人书架上的书，支持动态绑定或取消公开示例链接标识。 */
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { apiUrl } from '../api'
import { assignExampleBook, getExampleBooks, removeExampleBook, type AdminExampleBook } from './adminApi'

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

const STATUS_LABEL: Record<string, string> = {
  uploaded: '未分析',
  analyzing: '分析中',
  analyzed: '已发布',
  failed: '失败',
  cancelled: '已取消',
}

export default function ExampleBooksCard() {
  const [books, setBooks] = useState<AdminExampleBook[] | null>(null)
  const [error, setError] = useState('')
  const load = useCallback(() => getExampleBooks().then(setBooks).catch((e: unknown) => setError(message(e))), [])
  useEffect(() => { void load() }, [load])

  return <div className="adm-card">
    <div className="adm-card-head">
      <div>
        <h3>示例书</h3>
        <p className="hint">将自己上传并分析好的书设为公开示例，立即对未登录访客开放（只读），不用重启服务；链接标识只能用小写字母、数字与连字符。</p>
      </div>
    </div>
    {error && <p className="adm-note err" role="alert">{error}</p>}
    {!books && !error && <p className="adm-empty" role="status">正在加载书目…</p>}
    {books && books.length === 0 && <p className="adm-empty">当前账号还没有上传书籍，请先在主界面书架上传并分析。</p>}
    {books && books.length > 0 && <div className="adm-table-wrap">
      <table className="adm-table">
        <thead>
          <tr>
            <th>书名</th>
            <th>状态</th>
            <th>示例链接标识（slug）</th>
            <th className="num">操作</th>
          </tr>
        </thead>
        <tbody>
          {books.map((book) => <ExampleRow key={`${book.book_id}:${book.example_slug ?? ''}:${book.published}`} book={book} onChanged={load} />)}
        </tbody>
      </table>
    </div>}
  </div>
}

function ExampleRow({ book, onChanged }: { book: AdminExampleBook; onChanged: () => Promise<void> }) {
  const [slug, setSlug] = useState(book.example_slug ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const isExample = book.example_slug != null
  const dirty = slug.trim().toLowerCase() !== (book.example_slug ?? '')

  const run = async (task: () => Promise<unknown>) => {
    setBusy(true); setError('')
    try { await task(); await onChanged() } catch (e) { setError(message(e)) } finally { setBusy(false) }
  }

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    void run(() => assignExampleBook(book.book_id, slug.trim().toLowerCase()))
  }

  const publicHref = book.example_slug ? apiUrl(`/?example=${encodeURIComponent(book.example_slug)}`) : null

  return <tr>
    <td className="clip" title={book.title}>
      <strong>{book.title}</strong>
      {publicHref && <div><a className="text-link" href={publicHref} target="_blank" rel="noreferrer">/?example={book.example_slug} →</a></div>}
      {error && <p className="adm-note err" role="alert">{error}</p>}
    </td>
    <td>
      <span className={book.published ? 'pill' : isExample ? 'pill warn' : 'pill'}>
        {book.published ? '已公开' : isExample ? '已设为示例（发布后公开）' : STATUS_LABEL[book.status] ?? book.status}
      </span>
    </td>
    <td>
      <form id={`example-form-${book.book_id}`} onSubmit={submit}>
        <input
          type="text"
          aria-label={`${book.title} 示例链接标识`}
          placeholder="例如 brothers-karamazov"
          value={slug}
          onChange={(e) => setSlug(e.target.value)}
          disabled={busy}
        />
      </form>
    </td>
    <td className="num">
      <div className="row-actions">
        <button type="submit" form={`example-form-${book.book_id}`} className="btn primary" disabled={busy || !slug.trim() || !dirty}>
          {isExample ? '更新链接' : '设为示例'}
        </button>
        {isExample && <button type="button" className="btn ghost" disabled={busy} onClick={() => void run(() => removeExampleBook(book.book_id))}>取消示例</button>}
      </div>
    </td>
  </tr>
}
