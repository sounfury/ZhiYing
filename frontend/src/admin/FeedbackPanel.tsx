/** 后台反馈页签：支持按书目、问题类别、关键词多维筛选与 JSONL 导出，公开示例书支持直接跳转定位。 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Empty,
  Input,
  Select,
  Skeleton,
  Space,
  Tag,
  Typography,
} from 'antd'
import { DownloadOutlined, ExportOutlined, ReloadOutlined } from '@ant-design/icons'
import { apiUrl } from '../api'
import { bookLink } from '../bookLinks'
import { ALL_BOOK_FOCUS } from '../types'
import {
  FEEDBACK_CATEGORIES,
  exportFeedback,
  getFeedback,
  type AdminFeedback,
  type FeedbackCategory,
} from '../feedback/feedbackApi'
import { errorMessage } from './adminTheme'

const CATEGORY_COLOR: Record<FeedbackCategory, string> = {
  DUPLICATE_PERSON: 'orange',
  WRONG_RELATION: 'volcano',
  WRONG_GROUP: 'gold',
  MISSING: 'blue',
  OTHER: 'purple',
}

const TARGET_KIND_LABEL: Record<AdminFeedback['feedback']['targetKind'], string> = {
  PERSON: '人物',
  RELATION: '关系',
  GROUP: '势力',
  GENERAL: '产品',
}

function targetLink(row: AdminFeedback): string | null {
  if (!row.exampleSlug || !row.targetExists) return null
  const f = row.feedback
  const person = f.targetKind === 'PERSON' ? f.targetRef : f.targetKind === 'RELATION' ? f.targetRef?.split('/')[0] : null
  if (!person) return null
  return bookLink(
    new URL(apiUrl('/'), window.location.origin).toString(),
    { book_id: f.itemId!, example_slug: row.exampleSlug },
    ALL_BOOK_FOCUS,
    person,
  )
}

export default function FeedbackPanel() {
  const { message } = AntApp.useApp()
  const [rows, setRows] = useState<AdminFeedback[]>([])
  const [book, setBook] = useState('')
  const [category, setCategory] = useState<string>('')
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [exporting, setExporting] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await getFeedback()
      setRows(data)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const books = useMemo(
    () => new Map(rows.filter((row) => row.feedback.itemId).map((row) => [row.feedback.itemId!, row.feedback.bookTitle!])),
    [rows],
  )

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter((row) => {
      const f = row.feedback
      if (book === '__general__') {
        if (f.itemId !== null) return false
      } else if (book && f.itemId !== book) {
        return false
      }
      if (category === '__none__') {
        if (f.category !== null) return false
      } else if (category && f.category !== category) {
        return false
      }
      if (q) {
        const hay = `${f.targetLabel ?? ''} ${f.note ?? ''} ${f.bookTitle ?? ''} ${f.scope ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [rows, book, category, query])

  const groups = useMemo(() => {
    const map = new Map<string, AdminFeedback[]>()
    for (const row of filteredRows) {
      const key = row.feedback.itemId ?? ''
      const list = map.get(key) ?? []
      list.push(row)
      map.set(key, list)
    }
    return [...map.entries()]
  }, [filteredRows])

  const handleExport = async () => {
    setExporting(true)
    try {
      await exportFeedback(book === '__general__' ? '' : book)
      message.success('反馈 JSONL 导出已开始')
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="adm-container">
      <div className="adm-page-header">
        <div>
          <h2>用户反馈</h2>
          <p className="adm-page-desc">
            查看用户对人物、关系、势力或整体产品提交的反馈快照，共 {rows.length} 条
            {filteredRows.length !== rows.length ? `（当前筛选命中 ${filteredRows.length} 条）` : ''}。
          </p>
        </div>
        <Space wrap>
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
            刷新
          </Button>
          <Button icon={<DownloadOutlined />} disabled={loading || rows.length === 0} loading={exporting} onClick={() => void handleExport()}>
            导出 JSONL
          </Button>
        </Space>
      </div>

      {error && <Alert type="error" showIcon title="加载反馈失败" description={error} />}

      <Card className="adm-card-elevated" styles={{ body: { padding: '14px 18px' } }}>
        <Space wrap size={12} style={{ width: '100%' }}>
          <Select
            aria-label="按书筛选"
            style={{ width: 220 }}
            value={book}
            onChange={setBook}
            options={[
              { value: '', label: '全部书目（含产品反馈）' },
              { value: '__general__', label: '仅产品通用反馈' },
              ...[...books].map(([id, title]) => ({ value: id, label: title })),
            ]}
          />
          <Select
            aria-label="按类别筛选"
            style={{ width: 170 }}
            value={category}
            onChange={setCategory}
            options={[
              { value: '', label: '全部类别' },
              ...(Object.entries(FEEDBACK_CATEGORIES) as [FeedbackCategory, string][]).map(([k, v]) => ({ value: k, label: v })),
              { value: '__none__', label: '未选类别' },
            ]}
          />
          <Input.Search
            allowClear
            placeholder="搜索对象名、反馈内容或范围…"
            style={{ width: 260 }}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {(book || category || query) && (
            <Button
              type="link"
              onClick={() => {
                setBook('')
                setCategory('')
                setQuery('')
              }}
            >
              清空筛选
            </Button>
          )}
        </Space>
      </Card>

      {loading && rows.length === 0 ? (
        <Card className="adm-card-elevated">
          <Skeleton active paragraph={{ rows: 4 }} />
        </Card>
      ) : groups.length === 0 ? (
        <Card className="adm-card-elevated">
          <Empty
            description={rows.length === 0 ? '暂无用户反馈' : '没有符合当前筛选条件的反馈'}
            image={Empty.PRESENTED_IMAGE_SIMPLE}
          />
        </Card>
      ) : (
        groups.map(([id, group]) => (
          <Card
            key={id || 'general'}
            className="adm-card-elevated"
            title={
              <Space>
                <span>{id ? group[0].feedback.bookTitle : '产品反馈'}</span>
                <Tag variant="filled">{group.length} 条</Tag>
              </Space>
            }
          >
            <Space orientation="vertical" size={0} style={{ width: '100%' }}>
              {group.map((row, idx) => {
                const f = row.feedback
                const link = targetLink(row)
                return (
                  <article
                    key={f.id}
                    style={{
                      padding: idx === 0 ? '0 0 14px' : idx === group.length - 1 ? '14px 0 0' : '14px 0',
                      borderTop: idx === 0 ? 'none' : '1px solid var(--line)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                      <Space size={8} wrap>
                        <Tag variant="outlined" style={{ marginInlineEnd: 0 }}>
                          {TARGET_KIND_LABEL[f.targetKind]}
                        </Tag>
                        <Typography.Text strong style={{ fontSize: 14.5 }}>
                          {f.targetLabel || '整个产品'}
                        </Typography.Text>
                        {f.category ? (
                          <Tag color={CATEGORY_COLOR[f.category]} variant="filled" style={{ marginInlineEnd: 0 }}>
                            {FEEDBACK_CATEGORIES[f.category]}
                          </Tag>
                        ) : (
                          <Tag color="default" variant="filled" style={{ marginInlineEnd: 0 }}>
                            未选类别
                          </Tag>
                        )}
                      </Space>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        <time dateTime={f.createdAt}>{new Date(f.createdAt).toLocaleString()}</time>
                      </Typography.Text>
                    </div>

                    {f.note && (
                      <Typography.Paragraph
                        style={{
                          margin: 0,
                          padding: '8px 12px',
                          borderRadius: 8,
                          background: 'var(--panel-2)',
                          whiteSpace: 'pre-wrap',
                          overflowWrap: 'anywhere',
                        }}
                      >
                        {f.note}
                      </Typography.Paragraph>
                    )}

                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {[f.scope && `范围：${f.scope}`, f.revisionId && `版本：${f.revisionId.slice(0, 12)}`]
                          .filter(Boolean)
                          .join(' · ') || '无附加范围快照'}
                      </Typography.Text>
                      {link ? (
                        <Typography.Link href={link} target="_blank" rel="noreferrer" style={{ fontSize: 12.5 }}>
                          在图谱中查看当前结果 <ExportOutlined style={{ fontSize: 11 }} />
                        </Typography.Link>
                      ) : row.exampleSlug && (f.targetKind === 'PERSON' || f.targetKind === 'RELATION') ? (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          该对象在当前已发布结果中已不存在
                        </Typography.Text>
                      ) : f.itemId && !row.exampleSlug ? (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          私有书仅展示反馈内容
                        </Typography.Text>
                      ) : null}
                    </div>
                  </article>
                )
              })}
            </Space>
          </Card>
        ))
      )}
    </div>
  )
}
