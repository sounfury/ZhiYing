/** 管理员设置页签：按子页签管理用量额度、各步骤提示词及参数（含默认值预览与确认重置）和公开示例书。 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Col,
  Collapse,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Row,
  Skeleton,
  Space,
  Tabs,
  Tag,
  Typography,
} from 'antd'
import {
  BookOutlined,
  EyeOutlined,
  FileTextOutlined,
  ReloadOutlined,
  RollbackOutlined,
  SaveOutlined,
  SlidersOutlined,
  UndoOutlined,
} from '@ant-design/icons'
import { getSettings, resetSetting, saveSetting, type SettingGroup, type SettingItem } from './adminApi'
import { errorMessage, useAdminDirty } from './adminTheme'
import ExampleBooksCard from './ExampleBooksCard'

const MIB = 1024 * 1024

const QUOTA_UNITS: Record<string, string> = {
  max_books: '本',
  max_tokens: 'token',
  max_analysis_chars: '字',
  max_file_bytes: 'MiB',
  max_concurrent_tasks: '本',
  daily_token_budget: 'token',
}

const PARAM_UNITS: Record<string, string> = {
  read_window_chars: '字',
  min_groups: '个',
  max_groups: '个',
}

const toNumericValue = (item: SettingItem, v: number | string): number =>
  item.type === 'bytes' ? Math.round((Number(v) / MIB) * 100) / 100 : Number(v)

const toBackendValue = (item: SettingItem, v: number | string): number | string =>
  item.type === 'prompt' ? String(v) : item.type === 'bytes' ? Math.round(Number(v) * MIB) : Number(v)

const settingStatusTag = (dirty: boolean, overridden: boolean) =>
  dirty ? (
    <Tag color="warning" variant="filled">
      未保存
    </Tag>
  ) : overridden ? (
    <Tag color="processing" variant="filled">
      已修改
    </Tag>
  ) : (
    <Tag color="default" variant="filled">
      默认
    </Tag>
  )

export default function SettingsPanel() {
  const { message } = AntApp.useApp()
  const [groups, setGroups] = useState<SettingGroup[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [activeSubTab, setActiveSubTab] = useState('quota')

  const load = useCallback(async () => {
    setError('')
    try {
      const data = await getSettings()
      setGroups(data)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const quotaGroup = useMemo(() => groups?.find((g) => g.group === 'quota'), [groups])
  const paramsGroup = useMemo(() => groups?.find((g) => g.group === 'params'), [groups])
  const promptGroup = useMemo(() => groups?.find((g) => g.group === 'prompt'), [groups])

  const quotaOverridden = quotaGroup?.items.filter((i) => i.overridden).length ?? 0
  const promptOverridden =
    (promptGroup?.items.filter((i) => i.overridden).length ?? 0) +
    (paramsGroup?.items.filter((i) => i.overridden).length ?? 0)

  const handleRefresh = async () => {
    setLoading(true)
    await load()
    message.success('设置已刷新')
  }

  return (
    <div className="adm-container">
      <div className="adm-page-header">
        <div>
          <h2>系统设置</h2>
          <p className="adm-page-desc">调整全站与个人用量上限、各阶段提示词及参数，以及对外公开的示例书目。</p>
        </div>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void handleRefresh()}>
          刷新
        </Button>
      </div>

      <Alert
        type="info"
        showIcon
        title="热更新与版本规则"
        description="所有设置保存后立即对之后的上传与新任务生效，无需重启服务；运行中的任务继续使用启动时快照。修改提示词或提示词参数后，原结果不再参与秒传，继续分析时受影响的章将重新读取。"
      />

      {error && <Alert type="error" showIcon title="加载设置失败" description={error} />}

      {loading && !groups ? (
        <Card className="adm-card-elevated">
          <Skeleton active paragraph={{ rows: 6 }} />
        </Card>
      ) : (
        <Tabs
          activeKey={activeSubTab}
          onChange={setActiveSubTab}
          items={[
            {
              key: 'quota',
              label: (
                <Space size={6}>
                  <SlidersOutlined />
                  <span>用量额度</span>
                  {quotaOverridden > 0 && (
                    <Tag color="processing" variant="filled" style={{ marginInlineEnd: 0, fontSize: 11 }}>
                      已改 {quotaOverridden}
                    </Tag>
                  )}
                </Space>
              ),
              children: quotaGroup ? <QuotaSection items={quotaGroup.items} onReload={load} /> : null,
            },
            {
              key: 'prompts',
              label: (
                <Space size={6}>
                  <FileTextOutlined />
                  <span>提示词与参数</span>
                  {promptOverridden > 0 && (
                    <Tag color="processing" variant="filled" style={{ marginInlineEnd: 0, fontSize: 11 }}>
                      已改 {promptOverridden}
                    </Tag>
                  )}
                </Space>
              ),
              children: promptGroup ? (
                <PromptsSection
                  prompts={promptGroup.items}
                  params={paramsGroup?.items ?? []}
                  onReload={load}
                />
              ) : null,
            },
            {
              key: 'examples',
              label: (
                <Space size={6}>
                  <BookOutlined />
                  <span>公开示例书</span>
                </Space>
              ),
              children: <ExampleBooksCard />,
            },
          ]}
        />
      )}
    </div>
  )
}

/** 用量额度分组：整组统一保存，每项独立展示单位、默认值与恢复默认确认。 */
function QuotaSection({ items, onReload }: { items: SettingItem[]; onReload: () => Promise<void> }) {
  const { message } = AntApp.useApp()
  const [drafts, setDrafts] = useState<Record<string, number | null>>({})
  const [saving, setSaving] = useState(false)
  const [resettingKey, setResettingKey] = useState<string | null>(null)

  useEffect(() => {
    setDrafts(Object.fromEntries(items.map((item) => [item.key, toNumericValue(item, item.value)])))
  }, [items])

  const dirtyItems = useMemo(
    () =>
      items.filter((item) => {
        const cur = drafts[item.key]
        return cur !== null && cur !== undefined && cur !== toNumericValue(item, item.value)
      }),
    [items, drafts],
  )

  useAdminDirty('settings-quota', dirtyItems.length > 0)

  const handleSaveAll = async () => {
    if (!dirtyItems.length) return
    setSaving(true)
    try {
      for (const item of dirtyItems) {
        const val = drafts[item.key]
        if (val === null || val === undefined || Number.isNaN(val)) {
          throw new Error(`「${item.label}」数值不合法`)
        }
        await saveSetting('quota', item.key, toBackendValue(item, val))
      }
      await onReload()
      message.success(`已保存 ${dirtyItems.length} 项额度设置`)
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async (item: SettingItem) => {
    setResettingKey(item.key)
    try {
      await resetSetting('quota', item.key)
      await onReload()
      message.success(`「${item.label}」已恢复为默认值`)
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setResettingKey(null)
    }
  }

  const handleRevert = () => {
    setDrafts(Object.fromEntries(items.map((item) => [item.key, toNumericValue(item, item.value)])))
  }

  return (
    <Card
      className="adm-card-elevated"
      title="全站与个人默认额度"
      extra={
        <Space>
          {dirtyItems.length > 0 && (
            <Button icon={<UndoOutlined />} disabled={saving} onClick={handleRevert}>
              放弃修改
            </Button>
          )}
          <Button
            type="primary"
            icon={<SaveOutlined />}
            disabled={dirtyItems.length === 0}
            loading={saving}
            onClick={() => void handleSaveAll()}
          >
            保存全部修改{dirtyItems.length > 0 ? `（${dirtyItems.length}）` : ''}
          </Button>
        </Space>
      }
    >
      <Row gutter={[20, 20]}>
        {items.map((item) => {
          const val = drafts[item.key]
          const base = toNumericValue(item, item.value)
          const dirty = val !== null && val !== undefined && val !== base
          const unit = QUOTA_UNITS[item.key] ?? (item.type === 'bytes' ? 'MiB' : '')
          const maxNum = item.type === 'bytes' && item.max ? Math.round((item.max / MIB) * 100) / 100 : undefined
          const hint =
            item.type === 'bytes'
              ? maxNum
                ? `部署硬上限 ${maxNum} MiB，0 表示不限`
                : '0 表示不限'
              : item.hint

          return (
            <Col key={item.key} xs={24} md={12} xl={8}>
              <div
                style={{
                  padding: 14,
                  borderRadius: 10,
                  border: `1px solid ${dirty ? 'var(--warn)' : 'var(--line)'}`,
                  background: 'var(--panel-2)',
                  height: '100%',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <Space size={6}>
                    <Typography.Text strong>{item.label}</Typography.Text>
                    {settingStatusTag(dirty, item.overridden)}
                  </Space>
                  {item.overridden && (
                    <Popconfirm
                      title={`恢复「${item.label}」为默认值？`}
                      description={`默认值：${toNumericValue(item, item.defaultValue)} ${unit}`}
                      okText="恢复默认"
                      cancelText="取消"
                      onConfirm={() => void handleReset(item)}
                    >
                      <Button
                        size="small"
                        type="link"
                        icon={<RollbackOutlined />}
                        loading={resettingKey === item.key}
                        style={{ padding: 0 }}
                      >
                        恢复默认
                      </Button>
                    </Popconfirm>
                  )}
                </div>

                <InputNumber
                  style={{ width: '100%' }}
                  min={item.min ?? 0}
                  max={maxNum}
                  step={item.type === 'bytes' ? 1 : 1}
                  precision={item.type === 'bytes' ? 2 : 0}
                  suffix={unit || undefined}
                  value={val}
                  disabled={saving || resettingKey === item.key}
                  onChange={(v) => setDrafts((prev) => ({ ...prev, [item.key]: v === null ? null : Number(v) }))}
                />

                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {hint}
                  {item.overridden && ` · 默认 ${toNumericValue(item, item.defaultValue)} ${unit}`}
                </Typography.Text>
              </div>
            </Col>
          )
        })}
      </Row>
    </Card>
  )
}

/** 提示词与关联参数区：受控 Collapse 保存后保持展开；支持查看默认提示词和确认后恢复默认。 */
function PromptsSection({
  prompts,
  params,
  onReload,
}: {
  prompts: SettingItem[]
  params: SettingItem[]
  onReload: () => Promise<void>
}) {
  const { message } = AntApp.useApp()
  const [openKeys, setOpenKeys] = useState<string[]>(() => (prompts[0] ? [prompts[0].key] : []))
  const [promptDrafts, setPromptDrafts] = useState<Record<string, string>>({})
  const [paramDrafts, setParamDrafts] = useState<Record<string, number | null>>({})
  const [savingPrompt, setSavingPrompt] = useState<string | null>(null)
  const [savingParams, setSavingParams] = useState(false)
  const [resettingKey, setResettingKey] = useState<string | null>(null)
  const [previewItem, setPreviewItem] = useState<SettingItem | null>(null)

  useEffect(() => {
    setPromptDrafts((prev) => {
      const next: Record<string, string> = {}
      for (const p of prompts) {
        next[p.key] = prev[p.key] ?? String(p.value)
      }
      return next
    })
  }, [prompts])

  // 当某个提示词的后端值更新时同步其草稿（不影响其他未保存草稿，且不卸载 Collapse！）
  const syncPromptValue = useCallback((key: string, value: string) => {
    setPromptDrafts((prev) => ({ ...prev, [key]: value }))
  }, [])

  useEffect(() => {
    setParamDrafts(Object.fromEntries(params.map((p) => [p.key, Number(p.value)])))
  }, [params])

  const dirtyPrompts = useMemo(
    () => prompts.filter((p) => (promptDrafts[p.key] ?? String(p.value)) !== String(p.value)),
    [prompts, promptDrafts],
  )
  const dirtyParams = useMemo(
    () =>
      params.filter((p) => {
        const cur = paramDrafts[p.key]
        return cur !== null && cur !== undefined && cur !== Number(p.value)
      }),
    [params, paramDrafts],
  )

  useAdminDirty('settings-prompts', dirtyPrompts.length > 0 || dirtyParams.length > 0)

  const handleSavePrompt = async (item: SettingItem) => {
    const content = promptDrafts[item.key] ?? String(item.value)
    setSavingPrompt(item.key)
    try {
      await saveSetting('prompt', item.key, content)
      await onReload()
      syncPromptValue(item.key, content)
      message.success(`「${item.label}」提示词已保存`)
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setSavingPrompt(null)
    }
  }

  const handleResetPrompt = async (item: SettingItem) => {
    setResettingKey(`prompt:${item.key}`)
    try {
      await resetSetting('prompt', item.key)
      await onReload()
      syncPromptValue(item.key, String(item.defaultValue))
      message.success(`「${item.label}」已恢复为默认提示词`)
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setResettingKey(null)
    }
  }

  /** 按团体范围合法方向排序保存参数（例如同时调大 min_groups 与 max_groups 时先保存 max_groups）。 */
  const handleSaveParams = async (subset: SettingItem[]) => {
    const toSave = subset.filter((p) => {
      const cur = paramDrafts[p.key]
      return cur !== null && cur !== undefined && cur !== Number(p.value)
    })
    if (!toSave.length) return

    const ordered = [...toSave]
    const minItem = ordered.find((i) => i.key === 'min_groups')
    const maxItem = ordered.find((i) => i.key === 'max_groups')
    if (minItem && maxItem) {
      const newMax = Number(paramDrafts.max_groups)
      const oldMax = Number(maxItem.value)
      ordered.sort((a, b) => {
        if (a.key === 'max_groups' && b.key === 'min_groups') return newMax > oldMax ? -1 : 1
        if (a.key === 'min_groups' && b.key === 'max_groups') return newMax > oldMax ? 1 : -1
        return 0
      })
    }

    setSavingParams(true)
    try {
      for (const item of ordered) {
        await saveSetting('params', item.key, Number(paramDrafts[item.key]))
      }
      await onReload()
      message.success('提示词参数已保存')
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setSavingParams(false)
    }
  }

  const handleResetParam = async (item: SettingItem) => {
    setResettingKey(`params:${item.key}`)
    try {
      await resetSetting('params', item.key)
      await onReload()
      message.success(`「${item.label}」已恢复为默认值`)
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setResettingKey(null)
    }
  }

  const collapseItems = prompts.map((item) => {
    const draft = promptDrafts[item.key] ?? String(item.value)
    const dirty = draft !== String(item.value)
    const relatedParams = params.filter((p) => item.placeholders?.some((h) => h.name === p.key))
    const relatedDirty = relatedParams.some((p) => {
      const cur = paramDrafts[p.key]
      return cur !== null && cur !== undefined && cur !== Number(p.value)
    })
    const busy = savingPrompt === item.key || resettingKey === `prompt:${item.key}`
    const lineCount = draft ? draft.split('\n').length : 0

    return {
      key: item.key,
      label: (
        <Space size={8} wrap>
          <Typography.Text strong style={{ fontSize: 14.5 }}>
            {item.label}
          </Typography.Text>
          {settingStatusTag(dirty, item.overridden)}
          {relatedParams.some((p) => p.overridden) && (
            <Tag color="blue" variant="filled" style={{ fontSize: 11 }}>
              含自定义参数
            </Tag>
          )}
        </Space>
      ),
      extra: (
        <Typography.Text type="secondary" className="adm-num" style={{ fontSize: 12 }}>
          {draft.length} 字 · {lineCount} 行
        </Typography.Text>
      ),
      children: (
        <Space orientation="vertical" size={14} style={{ width: '100%' }}>
          {item.hint && (
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              {item.hint}
            </Typography.Text>
          )}

          {!!item.placeholders?.length && (
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
              <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                可用占位符：
              </Typography.Text>
              {item.placeholders.map((ph) => (
                <Tag key={ph.name} variant="outlined">
                  <Typography.Text code style={{ fontSize: 12 }}>
                    {`{{${ph.name}}}`}
                  </Typography.Text>{' '}
                  <span>{ph.description}</span>
                </Tag>
              ))}
            </div>
          )}

          {relatedParams.length > 0 && (
            <Card
              size="small"
              type="inner"
              title="关联参数"
              extra={
                <Space size={6}>
                  {relatedDirty && (
                    <Button
                      size="small"
                      type="text"
                      icon={<UndoOutlined />}
                      disabled={savingParams}
                      onClick={() =>
                        setParamDrafts((prev) => ({
                          ...prev,
                          ...Object.fromEntries(relatedParams.map((p) => [p.key, Number(p.value)])),
                        }))
                      }
                    >
                      还原
                    </Button>
                  )}
                  <Button
                    size="small"
                    type="primary"
                    icon={<SaveOutlined />}
                    disabled={!relatedDirty}
                    loading={savingParams}
                    onClick={() => void handleSaveParams(relatedParams)}
                  >
                    保存参数
                  </Button>
                </Space>
              }
            >
              <Row gutter={[16, 12]}>
                {relatedParams.map((p) => {
                  const pVal = paramDrafts[p.key]
                  const pDirty = pVal !== null && pVal !== undefined && pVal !== Number(p.value)
                  const unit = PARAM_UNITS[p.key]
                  return (
                    <Col key={p.key} xs={24} sm={12} md={8}>
                      <Space orientation="vertical" size={4} style={{ width: '100%' }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                          <Space size={4}>
                            <Typography.Text strong style={{ fontSize: 13 }}>
                              {p.label}
                            </Typography.Text>
                            {settingStatusTag(pDirty, p.overridden)}
                          </Space>
                          {p.overridden && (
                            <Popconfirm
                              title={`恢复「${p.label}」为默认值 ${p.defaultValue}？`}
                              okText="恢复"
                              cancelText="取消"
                              onConfirm={() => void handleResetParam(p)}
                            >
                              <Button
                                size="small"
                                type="link"
                                style={{ padding: 0, fontSize: 12 }}
                                loading={resettingKey === `params:${p.key}`}
                              >
                                默认
                              </Button>
                            </Popconfirm>
                          )}
                        </div>
                        <InputNumber
                          style={{ width: '100%' }}
                          min={p.min ?? 1}
                          precision={0}
                          suffix={unit}
                          value={pVal}
                          disabled={savingParams || resettingKey === `params:${p.key}`}
                          onChange={(v) => setParamDrafts((prev) => ({ ...prev, [p.key]: v === null ? null : Number(v) }))}
                        />
                        <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                          {p.hint}
                        </Typography.Text>
                      </Space>
                    </Col>
                  )
                })}
              </Row>
            </Card>
          )}

          <Input.TextArea
            aria-label={item.label}
            value={draft}
            rows={16}
            spellCheck={false}
            disabled={busy}
            style={{ fontFamily: 'var(--mono)', fontSize: 13, lineHeight: 1.65 }}
            onChange={(e) => syncPromptValue(item.key, e.target.value)}
          />

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
            <Space wrap>
              <Button
                type="primary"
                icon={<SaveOutlined />}
                disabled={!dirty}
                loading={savingPrompt === item.key}
                onClick={() => void handleSavePrompt(item)}
              >
                保存提示词
              </Button>
              {dirty && (
                <Button icon={<UndoOutlined />} disabled={busy} onClick={() => syncPromptValue(item.key, String(item.value))}>
                  放弃本次编辑
                </Button>
              )}
              <Button icon={<EyeOutlined />} onClick={() => setPreviewItem(item)}>
                查看默认提示词
              </Button>
            </Space>

            <Popconfirm
              title={`确认将「${item.label}」恢复为系统默认？`}
              description="当前自定义提示词将被永久覆盖，建议先通过「查看默认提示词」核对差异。"
              okText="确认恢复默认"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              disabled={!item.overridden}
              onConfirm={() => void handleResetPrompt(item)}
            >
              <Button
                danger
                type="text"
                icon={<RollbackOutlined />}
                disabled={busy || !item.overridden}
                loading={resettingKey === `prompt:${item.key}`}
              >
                恢复默认提示词
              </Button>
            </Popconfirm>
          </div>
        </Space>
      ),
    }
  })

  return (
    <>
      <Collapse
        activeKey={openKeys}
        onChange={(keys) => setOpenKeys(Array.isArray(keys) ? keys.map(String) : [String(keys)])}
        items={collapseItems}
      />

      <Modal
        title={previewItem ? `默认提示词 · ${previewItem.label}` : '默认提示词'}
        open={previewItem !== null}
        onCancel={() => setPreviewItem(null)}
        width={820}
        footer={[
          <Button
            key="copy"
            onClick={() => {
              if (!previewItem) return
              void navigator.clipboard
                ?.writeText(String(previewItem.defaultValue))
                .then(() => message.success('已复制默认提示词'))
            }}
          >
            复制全文
          </Button>,
          <Button key="close" type="primary" onClick={() => setPreviewItem(null)}>
            关闭
          </Button>,
        ]}
      >
        {previewItem && (
          <pre
            style={{
              margin: 0,
              padding: 14,
              maxHeight: '62vh',
              overflow: 'auto',
              borderRadius: 8,
              background: 'var(--panel-2)',
              border: '1px solid var(--line)',
              fontFamily: 'var(--mono)',
              fontSize: 12.5,
              lineHeight: 1.65,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {String(previewItem.defaultValue)}
          </pre>
        )}
      </Modal>
    </>
  )
}
