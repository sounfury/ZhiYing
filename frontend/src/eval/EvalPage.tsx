/**
 * 评测页（后台评测页签，DESIGN §7、PRD §8）：与后台其他页签共享 Ant Design 纸墨页头与控件，
 * 编排「发起准备 → 订阅分析进度 → 自动评分 → 刷新运行列表」全流程，报告详情由 ReportView 呈现。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App as AntApp, Button, Card, Col, Empty, Progress, Row, Select, Space, Tag, Tooltip, Typography } from 'antd'
import { CheckSquareOutlined, PlayCircleOutlined } from '@ant-design/icons'
import { getAnalysisTask, getRelationTypes, subscribeAnalysisProgress, type ProgressEvent } from '../api'
import { getRun, listRuns, listSuites, prepareSuite, scoreSuite, type EvalRun, type EvalRunSummary, type EvalSuite } from './evalApi'
import { ReportView, type Pane } from './ReportView'
import { formatDuration, formatTime, formatTokens } from './format'
import './eval.css'

const PHASE_LABEL: Record<string, string> = {
  preparing: '准备中',
  reading: '读章',
  post_processing: '后处理',
  inducing_affiliations: '团体归纳',
  publishing: '发布',
  finished: '已结束',
}

type EvalProgress = { phase: string; done: number; total: number; tokens: number }

export default function EvalPage() {
  const { modal, message } = AntApp.useApp()
  const [suites, setSuites] = useState<EvalSuite[]>([])
  const [suiteName, setSuiteName] = useState<string | null>(null)
  const [runs, setRuns] = useState<EvalRunSummary[]>([])
  const [runId, setRunId] = useState<string | null>(null)
  const [run, setRun] = useState<EvalRun | null>(null)
  const [previous, setPrevious] = useState<EvalRun | null>(null)
  const [typeNames, setTypeNames] = useState<Map<string, string>>(new Map())
  const [pane, setPane] = useState<Pane>('overview')
  const [progress, setProgress] = useState<EvalProgress | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const closeProgress = useRef<(() => void) | null>(null)

  const suite = suites.find((s) => s.name === suiteName) ?? null

  const refreshSuites = useCallback(async () => {
    const list = await listSuites()
    setSuites(list)
    setSuiteName((cur) => cur ?? list[0]?.name ?? null)
    return list
  }, [])

  const refreshRuns = useCallback(async (name: string, select?: string) => {
    const list = await listRuns(name)
    setRuns(list)
    setRunId(select ?? list[0]?.id ?? null)
  }, [])

  const score = useCallback(
    async (name: string) => {
      setBusy('正在评分…')
      try {
        const created = await scoreSuite(name)
        await refreshRuns(name, created.id)
        await refreshSuites()
        message.success('评分完成，已生成新的评测记录')
      } finally {
        setBusy(null)
      }
    },
    [refreshRuns, refreshSuites, message],
  )

  /** 订阅评测书的分析进度；发布了新结果就自动评分。 */
  const follow = useCallback(
    (name: string, bookId: string, total: number) => {
      closeProgress.current?.()
      setProgress({ phase: 'preparing', done: 0, total, tokens: 0 })
      closeProgress.current = subscribeAnalysisProgress(bookId, {
        onProgress: (e: ProgressEvent) =>
          setProgress((p) => ({
            phase: e.phase ?? p?.phase ?? '',
            done: e.done ?? p?.done ?? 0,
            total: e.total ?? p?.total ?? total,
            tokens: e.total_tokens ?? p?.tokens ?? 0,
          })),
        onDone: (d) => {
          setProgress(null)
          closeProgress.current = null
          if (d.published) void score(name).catch((e) => setError(String(e.message ?? e)))
          else setError(`分析未发布新结果：${d.message ?? d.status}`)
        },
        onError: (m) => setError(m),
      })
    },
    [score],
  )

  useEffect(() => {
    refreshSuites().catch((e) => setError(e.message))
    return () => closeProgress.current?.()
  }, [refreshSuites])

  // 换评测集：载入运行列表；评测书正在分析（例如刷新了页面）就接上进度
  useEffect(() => {
    if (!suite) return
    refreshRuns(suite.name).catch((e) => setError(e.message))
    if (!suite.book_id) return
    let cancelled = false
    getAnalysisTask(suite.book_id)
      .then((t) => {
        if (!cancelled && t.active) follow(suite.name, suite.book_id!, t.total_chapters ?? t.chapters.length)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
    // 只在评测集或其书变化时执行
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suite?.name, suite?.book_id])

  // 选中运行：载入报告、上一次运行（算差值）与类型名
  useEffect(() => {
    if (!suiteName || !runId) {
      setRun(null)
      setPrevious(null)
      return
    }
    let cancelled = false
    const index = runs.findIndex((r) => r.id === runId)
    const prevId = index >= 0 ? runs[index + 1]?.id : undefined
    Promise.all([getRun(suiteName, runId), prevId ? getRun(suiteName, prevId) : Promise.resolve(null)])
      .then(([r, p]) => {
        if (cancelled) return
        setRun(r)
        setPrevious(p)
        getRelationTypes(r.book_id)
          .then((types) => !cancelled && setTypeNames(new Map(types.map((t) => [t.predicate, t.label]))))
          .catch(() => {})
      })
      .catch((e) => !cancelled && setError(e.message))
    return () => {
      cancelled = true
    }
  }, [suiteName, runId, runs])

  const onReanalyze = () => {
    if (!suite) return
    modal.confirm({
      title: `重新分析并评测《${suite.book ?? suite.name}》？`,
      content: '将清空该评测书现有的分析结果并整书重跑（会调用当前生效模型并产生费用），完成后自动评分。',
      okText: '确认重跑',
      cancelText: '取消',
      onOk: async () => {
        setError(null)
        setBusy('正在准备…')
        try {
          const prepared = await prepareSuite(suite.name)
          await refreshSuites()
          follow(suite.name, prepared.book_id, prepared.total_chapters)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(null)
        }
      },
    })
  }

  const onScoreNow = () => {
    if (!suite) return
    setError(null)
    score(suite.name).catch((e) => setError(e.message))
  }

  const runOptions = useMemo(
    () =>
      runs.map((r, i) => {
        const older = runs[i + 1]
        const delta = older ? r.score - older.score : 0
        return {
          value: r.id,
          label: runLabel(r, older),
          run: r,
          delta,
        }
      }),
    [runs],
  )

  const locked = progress !== null || !!busy
  const progressPct = progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0

  return (
    <div className="ev">
      <div className="adm-page-header">
        <div>
          <h2>评测中心</h2>
          <p className="adm-page-desc">用标准标注集量化评估人物识别、关系召回与精度，对比不同模型与提示词版本表现。</p>
        </div>
        {suite && !suite.error && (
          <Space wrap>
            <Tooltip title="不调用模型，直接给该评测书当前已发布结果评分">
              <Button icon={<CheckSquareOutlined />} disabled={locked || !suite.book_id} loading={busy === '正在评分…'} onClick={onScoreNow}>
                评测当前结果
              </Button>
            </Tooltip>
            <Button
              type="primary"
              icon={<PlayCircleOutlined />}
              disabled={locked}
              loading={busy === '正在准备…'}
              onClick={onReanalyze}
            >
              重新分析并评测
            </Button>
          </Space>
        )}
      </div>

      <Card className="adm-card-elevated" styles={{ body: { padding: '14px 18px' } }}>
        <Row gutter={[16, 12]} align="middle">
          <Col xs={24} md={9}>
            <Space orientation="vertical" size={4} style={{ width: '100%' }}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                评测集
              </Typography.Text>
              <Select
                style={{ width: '100%' }}
                placeholder="（没有评测集）"
                value={suiteName ?? undefined}
                disabled={suites.length === 0}
                onChange={(val) => setSuiteName(val)}
                options={suites.map((s) => ({
                  value: s.name,
                  label: `${s.book ?? s.name}${s.chapter_count ? `（${s.chapter_count} 章）` : ''}`,
                }))}
              />
            </Space>
          </Col>
          <Col xs={24} md={15}>
            <Space orientation="vertical" size={4} style={{ width: '100%' }}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                运行记录（共 {runs.length} 次）
              </Typography.Text>
              <Select
                style={{ width: '100%' }}
                placeholder="（还没有运行记录）"
                value={runId ?? undefined}
                disabled={runs.length === 0}
                onChange={(val) => setRunId(val)}
                options={runOptions}
                optionRender={(opt) => {
                  const r = opt.data.run
                  const delta = opt.data.delta
                  return (
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                      <Space size={6} wrap>
                        <Typography.Text strong className="adm-num">
                          {r.score.toFixed(1)} 分
                        </Typography.Text>
                        {Math.abs(delta) >= 0.05 && (
                          <Tag color={delta > 0 ? 'success' : 'error'} variant="filled" style={{ marginInlineEnd: 0, fontSize: 11 }}>
                            {delta > 0 ? '+' : ''}
                            {delta.toFixed(1)}
                          </Tag>
                        )}
                        {r.task_kind === 'RERUN' && (
                          <Tag color="blue" variant="filled" style={{ marginInlineEnd: 0, fontSize: 11 }}>
                            单章重跑
                          </Tag>
                        )}
                      </Space>
                      <Typography.Text type="secondary" className="adm-num" style={{ fontSize: 12 }}>
                        {[
                          formatTime(r.created_at),
                          r.total_tokens != null ? `${formatTokens(r.total_tokens)} tok` : '',
                          r.duration_seconds != null ? formatDuration(r.duration_seconds) : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </Typography.Text>
                    </div>
                  )
                }}
              />
            </Space>
          </Col>
        </Row>
      </Card>

      {suite?.error && <Alert type="error" showIcon title="评测集读取失败" description={suite.error} />}
      {error && <Alert type="error" showIcon closable title={error} onClose={() => setError(null)} />}

      {progress && (
        <Card className="adm-card-elevated" styles={{ body: { padding: '14px 18px' } }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 6 }}>
            <Typography.Text strong>
              正在分析：{PHASE_LABEL[progress.phase] ?? progress.phase} · {progress.done}/{progress.total} 章
            </Typography.Text>
            <Typography.Text type="secondary" className="adm-num" style={{ fontSize: 12.5 }}>
              已用 {formatTokens(progress.tokens)} token，完成后自动评分
            </Typography.Text>
          </div>
          <Progress percent={progressPct} status="active" strokeColor="var(--accent)" style={{ marginBottom: 0 }} />
        </Card>
      )}

      {run ? (
        <ReportView run={run} previous={previous} typeNames={typeNames} pane={pane} onPane={setPane} />
      ) : (
        <Card className="adm-card-elevated">
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              suite
                ? '还没有运行记录：点「重新分析并评测」跑一次，或对已有结果「评测当前结果」。'
                : '当前评测目录暂无可用评测集。'
            }
          />
        </Card>
      )}
    </div>
  )
}

/** 运行记录选中态简洁文案：分数、较上次差值、时间、用量。 */
function runLabel(r: EvalRunSummary, older?: EvalRunSummary) {
  const delta = older ? r.score - older.score : 0
  const parts = [`${r.score.toFixed(1)} 分${Math.abs(delta) >= 0.05 ? `（${delta > 0 ? '+' : ''}${delta.toFixed(1)}）` : ''}`, formatTime(r.created_at)]
  if (r.task_kind === 'RERUN') parts.push('单章重跑后')
  if (r.total_tokens != null) parts.push(`${formatTokens(r.total_tokens)} token`)
  if (r.duration_seconds != null) parts.push(formatDuration(r.duration_seconds))
  return parts.join(' · ')
}
