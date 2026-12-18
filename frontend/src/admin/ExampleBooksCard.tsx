/** 后台示例书管理卡片：使用 Ant Design 表格管理公开示例链接标识，支持实时格式校验与即时公开。 */
import { useCallback, useEffect, useState } from 'react'
import { Alert, App as AntApp, Button, Card, Empty, Input, Popconfirm, Space, Table, Tag, Typography, type TableProps } from 'antd'
import { ExportOutlined, LinkOutlined, ReloadOutlined, SaveOutlined, StopOutlined } from '@ant-design/icons'
import { apiUrl } from '../api'
import { assignExampleBook, getExampleBooks, removeExampleBook, type AdminExampleBook } from './adminApi'
import { errorMessage, useAdminDirty } from './adminTheme'

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const STATUS_META: Record<string, { label: string; color: string }> = {
  uploaded: { label: '未分析', color: 'default' },
  analyzing: { label: '分析中', color: 'processing' },
  analyzed: { label: '已发布', color: 'cyan' },
  failed: { label: '分析失败', color: 'error' },
  cancelled: { label: '已取消', color: 'default' },
}

export default function ExampleBooksCard() {
  const { message } = AntApp.useApp()
  const [books, setBooks] = useState<AdminExampleBook[] | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const list = await getExampleBooks()
      setBooks(list)
      setDrafts(Object.fromEntries(list.map((b) => [b.book_id, b.example_slug ?? ''])))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const anyDirty = Boolean(
    books?.some((b) => (drafts[b.book_id] ?? '').trim().toLowerCase() !== (b.example_slug ?? '')),
  )
  useAdminDirty('settings-examples', anyDirty)

  const handleAssign = async (book: AdminExampleBook) => {
    const normalized = (drafts[book.book_id] ?? '').trim().toLowerCase()
    if (!SLUG_RE.test(normalized)) {
      message.warning('链接标识只能包含小写字母、数字和连字符，且不能以连字符开头或结尾')
      return
    }
    setBusyId(book.book_id)
    try {
      await assignExampleBook(book.book_id, normalized)
      message.success(`《${book.title}》示例链接已保存`)
      await load()
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setBusyId(null)
    }
  }

  const handleRemove = async (book: AdminExampleBook) => {
    setBusyId(book.book_id)
    try {
      await removeExampleBook(book.book_id)
      message.success(`已取消《${book.title}》的公开示例状态`)
      await load()
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setBusyId(null)
    }
  }

  const columns: TableProps<AdminExampleBook>['columns'] = [
    {
      title: '书目',
      dataIndex: 'title',
      width: 280,
      render: (title: string, record) => {
        const publicHref = record.example_slug ? apiUrl(`/?example=${encodeURIComponent(record.example_slug)}`) : null
        return (
          <Space orientation="vertical" size={2}>
            <Typography.Text strong>{title}</Typography.Text>
            {record.author && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {record.author}
              </Typography.Text>
            )}
            {publicHref && (
              <Typography.Link href={publicHref} target="_blank" rel="noreferrer" style={{ fontSize: 12 }}>
                /?example={record.example_slug} <ExportOutlined style={{ fontSize: 11 }} />
              </Typography.Link>
            )}
          </Space>
        )
      },
    },
    {
      title: '公开状态',
      dataIndex: 'status',
      width: 170,
      render: (_status: string, record) => {
        if (record.published) {
          return (
            <Tag color="success" variant="filled">
              已公开展示
            </Tag>
          )
        }
        if (record.example_slug) {
          return (
            <Tag color="warning" variant="filled">
              已设示例（发布后公开）
            </Tag>
          )
        }
        const meta = STATUS_META[record.status] ?? { label: record.status, color: 'default' }
        return (
          <Tag color={meta.color} variant="filled">
            {meta.label}
          </Tag>
        )
      },
    },
    {
      title: '示例链接标识（slug）',
      key: 'slug',
      width: 300,
      render: (_, record) => {
        const value = drafts[record.book_id] ?? ''
        const trimmed = value.trim().toLowerCase()
        const invalid = trimmed.length > 0 && !SLUG_RE.test(trimmed)
        return (
          <div>
            <Input
              aria-label={`${record.title} 示例链接标识`}
              prefix={<LinkOutlined style={{ color: 'var(--muted)' }} />}
              placeholder="例如 brothers-karamazov"
              value={value}
              status={invalid ? 'error' : undefined}
              disabled={busyId === record.book_id}
              onChange={(e) => setDrafts((prev) => ({ ...prev, [record.book_id]: e.target.value }))}
              onPressEnter={() => {
                if (trimmed && !invalid && trimmed !== (record.example_slug ?? '')) {
                  void handleAssign(record)
                }
              }}
            />
            {invalid && (
              <Typography.Text type="danger" style={{ fontSize: 11.5 }}>
                仅支持小写字母、数字和连字符
              </Typography.Text>
            )}
          </div>
        )
      },
    },
    {
      title: '操作',
      key: 'actions',
      width: 190,
      align: 'right',
      render: (_, record) => {
        const trimmed = (drafts[record.book_id] ?? '').trim().toLowerCase()
        const isExample = record.example_slug != null
        const dirty = trimmed !== (record.example_slug ?? '')
        const invalid = trimmed.length > 0 && !SLUG_RE.test(trimmed)
        const busy = busyId === record.book_id

        return (
          <Space size={6}>
            <Button
              size="small"
              type="primary"
              icon={<SaveOutlined />}
              loading={busy}
              disabled={!trimmed || !dirty || invalid}
              onClick={() => void handleAssign(record)}
            >
              {isExample ? '更新链接' : '设为示例'}
            </Button>
            {isExample && (
              <Popconfirm
                title={`取消《${record.title}》的公开示例？`}
                description="访客将无法再通过该公开链接浏览此书。"
                okText="确认取消"
                cancelText="保留"
                onConfirm={() => void handleRemove(record)}
              >
                <Button size="small" type="text" danger icon={<StopOutlined />} disabled={busy}>
                  取消
                </Button>
              </Popconfirm>
            )}
          </Space>
        )
      },
    },
  ]

  const publishedCount = books?.filter((b) => b.published).length ?? 0

  return (
    <Card
      className="adm-card-elevated"
      title={
        <Space>
          <span>公开示例书</span>
          {books && <Tag color={publishedCount > 0 ? 'success' : 'default'} variant="filled">已公开 {publishedCount} 本</Tag>}
        </Space>
      }
      extra={
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
          刷新书目
        </Button>
      }
    >
      <Typography.Paragraph type="secondary" style={{ marginTop: 0, marginBottom: 16, fontSize: 13 }}>
        将管理员本人书架上已分析发布的书设为公开示例，立即对未登录访客只读开放，无需重启服务。链接标识仅允许小写字母、数字与连字符。
      </Typography.Paragraph>

      {error && <Alert type="error" showIcon title="加载示例书失败" description={error} style={{ marginBottom: 16 }} />}

      {!loading && books?.length === 0 ? (
        <Empty description="当前管理员账号还没有上传书籍，请先在主界面书架上传并分析。" image={Empty.PRESENTED_IMAGE_SIMPLE} />
      ) : (
        <Table<AdminExampleBook>
          rowKey="book_id"
          loading={loading}
          columns={columns}
          dataSource={books ?? []}
          pagination={false}
          scroll={{ x: 860 }}
        />
      )}
    </Card>
  )
}
