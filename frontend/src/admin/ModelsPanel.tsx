/** 管理员模型页签：维护 OpenAI 兼容服务商，并为三个分析环节配置服务商、可搜索/自由输入模型、思考开关与连接探测。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  App as AntApp,
  AutoComplete,
  Button,
  Card,
  Col,
  Collapse,
  Drawer,
  Empty,
  Form,
  Input,
  Popconfirm,
  Row,
  Select,
  Skeleton,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  type TableProps,
} from 'antd'
import {
  ApiOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
  SaveOutlined,
  UndoOutlined,
} from '@ant-design/icons'
import {
  createProvider,
  deleteProvider,
  getModels,
  getProviderModels,
  getProviders,
  probeModel,
  saveModel,
  updateProvider,
  type ModelProvider,
  type ModelSetting,
  type ProbeReport,
  type ProviderDraft,
  type ThinkingStyle,
} from './adminApi'
import { errorMessage, useAdminDirty } from './adminTheme'

type CallPoint = ModelSetting['callPoint']

const CALL_POINT_META: Record<CallPoint, { title: string; desc: string }> = {
  READING: { title: '读章抽取', desc: '逐段阅读小说原文，抽取人物、称谓、关系与交流观察' },
  POST_PROCESS: { title: '后处理裁决', desc: '全书实体归并、消歧与不确定关系的调和判断' },
  AFFILIATION: { title: '团体归纳', desc: '结合社区拓扑与章节摘要，命名并验真正式团体' },
}

const THINKING_STYLE_OPTIONS: { value: ThinkingStyle; label: string; desc: string }[] = [
  {
    value: 'AUTO',
    label: '自动识别（推荐）',
    desc: '直连已知厂商按对应扩展字段，中转站 / Magpie / OpenAI 优先走标准 reasoning_effort，遇 400 自动降级',
  },
  { value: 'REASONING_EFFORT', label: 'OpenAI 标准（reasoning_effort）', desc: '发送 reasoning_effort = medium / none（适用 Magpie、OpenAI、OpenRouter 等）' },
  { value: 'DEEPSEEK', label: 'DeepSeek / 方舟 / 智谱（thinking.type）', desc: '请求体写入 thinking.type = enabled / disabled' },
  { value: 'ENABLE_THINKING', label: '通义 / 硅基流动 / vLLM（enable_thinking）', desc: '请求体写入 enable_thinking = true / false' },
  { value: 'NONE', label: '强制不发送思考参数', desc: '忽略思考开关，不在请求体附加任何思考控制字段' },
]

const THINKING_OVERRIDE_LABEL: Record<Exclude<ThinkingStyle, 'AUTO'>, string> = {
  REASONING_EFFORT: 'reasoning_effort',
  DEEPSEEK: 'thinking.type',
  ENABLE_THINKING: 'enable_thinking',
  NONE: '已禁发思考参数',
}

const PROBE_CHECK_LABEL: Record<string, string> = {
  chat: '对话连通性',
  structured_output: '结构化 JSON 输出',
  tool_call: '工具调用',
}

type ProviderModelsState = {
  loading: boolean
  items: string[]
  error?: string
}

type ProbeEntry = {
  key: string
  report: ProbeReport
}

const settingKey = (s: ModelSetting) => `${s.providerId ?? ''}::${s.model.trim()}::${s.thinking ? '1' : '0'}`
const isSettingDirty = (draft: ModelSetting, saved: ModelSetting) =>
  draft.providerId !== saved.providerId || draft.model !== saved.model || draft.thinking !== saved.thinking

const formatElapsed = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`)

export default function ModelsPanel() {
  const { message } = AntApp.useApp()
  const [savedModels, setSavedModels] = useState<ModelSetting[]>([])
  const [drafts, setDrafts] = useState<Record<string, ModelSetting>>({})
  const [providers, setProviders] = useState<ModelProvider[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [savingPoint, setSavingPoint] = useState<Record<string, boolean>>({})
  const [savingAll, setSavingAll] = useState(false)
  const [probingPoint, setProbingPoint] = useState<Record<string, boolean>>({})
  const [reports, setReports] = useState<Record<string, ProbeEntry>>({})
  const [modelsCache, setModelsCache] = useState<Record<string, ProviderModelsState>>({})
  const fetchedProvidersRef = useRef<Set<string>>(new Set())

  // 服务商抽屉状态：null 关闭，'new' 新增，其余为编辑中的 providerId
  const [drawerMode, setDrawerMode] = useState<string | null>(null)
  const [drawerBusy, setDrawerBusy] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState<string[]>([])
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [providerForm] = Form.useForm<ProviderDraft>()

  const loadAll = useCallback(async () => {
    setLoadError('')
    try {
      const [m, p] = await Promise.all([getModels(), getProviders()])
      setSavedModels(m)
      setDrafts(Object.fromEntries(m.map((item) => [item.callPoint, item])))
      setProviders(p)
    } catch (e) {
      setLoadError(errorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  /** 按服务商去重拉取模型列表；三个环节共用同一服务商时仅发一次请求。 */
  const fetchProviderModels = useCallback(async (providerId: string, force = false) => {
    if (!providerId) return
    if (!force && fetchedProvidersRef.current.has(providerId)) return
    fetchedProvidersRef.current.add(providerId)
    setModelsCache((prev) => ({
      ...prev,
      [providerId]: { loading: true, items: prev[providerId]?.items ?? [] },
    }))
    try {
      const items = await getProviderModels(providerId)
      setModelsCache((prev) => ({ ...prev, [providerId]: { loading: false, items } }))
    } catch (e) {
      setModelsCache((prev) => ({
        ...prev,
        [providerId]: { loading: false, items: [], error: errorMessage(e) },
      }))
    }
  }, [])

  const providerIds = useMemo(() => new Set(providers.map((p) => p.id)), [providers])

  // 当任一环节选择了某个有效服务商且尚未缓存时触发一次拉取
  useEffect(() => {
    const needed = new Set<string>()
    for (const s of Object.values(drafts)) {
      if (s.providerId && providerIds.has(s.providerId)) needed.add(s.providerId)
    }
    needed.forEach((id) => {
      void fetchProviderModels(id, false)
    })
  }, [drafts, providerIds, fetchProviderModels])

  const dirtyPoints = useMemo(
    () =>
      savedModels
        .filter((saved) => {
          const draft = drafts[saved.callPoint]
          return draft ? isSettingDirty(draft, saved) : false
        })
        .map((s) => s.callPoint),
    [savedModels, drafts],
  )

  useAdminDirty('models', dirtyPoints.length > 0)

  const updateDraft = (callPoint: CallPoint, patch: Partial<ModelSetting>) => {
    setDrafts((prev) => {
      const cur = prev[callPoint]
      if (!cur) return prev
      return { ...prev, [callPoint]: { ...cur, ...patch } }
    })
  }

  const revertDraft = (callPoint: CallPoint) => {
    const saved = savedModels.find((m) => m.callPoint === callPoint)
    if (!saved) return
    setDrafts((prev) => ({ ...prev, [callPoint]: saved }))
  }

  const applyToAll = (source: ModelSetting) => {
    if (!source.providerId || !source.model.trim()) {
      message.warning('请先为当前环节选择服务商并填写模型名称')
      return
    }
    setDrafts((prev) => {
      const next = { ...prev }
      for (const s of savedModels) {
        next[s.callPoint] = {
          ...next[s.callPoint],
          providerId: source.providerId,
          model: source.model.trim(),
          thinking: source.thinking,
        }
      }
      return next
    })
    message.info('已复制到全部环节，请点击「保存全部」生效')
  }

  const handleSaveOne = async (callPoint: CallPoint) => {
    const draft = drafts[callPoint]
    if (!draft) return
    if (!draft.providerId || !draft.model.trim()) {
      message.warning('请先选择服务商并填写模型名称')
      return
    }
    setSavingPoint((prev) => ({ ...prev, [callPoint]: true }))
    try {
      await saveModel({ ...draft, model: draft.model.trim() })
      const latest = await getModels()
      const current = latest.find((m) => m.callPoint === callPoint)
      if (current) {
        setSavedModels((prev) => prev.map((m) => (m.callPoint === callPoint ? current : m)))
        setDrafts((prev) => ({ ...prev, [callPoint]: current }))
      }
      message.success(`「${CALL_POINT_META[callPoint].title}」配置已保存`)
    } catch (e) {
      message.error(`保存失败：${errorMessage(e)}`)
    } finally {
      setSavingPoint((prev) => ({ ...prev, [callPoint]: false }))
    }
  }

  const handleSaveAll = async () => {
    if (!dirtyPoints.length) return
    const invalid = dirtyPoints.find((cp) => {
      const d = drafts[cp]
      return !d?.providerId || !d.model.trim()
    })
    if (invalid) {
      message.warning(`「${CALL_POINT_META[invalid].title}」尚未选择服务商或模型名称`)
      return
    }
    setSavingAll(true)
    try {
      for (const cp of dirtyPoints) {
        const d = drafts[cp]
        await saveModel({ ...d, model: d.model.trim() })
      }
      const latest = await getModels()
      setSavedModels(latest)
      setDrafts(Object.fromEntries(latest.map((m) => [m.callPoint, m])))
      message.success(`已保存 ${dirtyPoints.length} 项模型配置`)
    } catch (e) {
      message.error(`批量保存失败：${errorMessage(e)}`)
    } finally {
      setSavingAll(false)
    }
  }

  const handleProbe = async (callPoint: CallPoint) => {
    const draft = drafts[callPoint]
    if (!draft?.providerId || !draft.model.trim()) return
    const normalized = { ...draft, model: draft.model.trim() }
    const key = settingKey(normalized)
    setProbingPoint((prev) => ({ ...prev, [callPoint]: true }))
    try {
      const report = await probeModel(normalized)
      setReports((prev) => ({ ...prev, [callPoint]: { key, report } }))
      if (report.passed) {
        message.success(`「${CALL_POINT_META[callPoint].title}」连接测试通过`)
      } else {
        message.warning(`「${CALL_POINT_META[callPoint].title}」连接测试未完全通过，请查看报告`)
      }
    } catch (e) {
      message.error(`测试请求失败：${errorMessage(e)}`)
    } finally {
      setProbingPoint((prev) => ({ ...prev, [callPoint]: false }))
    }
  }

  // 服务商管理
  const openAddProvider = () => {
    providerForm.resetFields()
    providerForm.setFieldsValue({ name: '', baseUrl: '', apiKey: '', thinkingStyle: 'AUTO' })
    setAdvancedOpen([])
    setDrawerMode('new')
  }

  const openEditProvider = (provider: ModelProvider) => {
    providerForm.setFieldsValue({
      name: provider.name,
      baseUrl: provider.baseUrl,
      apiKey: '',
      thinkingStyle: provider.thinkingStyle,
    })
    setAdvancedOpen(provider.thinkingStyle !== 'AUTO' ? ['advanced'] : [])
    setDrawerMode(provider.id)
  }

  const submitProvider = async (values: ProviderDraft) => {
    setDrawerBusy(true)
    try {
      const payload: ProviderDraft = {
        name: values.name.trim(),
        baseUrl: values.baseUrl.trim(),
        apiKey: (values.apiKey ?? '').trim(),
        thinkingStyle: values.thinkingStyle ?? 'AUTO',
      }
      if (drawerMode === 'new') {
        await createProvider(payload)
        message.success(`已新增服务商「${payload.name}」`)
      } else if (drawerMode) {
        await updateProvider(drawerMode, payload)
        // 仅刷新被修改服务商的模型列表缓存，不清空其他服务商
        fetchedProvidersRef.current.delete(drawerMode)
        message.success(`已更新服务商「${payload.name}」`)
        if (Object.values(drafts).some((d) => d.providerId === drawerMode)) {
          void fetchProviderModels(drawerMode, true)
        }
      }
      const latestProviders = await getProviders()
      setProviders(latestProviders)
      setDrawerMode(null)
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setDrawerBusy(false)
    }
  }

  const handleDeleteProvider = async (provider: ModelProvider) => {
    setDeletingId(provider.id)
    try {
      await deleteProvider(provider.id)
      fetchedProvidersRef.current.delete(provider.id)
      setModelsCache((prev) => {
        const next = { ...prev }
        delete next[provider.id]
        return next
      })
      const [latestModels, latestProviders] = await Promise.all([getModels(), getProviders()])
      setSavedModels(latestModels)
      setProviders(latestProviders)
      setDrafts((prev) => {
        const next = { ...prev }
        for (const m of latestModels) {
          if (next[m.callPoint]?.providerId === provider.id) {
            next[m.callPoint] = m
          }
        }
        return next
      })
      message.success(`已删除服务商「${provider.name}」`)
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setDeletingId(null)
    }
  }

  const providerRefsMap = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const m of savedModels) {
      if (!m.providerId) continue
      const list = map.get(m.providerId) ?? []
      list.push(CALL_POINT_META[m.callPoint].title)
      map.set(m.providerId, list)
    }
    return map
  }, [savedModels])

  const providerColumns: TableProps<ModelProvider>['columns'] = [
    {
      title: '服务商名称',
      dataIndex: 'name',
      width: 240,
      render: (name: string, record) => {
        const usedBy = providerRefsMap.get(record.id) ?? []
        const overrideLabel = record.thinkingStyle !== 'AUTO' ? THINKING_OVERRIDE_LABEL[record.thinkingStyle] : null
        return (
          <Space orientation="vertical" size={4}>
            <Typography.Text strong>{name}</Typography.Text>
            {(usedBy.length > 0 || overrideLabel) && (
              <Space size={4} wrap>
                {usedBy.map((label) => (
                  <Tag key={label} color="green" variant="filled" style={{ marginInlineEnd: 0, fontSize: 11 }}>
                    {label}
                  </Tag>
                ))}
                {overrideLabel && (
                  <Tooltip title="高级设置中已手动覆盖思考参数协议">
                    <Tag color="default" variant="outlined" style={{ marginInlineEnd: 0, fontSize: 11 }}>
                      手动：{overrideLabel}
                    </Tag>
                  </Tooltip>
                )}
              </Space>
            )}
          </Space>
        )
      },
    },
    {
      title: '服务地址（Base URL）',
      dataIndex: 'baseUrl',
      ellipsis: true,
      render: (url: string) => (
        <Typography.Text code copyable={{ text: url }} ellipsis={{ tooltip: url }}>
          {url}
        </Typography.Text>
      ),
    },
    {
      title: '密钥',
      dataIndex: 'keyHint',
      width: 120,
      render: (hint: string) => (
        <Tag variant="outlined" style={{ fontFamily: 'var(--mono)' }}>
          ••••{hint}
        </Tag>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 150,
      align: 'right',
      render: (_, record) => {
        const usedBy = providerRefsMap.get(record.id) ?? []
        return (
          <Space size={4}>
            <Button size="small" type="text" icon={<EditOutlined />} onClick={() => openEditProvider(record)}>
              编辑
            </Button>
            <Popconfirm
              title={`删除服务商「${record.name}」？`}
              description={
                usedBy.length > 0
                  ? `当前被「${usedBy.join('、')}」使用，删除后对应环节将变为未配置。`
                  : '删除后无法恢复。'
              }
              okText="确认删除"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={() => void handleDeleteProvider(record)}
            >
              <Button size="small" type="text" danger icon={<DeleteOutlined />} loading={deletingId === record.id}>
                删除
              </Button>
            </Popconfirm>
          </Space>
        )
      },
    },
  ]

  return (
    <div className="adm-container">
      <div className="adm-page-header">
        <div>
          <h2>模型配置</h2>
          <p className="adm-page-desc">管理 OpenAI 兼容模型服务商，并为三个分析环节分别指定模型与思考开关。</p>
        </div>
        <Space wrap>
          {dirtyPoints.length > 0 && (
            <Button type="primary" icon={<SaveOutlined />} loading={savingAll} onClick={() => void handleSaveAll()}>
              保存全部修改（{dirtyPoints.length}）
            </Button>
          )}
          <Button
            icon={<ReloadOutlined />}
            loading={loading}
            disabled={dirtyPoints.length > 0}
            onClick={() => {
              setLoading(true)
              void loadAll()
            }}
          >
            刷新
          </Button>
        </Space>
      </div>

      <Alert
        type="info"
        showIcon
        title="配置生效与秒传说明"
        description="修改仅对之后启动的分析生效，正在运行的任务保持启动时快照。更换模型名或思考开关后原整书结果不可秒传；仅更换服务商且模型名不变时仍可秒传。任一环节未配置时无法启动分析。"
      />

      {loadError && <Alert type="error" showIcon title="加载模型配置失败" description={loadError} />}

      {loading ? (
        <Row gutter={[16, 16]}>
          {[0, 1, 2].map((i) => (
            <Col key={i} xs={24} lg={12} xl={8}>
              <Card className="adm-card-elevated">
                <Skeleton active paragraph={{ rows: 5 }} />
              </Card>
            </Col>
          ))}
        </Row>
      ) : (
        <>
          {providers.length === 0 && (
            <Alert
              type="warning"
              showIcon
              title="尚未配置任何模型服务商"
              description="系统没有内置服务商，请先新增至少一个 OpenAI 兼容服务商，再为各分析环节分配模型。"
              action={
                <Button size="small" type="primary" icon={<PlusOutlined />} onClick={openAddProvider}>
                  立即新增
                </Button>
              }
            />
          )}

          <Row gutter={[16, 16]}>
            {savedModels.map((saved) => {
              const draft = drafts[saved.callPoint] ?? saved
              const dirty = isSettingDirty(draft, saved)
              const saving = Boolean(savingPoint[saved.callPoint]) || savingAll
              const probing = Boolean(probingPoint[saved.callPoint])
              const cache = draft.providerId ? modelsCache[draft.providerId] : undefined
              const reportEntry = reports[saved.callPoint]
              const currentKey = settingKey(draft)
              const reportStale = reportEntry ? reportEntry.key !== currentKey : false

              return (
                <Col key={saved.callPoint} xs={24} lg={12} xl={8}>
                  <CallPointCard
                    saved={saved}
                    draft={draft}
                    dirty={dirty}
                    saving={saving}
                    probing={probing}
                    providers={providers}
                    modelsState={cache}
                    report={reportEntry?.report ?? null}
                    reportStale={reportStale}
                    onChange={(patch) => updateDraft(saved.callPoint, patch)}
                    onRefreshModels={() => draft.providerId && void fetchProviderModels(draft.providerId, true)}
                    onSave={() => void handleSaveOne(saved.callPoint)}
                    onRevert={() => revertDraft(saved.callPoint)}
                    onProbe={() => void handleProbe(saved.callPoint)}
                    onApplyAll={() => applyToAll(draft)}
                  />
                </Col>
              )
            })}
          </Row>

          <Card
            className="adm-card-elevated"
            title={
              <Space>
                <span>模型服务商</span>
                <Tag variant="filled">{providers.length}</Tag>
              </Space>
            }
            extra={
              <Button type="primary" ghost icon={<PlusOutlined />} onClick={openAddProvider}>
                新增服务商
              </Button>
            }
          >
            <Typography.Paragraph type="secondary" style={{ marginTop: 0, marginBottom: 16, fontSize: 13 }}>
              支持所有 OpenAI 兼容协议的服务。API Key 使用服务端主密钥 AES-GCM 加密存储，保存后仅展示末尾 4 位。
            </Typography.Paragraph>
            {providers.length === 0 ? (
              <Empty description="暂无模型服务商" image={Empty.PRESENTED_IMAGE_SIMPLE}>
                <Button type="primary" icon={<PlusOutlined />} onClick={openAddProvider}>
                  新增第一个服务商
                </Button>
              </Empty>
            ) : (
              <Table<ModelProvider>
                rowKey="id"
                columns={providerColumns}
                dataSource={providers}
                pagination={false}
                scroll={{ x: 720 }}
              />
            )}
          </Card>
        </>
      )}

      <Drawer
        title={drawerMode === 'new' ? '新增模型服务商' : '编辑模型服务商'}
        open={drawerMode !== null}
        onClose={() => !drawerBusy && setDrawerMode(null)}
        size={460}
        destroyOnHidden
        extra={
          <Space>
            <Button onClick={() => setDrawerMode(null)} disabled={drawerBusy}>
              取消
            </Button>
            <Button type="primary" loading={drawerBusy} onClick={() => providerForm.submit()}>
              {drawerMode === 'new' ? '确认新增' : '保存修改'}
            </Button>
          </Space>
        }
      >
        <Form<ProviderDraft> form={providerForm} layout="vertical" onFinish={(v) => void submitProvider(v)}>
          <Form.Item
            label="服务商名称"
            name="name"
            rules={[{ required: true, whitespace: true, message: '请输入服务商名称' }]}
          >
            <Input maxLength={40} placeholder="例如 DeepSeek 官方 / 硅基流动" disabled={drawerBusy} />
          </Form.Item>

          <Form.Item
            label="服务地址（Base URL）"
            name="baseUrl"
            extra="填写到 /v1 为止（例如 https://api.deepseek.com/v1），不要附带 /chat/completions。"
            rules={[
              { required: true, whitespace: true, message: '请输入服务地址' },
              { type: 'url', message: '请输入合法的 http(s) 地址' },
            ]}
          >
            <Input placeholder="https://api.example.com/v1" disabled={drawerBusy} />
          </Form.Item>

          <Form.Item
            label="API Key"
            name="apiKey"
            extra={drawerMode === 'new' ? '将加密保存，页面不会回显明文。' : '留空则保留原加密密钥不变。'}
            rules={drawerMode === 'new' ? [{ required: true, whitespace: true, message: '请输入 API Key' }] : []}
          >
            <Input.Password
              autoComplete="new-password"
              placeholder={drawerMode === 'new' ? 'sk-...' : '留空保留原密钥'}
              disabled={drawerBusy}
            />
          </Form.Item>

          <Collapse
            ghost
            size="small"
            activeKey={advancedOpen}
            onChange={(keys) => setAdvancedOpen(Array.isArray(keys) ? keys.map(String) : [String(keys)])}
            style={{ marginTop: 8, background: 'var(--panel-2)', borderRadius: 8 }}
            items={[
              {
                key: 'advanced',
                forceRender: true,
                label: (
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                    高级设置 · 思考参数协议（默认自动识别）
                  </Typography.Text>
                ),
                children: (
                  <Form.Item
                    label="思考参数覆盖"
                    name="thinkingStyle"
                    style={{ marginBottom: 4 }}
                    extra="默认无需设置：系统自动按服务商地址和模型匹配协议，并在上游拒绝参数时自动降级；仅在特殊私有网关识别不准时手动指定。"
                  >
                    <Select
                      disabled={drawerBusy}
                      options={THINKING_STYLE_OPTIONS.map((o) => ({
                        value: o.value,
                        label: o.label,
                        desc: o.desc,
                      }))}
                      optionRender={(opt) => (
                        <div>
                          <div>{opt.data.label}</div>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {opt.data.desc}
                          </Typography.Text>
                        </div>
                      )}
                    />
                  </Form.Item>
                ),
              },
            ]}
          />
        </Form>
      </Drawer>
    </div>
  )
}

type CallPointCardProps = {
  saved: ModelSetting
  draft: ModelSetting
  dirty: boolean
  saving: boolean
  probing: boolean
  providers: ModelProvider[]
  modelsState?: ProviderModelsState
  report: ProbeReport | null
  reportStale: boolean
  onChange: (patch: Partial<ModelSetting>) => void
  onRefreshModels: () => void
  onSave: () => void
  onRevert: () => void
  onProbe: () => void
  onApplyAll: () => void
}

const EMPTY_MODELS: string[] = []

function CallPointCard({
  saved,
  draft,
  dirty,
  saving,
  probing,
  providers,
  modelsState,
  report,
  reportStale,
  onChange,
  onRefreshModels,
  onSave,
  onRevert,
  onProbe,
  onApplyAll,
}: CallPointCardProps) {
  const meta = CALL_POINT_META[draft.callPoint]
  const provider = providers.find((p) => p.id === draft.providerId)
  const items = modelsState?.items ?? EMPTY_MODELS

  // 当输入框内容与已有模型完全一致时展示完整候选列表，便于一键换选；否则做不区分大小写子串过滤
  const autoOptions = useMemo(() => {
    const q = draft.model.trim().toLowerCase()
    const filtered = !q || items.includes(draft.model) ? items : items.filter((id) => id.toLowerCase().includes(q))
    return filtered.map((id) => ({ value: id, label: id }))
  }, [items, draft.model])

  const statusTag = dirty ? (
    <Tag color="warning" variant="filled">
      未保存
    </Tag>
  ) : saved.configured ? (
    <Tag color="success" variant="filled">
      已配置
    </Tag>
  ) : (
    <Tag color="error" variant="filled">
      未配置
    </Tag>
  )

  const listHint = !draft.providerId
    ? '先选择服务商以拉取可用模型'
    : modelsState?.loading
      ? '正在拉取服务商模型列表…'
      : modelsState?.error
        ? `列表拉取失败（${modelsState.error}），可直接手填模型名`
        : items.length > 0
          ? `共 ${items.length} 个模型，支持关键词搜索或自由手填`
          : '服务商未返回列表，请直接手填模型名'

  const locked = saving || probing

  return (
    <Card
      className="adm-card-elevated"
      style={{ height: '100%' }}
      styles={{ body: { display: 'flex', flexDirection: 'column', gap: 14 } }}
      title={meta.title}
      extra={
        <Space size={6}>
          {statusTag}
          <Tooltip title="将当前配置复制到全部三个环节">
            <Button
              size="small"
              type="text"
              icon={<CopyOutlined />}
              disabled={locked || !draft.providerId || !draft.model.trim()}
              onClick={onApplyAll}
              aria-label="应用到全部环节"
            />
          </Tooltip>
        </Space>
      }
    >
      <Typography.Text type="secondary" style={{ fontSize: 12.5, marginTop: -4, minHeight: 38 }}>
        {meta.desc}
      </Typography.Text>

      <Form layout="vertical">
        <Form.Item label="服务商" style={{ marginBottom: 14 }}>
          <Select
            placeholder="请选择服务商"
            value={provider ? draft.providerId : undefined}
            disabled={locked || providers.length === 0}
            onChange={(val) => onChange({ providerId: val, model: '' })}
            options={providers.map((p) => ({ value: p.id, label: p.name }))}
          />
        </Form.Item>

        <Form.Item
          label={
            <Space size={6}>
              <span>模型名称</span>
              {draft.providerId && (
                <Tooltip title="重新拉取该服务商的模型列表">
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0, height: 'auto', fontSize: 12 }}
                    icon={<ReloadOutlined spin={modelsState?.loading} />}
                    disabled={locked || modelsState?.loading}
                    onClick={onRefreshModels}
                  >
                    刷新列表
                  </Button>
                </Tooltip>
              )}
            </Space>
          }
          extra={<span style={{ fontSize: 12 }}>{listHint}</span>}
          style={{ marginBottom: 14 }}
        >
          <AutoComplete
            value={draft.model}
            options={autoOptions}
            allowClear
            disabled={locked || !draft.providerId}
            placeholder={draft.providerId ? '搜索下拉模型，或直接输入模型 ID' : '请先选择服务商'}
            onChange={(val) => onChange({ model: val })}
          />
        </Form.Item>

        <Form.Item style={{ marginBottom: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 500 }}>思考模式</div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {provider && provider.thinkingStyle === 'NONE'
                  ? '当前服务商已在高级设置中禁发思考参数'
                  : '开启后自动按服务商协议请求推理（不支持时自动降级）'}
              </Typography.Text>
            </div>
            <Switch
              checked={draft.thinking}
              disabled={locked}
              onChange={(checked) => onChange({ thinking: checked })}
            />
          </div>
        </Form.Item>
      </Form>

      <Space wrap style={{ paddingTop: 4 }}>
        <Button type="primary" icon={<SaveOutlined />} disabled={!dirty || probing} loading={saving} onClick={onSave}>
          保存
        </Button>
        <Button
          icon={<ApiOutlined />}
          disabled={saving || !draft.providerId || !draft.model.trim()}
          loading={probing}
          onClick={onProbe}
        >
          {probing ? '测试中…' : '测试连接'}
        </Button>
        {dirty && (
          <Tooltip title="还原为已保存配置">
            <Button type="text" icon={<UndoOutlined />} disabled={locked} onClick={onRevert}>
              还原
            </Button>
          </Tooltip>
        )}
      </Space>

      {report && (
        <div
          style={{
            borderTop: '1px solid var(--line)',
            paddingTop: 12,
            opacity: reportStale ? 0.65 : 1,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Space size={6}>
              {report.passed ? (
                <CheckCircleFilled style={{ color: 'var(--accent)' }} />
              ) : (
                <CloseCircleFilled style={{ color: 'var(--err)' }} />
              )}
              <Typography.Text strong style={{ fontSize: 13 }}>
                {report.passed ? '连接检查通过' : '连接检查失败'}
              </Typography.Text>
            </Space>
            <Space size={4}>
              {reportStale && (
                <Tag color="warning" variant="filled" style={{ marginInlineEnd: 0, fontSize: 11 }}>
                  配置已变更
                </Tag>
              )}
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {formatElapsed(Math.max(0, ...report.checks.map((c) => c.elapsedMs)))}
              </Typography.Text>
            </Space>
          </div>

          <div className="adm-probe-list">
            {report.checks.map((check) => (
              <div key={check.check} className="adm-probe-row">
                <div className="adm-probe-main">
                  <Space size={6} wrap>
                    {check.passed ? (
                      <CheckCircleFilled style={{ color: 'var(--accent)', fontSize: 12 }} />
                    ) : (
                      <CloseCircleFilled style={{ color: 'var(--err)', fontSize: 12 }} />
                    )}
                    <span>{PROBE_CHECK_LABEL[check.check] ?? check.check}</span>
                    {check.failure && (
                      <Tag color="error" variant="filled" style={{ marginInlineEnd: 0, fontSize: 11 }}>
                        {check.failure}
                      </Tag>
                    )}
                  </Space>
                  {check.detail && <span className="adm-probe-detail">{check.detail}</span>}
                </div>
                <Space orientation="vertical" size={2} align="end" style={{ flexShrink: 0 }}>
                  <Typography.Text type="secondary" className="adm-num" style={{ fontSize: 12 }}>
                    {formatElapsed(check.elapsedMs)}
                  </Typography.Text>
                  {check.usage?.total ? (
                    <Typography.Text type="secondary" className="adm-num" style={{ fontSize: 11 }}>
                      {check.usage.total} tok
                    </Typography.Text>
                  ) : null}
                </Space>
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  )
}
