/** 管理员用量页签：基于 Ant Design v6 展示全站 KPI、可切换周期的交互式柱状图、额度概览与可搜索排序明细表。 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Col,
  Descriptions,
  Empty,
  Input,
  Progress,
  Row,
  Segmented,
  Skeleton,
  Space,
  Statistic,
  Table,
  Tag,
  Tooltip,
  Typography,
  type TableProps,
} from 'antd'
import {
  BookOutlined,
  FireOutlined,
  ReloadOutlined,
  SettingOutlined,
  ThunderboltOutlined,
  UserOutlined,
} from '@ant-design/icons'
import { getBookUsage, getDailyUsage, getUserUsage, type BookUsage, type UsageDashboard, type UserUsage } from './adminApi'
import { errorMessage } from './adminTheme'

const MIB = 1024 * 1024
const fmt = (n: number) => n.toLocaleString()
const roundMiB = (bytes: number) => Math.round((bytes / MIB) * 100) / 100
const fmtLimit = (n: number, unit: string) => (n > 0 ? `${fmt(n)} ${unit}` : '不限')

function fmtCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}K`
  return String(n)
}

type RangeDays = 7 | 14 | 30

export default function UsagePanel({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [data, setData] = useState<UsageDashboard | null>(null)
  const [users, setUsers] = useState<UserUsage[]>([])
  const [books, setBooks] = useState<BookUsage[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [rangeDays, setRangeDays] = useState<RangeDays>(30)
  const [userQuery, setUserQuery] = useState('')
  const [bookQuery, setBookQuery] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [daily, people, items] = await Promise.all([getDailyUsage(), getUserUsage(), getBookUsage()])
      setData(daily)
      setUsers([...people].sort((a, b) => b.tokens - a.tokens))
      setBooks([...items].sort((a, b) => b.tokens - a.tokens))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const today = data?.daily.at(-1)?.tokens ?? 0
  const total30 = useMemo(() => data?.daily.reduce((sum, d) => sum + d.tokens, 0) ?? 0, [data])
  const avg30 = Math.round(total30 / Math.max(1, data?.daily.length ?? 1))
  const budget = data?.limits.dailyTokenBudget ?? 0
  const budgetPercent = budget > 0 ? Math.min(100, Math.round((today / budget) * 100)) : 0

  const chartSeries = useMemo(() => {
    const list = data?.daily ?? []
    return list.slice(-rangeDays)
  }, [data, rangeDays])

  const chartPeak = useMemo(() => Math.max(0, ...chartSeries.map((d) => d.tokens)), [chartSeries])
  const chartSum = useMemo(() => chartSeries.reduce((s, d) => s + d.tokens, 0), [chartSeries])
  const yTicks = useMemo(() => {
    const top = chartPeak > 0 ? chartPeak : 100
    return [top, Math.round((top * 2) / 3), Math.round(top / 3), 0]
  }, [chartPeak])

  const filteredUsers = useMemo(() => {
    const q = userQuery.trim().toLowerCase()
    return q ? users.filter((u) => u.username.toLowerCase().includes(q)) : users
  }, [users, userQuery])

  const filteredBooks = useMemo(() => {
    const q = bookQuery.trim().toLowerCase()
    return q
      ? books.filter((b) => b.title.toLowerCase().includes(q) || b.username.toLowerCase().includes(q))
      : books
  }, [books, bookQuery])

  const userColumns: TableProps<UserUsage>['columns'] = [
    {
      title: '用户',
      dataIndex: 'username',
      ellipsis: true,
      render: (name: string) => <Typography.Text strong>{name}</Typography.Text>,
    },
    {
      title: '分析字数',
      dataIndex: 'chars',
      align: 'right',
      width: 120,
      sorter: (a, b) => a.chars - b.chars,
      render: (v: number) => <span className="adm-num">{fmt(v)}</span>,
    },
    {
      title: '累计 token',
      dataIndex: 'tokens',
      align: 'right',
      width: 130,
      defaultSortOrder: 'descend',
      sorter: (a, b) => a.tokens - b.tokens,
      render: (v: number) => (
        <Typography.Text strong className="adm-num">
          {fmt(v)}
        </Typography.Text>
      ),
    },
    {
      title: '当前书数',
      dataIndex: 'books',
      align: 'right',
      width: 96,
      sorter: (a, b) => a.books - b.books,
      render: (v: number) => <span className="adm-num">{v}</span>,
    },
  ]

  const bookColumns: TableProps<BookUsage>['columns'] = [
    {
      title: '书名',
      dataIndex: 'title',
      ellipsis: { showTitle: false },
      render: (title: string) => (
        <Tooltip title={title}>
          <Typography.Text>{title}</Typography.Text>
        </Tooltip>
      ),
    },
    {
      title: '所属用户',
      dataIndex: 'username',
      width: 130,
      ellipsis: true,
      render: (u: string) => <Tag variant="filled">{u}</Tag>,
    },
    {
      title: '累计 token',
      dataIndex: 'tokens',
      align: 'right',
      width: 130,
      defaultSortOrder: 'descend',
      sorter: (a, b) => a.tokens - b.tokens,
      render: (v: number) => (
        <Typography.Text strong className="adm-num">
          {fmt(v)}
        </Typography.Text>
      ),
    },
  ]

  const midTick = chartSeries.length > 2 ? chartSeries[Math.floor(chartSeries.length / 2)]?.date : null

  return (
    <div className="adm-container">
      <div className="adm-page-header">
        <div>
          <h2>用量看板</h2>
          <p className="adm-page-desc">
            {data ? `按 ${data.timeZone} 时区与任务开始日汇总，今日统计含运行中任务实时用量。` : '全站模型 token 消耗、用户与书目明细及配额总览。'}
          </p>
        </div>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
          刷新数据
        </Button>
      </div>

      {error && <Alert type="error" showIcon title="加载用量失败" description={error} />}

      {!data && loading ? (
        <Row gutter={[16, 16]}>
          {[0, 1, 2].map((i) => (
            <Col key={i} xs={24} md={8}>
              <Card className="adm-card-elevated">
                <Skeleton active paragraph={{ rows: 2 }} />
              </Card>
            </Col>
          ))}
        </Row>
      ) : (
        data && (
          <>
            <Row gutter={[16, 16]}>
              <Col xs={24} md={8}>
                <Card className="adm-card-elevated" style={{ height: '100%' }}>
                  <Statistic
                    title="今日 token"
                    value={today}
                    prefix={<ThunderboltOutlined style={{ color: 'var(--accent)' }} />}
                  />
                  {budget > 0 ? (
                    <div style={{ marginTop: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--muted)' }}>
                        <span>全站每日额度 {fmt(budget)}</span>
                        <span className="adm-num">已用 {budgetPercent}%</span>
                      </div>
                      <Progress
                        percent={budgetPercent}
                        showInfo={false}
                        size="small"
                        strokeColor={budgetPercent >= 80 ? 'var(--warn)' : 'var(--accent)'}
                        style={{ marginTop: 4, marginBottom: 0 }}
                      />
                    </div>
                  ) : (
                    <Typography.Text type="secondary" style={{ display: 'block', marginTop: 10, fontSize: 12.5 }}>
                      全站每日预算：不限
                    </Typography.Text>
                  )}
                </Card>
              </Col>

              <Col xs={24} md={8}>
                <Card className="adm-card-elevated" style={{ height: '100%' }}>
                  <Statistic
                    title="近 30 天累计 token"
                    value={total30}
                    prefix={<FireOutlined style={{ color: 'var(--warn)' }} />}
                  />
                  <Typography.Text type="secondary" style={{ display: 'block', marginTop: 10, fontSize: 12.5 }}>
                    日均 <span className="adm-num">{fmt(avg30)}</span> · 30 天峰值{' '}
                    <span className="adm-num">{fmt(Math.max(0, ...data.daily.map((d) => d.tokens)))}</span>
                  </Typography.Text>
                </Card>
              </Col>

              <Col xs={24} md={8}>
                <Card className="adm-card-elevated" style={{ height: '100%' }}>
                  <Row gutter={16}>
                    <Col span={12}>
                      <Statistic title="活跃用户" value={users.length} prefix={<UserOutlined style={{ color: 'var(--accent)' }} />} />
                    </Col>
                    <Col span={12}>
                      <Statistic title="书架条目" value={books.length} prefix={<BookOutlined style={{ color: 'var(--muted)' }} />} />
                    </Col>
                  </Row>
                  <Typography.Text type="secondary" style={{ display: 'block', marginTop: 10, fontSize: 12.5 }}>
                    含已删除书架条目的历史结算流水
                  </Typography.Text>
                </Card>
              </Col>
            </Row>

            <Card
              className="adm-card-elevated"
              title={
                <Space wrap>
                  <span>每日 token 趋势</span>
                  <Typography.Text type="secondary" style={{ fontSize: 12.5, fontWeight: 400 }}>
                    区间合计 {fmt(chartSum)} · 峰值 {fmt(chartPeak)}
                  </Typography.Text>
                </Space>
              }
              extra={
                <Segmented<RangeDays>
                  size="small"
                  value={rangeDays}
                  onChange={setRangeDays}
                  options={[
                    { label: '近 7 天', value: 7 },
                    { label: '近 14 天', value: 14 },
                    { label: '近 30 天', value: 30 },
                  ]}
                />
              }
            >
              {chartSeries.length === 0 ? (
                <Empty description="暂无每日用量记录" image={Empty.PRESENTED_IMAGE_SIMPLE} />
              ) : (
                <div className="adm-chart-wrap" role="img" aria-label={`近 ${rangeDays} 天每日 token 柱状图`}>
                  <div className="adm-chart-yaxis" aria-hidden>
                    {yTicks.map((tick, idx) => (
                      <span key={idx}>{fmtCompact(tick)}</span>
                    ))}
                  </div>
                  <div className="adm-chart-plot">
                    <div className="adm-chart-grid" aria-hidden>
                      <span />
                      <span />
                      <span />
                      <span />
                    </div>
                    {chartSeries.map((day, idx) => {
                      const pct = chartPeak > 0 ? Math.max(day.tokens > 0 ? 3 : 0, (day.tokens / chartPeak) * 100) : 0
                      const isToday = idx === chartSeries.length - 1
                      return (
                        <Tooltip
                          key={day.date}
                          title={
                            <div>
                              <div style={{ fontWeight: 600 }}>
                                {day.date}
                                {isToday ? '（今日）' : ''}
                              </div>
                              <div className="adm-num">{fmt(day.tokens)} token</div>
                            </div>
                          }
                        >
                          <div className={`adm-chart-col${isToday ? ' today' : ''}`}>
                            <div
                              className={`adm-chart-bar${day.tokens === 0 ? ' zero' : ''}`}
                              style={{ height: `${pct}%` }}
                            />
                          </div>
                        </Tooltip>
                      )
                    })}
                  </div>
                  <div className="adm-chart-xaxis">
                    <span>{chartSeries[0]?.date}</span>
                    {midTick && <span>{midTick}</span>}
                    <span>{chartSeries.at(-1)?.date}</span>
                  </div>
                </div>
              )}
            </Card>

            <Card
              className="adm-card-elevated"
              title="当前生效配额"
              extra={
                <Button type="link" icon={<SettingOutlined />} onClick={onOpenSettings} style={{ paddingInline: 4 }}>
                  去设置调整
                </Button>
              }
            >
              <Descriptions
                size="small"
                bordered
                column={{ xs: 1, sm: 2, md: 3 }}
                items={[
                  { key: 'books', label: '每人书数', children: <span className="adm-num">{fmtLimit(data.limits.maxBooks, '本')}</span> },
                  { key: 'tokens', label: '每人累计 token', children: <span className="adm-num">{fmtLimit(data.limits.maxTokens, 'token')}</span> },
                  { key: 'chars', label: '每人累计分析', children: <span className="adm-num">{fmtLimit(data.limits.maxAnalysisChars, '字')}</span> },
                  {
                    key: 'file',
                    label: '单个文件上限',
                    children: (
                      <span className="adm-num">
                        {data.limits.maxFileBytes > 0 ? `${roundMiB(data.limits.maxFileBytes)} MiB` : '不限'}
                      </span>
                    ),
                  },
                  { key: 'conc', label: '同时分析任务', children: <span className="adm-num">{fmtLimit(data.limits.maxConcurrentTasks, '本')}</span> },
                  { key: 'daily', label: '全站每日预算', children: <span className="adm-num">{fmtLimit(budget, 'token')}</span> },
                ]}
              />
            </Card>

            <Row gutter={[16, 16]}>
              <Col xs={24} xl={12}>
                <Card
                  className="adm-card-elevated"
                  title="按用户累计"
                  extra={
                    <Input.Search
                      allowClear
                      size="small"
                      placeholder="搜索用户名"
                      style={{ width: 170 }}
                      value={userQuery}
                      onChange={(e) => setUserQuery(e.target.value)}
                    />
                  }
                >
                  <Typography.Paragraph type="secondary" style={{ marginTop: 0, marginBottom: 12, fontSize: 12.5 }}>
                    删书或清空分析不退还已结算累计用量。
                  </Typography.Paragraph>
                  <Table<UserUsage>
                    rowKey="userId"
                    size="small"
                    loading={loading}
                    columns={userColumns}
                    dataSource={filteredUsers}
                    locale={{ emptyText: <Empty description="暂无用户用量" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
                    pagination={{ pageSize: 10, hideOnSinglePage: true, showTotal: (t) => `共 ${t} 位用户` }}
                    scroll={{ x: 460 }}
                  />
                </Card>
              </Col>

              <Col xs={24} xl={12}>
                <Card
                  className="adm-card-elevated"
                  title="按书架条目累计"
                  extra={
                    <Input.Search
                      allowClear
                      size="small"
                      placeholder="搜索书名或用户"
                      style={{ width: 180 }}
                      value={bookQuery}
                      onChange={(e) => setBookQuery(e.target.value)}
                    />
                  }
                >
                  <Typography.Paragraph type="secondary" style={{ marginTop: 0, marginBottom: 12, fontSize: 12.5 }}>
                    私人书目仅统计用量，不提供读取正文或结果的链接。
                  </Typography.Paragraph>
                  <Table<BookUsage>
                    rowKey="itemId"
                    size="small"
                    loading={loading}
                    columns={bookColumns}
                    dataSource={filteredBooks}
                    locale={{ emptyText: <Empty description="暂无条目用量" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
                    pagination={{ pageSize: 10, hideOnSinglePage: true, showTotal: (t) => `共 ${t} 条记录` }}
                    scroll={{ x: 420 }}
                  />
                </Card>
              </Col>
            </Row>
          </>
        )
      )}
    </div>
  )
}
