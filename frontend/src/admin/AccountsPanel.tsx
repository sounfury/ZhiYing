/** 管理员账号页签：全宽管理邀请码（支持筛选、额度配置与一键复制）及可视化用户列表、带强密码生成的密码重置弹窗。 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  App as AntApp,
  Avatar,
  Button,
  Card,
  Col,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Row,
  Segmented,
  Space,
  Table,
  Tag,
  Typography,
  type TableProps,
} from 'antd'
import {
  CopyOutlined,
  KeyOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons'
import { createInvitation, listInvitations, listUsers, resetPassword, type Invitation, type User } from '../authApi'
import { useAuth } from '../useAuth'
import { errorMessage } from './adminTheme'

const fmtQuota = (n: number | null, unit: string) =>
  n === null ? (
    <Typography.Text type="secondary">沿用设置</Typography.Text>
  ) : n === 0 ? (
    <Tag variant="filled">不限</Tag>
  ) : (
    <span className="adm-num">
      {n.toLocaleString()} {unit}
    </span>
  )

/** 生成 14 位易读且不含混淆字符的随机强密码。 */
function generateRandomPassword(length = 14): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%'
  const buf = new Uint32Array(length)
  window.crypto.getRandomValues(buf)
  return Array.from(buf, (n) => chars[n % chars.length]).join('')
}

type InviteFilter = 'all' | 'active' | 'exhausted'

type InviteFormValues = {
  maxUses: number
  maxBooks?: number | null
  maxTokens?: number | null
}

export default function AccountsPanel() {
  const { message } = AntApp.useApp()
  const { user: currentUser, refresh } = useAuth()
  const [invitations, setInvitations] = useState<Invitation[]>([])
  const [users, setUsers] = useState<User[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const [inviteFilter, setInviteFilter] = useState<InviteFilter>('all')
  const [userQuery, setUserQuery] = useState('')

  // 密码重置弹窗
  const [resetTarget, setResetTarget] = useState<User | null>(null)
  const [resetBusy, setResetBusy] = useState(false)
  const [inviteForm] = Form.useForm<InviteFormValues>()
  const [resetForm] = Form.useForm<{ password: string }>()

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [codes, accounts] = await Promise.all([listInvitations(), listUsers()])
      setInvitations(codes.invitations)
      setUsers(accounts.users)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const handleCreateInvitation = async (values: InviteFormValues) => {
    const uses = Number(values.maxUses)
    const books = values.maxBooks === undefined || values.maxBooks === null ? null : Number(values.maxBooks)
    const tokens = values.maxTokens === undefined || values.maxTokens === null ? null : Number(values.maxTokens)

    setCreating(true)
    try {
      const created = await createInvitation({ maxUses: uses, maxBooks: books, maxTokens: tokens })
      setInvitations((prev) => [created, ...prev])
      void navigator.clipboard?.writeText(created.code).then(
        () => message.success(`邀请码已生成并复制：${created.code}`),
        () => message.success(`邀请码已生成：${created.code}`),
      )
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setCreating(false)
    }
  }

  const copyText = (text: string, label: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => message.success(`已复制${label}`),
      () => message.error(`复制失败，请手动选中${label}`),
    )
  }

  const openResetModal = (target: User) => {
    resetForm.resetFields()
    setResetTarget(target)
  }

  const handleResetPassword = async (values: { password: string }) => {
    if (!resetTarget) return
    setResetBusy(true)
    try {
      await resetPassword(resetTarget.id, values.password)
      if (resetTarget.id === currentUser?.id) await refresh()
      message.success(`已重置「${resetTarget.username}」的密码，请将新密码交给用户`)
      setResetTarget(null)
      resetForm.resetFields()
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setResetBusy(false)
    }
  }

  const filteredInvitations = useMemo(() => {
    if (inviteFilter === 'active') return invitations.filter((i) => i.usedCount < i.maxUses)
    if (inviteFilter === 'exhausted') return invitations.filter((i) => i.usedCount >= i.maxUses)
    return invitations
  }, [invitations, inviteFilter])

  const activeCount = useMemo(() => invitations.filter((i) => i.usedCount < i.maxUses).length, [invitations])

  const filteredUsers = useMemo(() => {
    const q = userQuery.trim().toLowerCase()
    return q ? users.filter((u) => u.username.toLowerCase().includes(q)) : users
  }, [users, userQuery])

  const invitationColumns: TableProps<Invitation>['columns'] = [
    {
      title: '邀请码',
      dataIndex: 'code',
      width: 260,
      render: (code: string) => (
        <Typography.Text code style={{ fontSize: 13 }}>
          {code}
        </Typography.Text>
      ),
    },
    {
      title: '状态',
      key: 'status',
      width: 120,
      render: (_, record) => {
        const remaining = record.maxUses - record.usedCount
        return remaining > 0 ? (
          <Tag color="success" variant="filled">
            可用 · 剩 {remaining}
          </Tag>
        ) : (
          <Tag color="default" variant="filled">
            已用尽
          </Tag>
        )
      },
    },
    {
      title: '已用 / 上限',
      key: 'uses',
      align: 'right',
      width: 110,
      render: (_, r) => (
        <span className="adm-num">
          {r.usedCount} / {r.maxUses}
        </span>
      ),
    },
    {
      title: '每人书数',
      dataIndex: 'maxBooks',
      align: 'right',
      width: 120,
      render: (v: number | null) => fmtQuota(v, '本'),
    },
    {
      title: '每人累计 token',
      dataIndex: 'maxTokens',
      align: 'right',
      width: 150,
      render: (v: number | null) => fmtQuota(v, 'token'),
    },
    {
      title: '操作',
      key: 'actions',
      align: 'right',
      width: 96,
      render: (_, record) => (
        <Button size="small" type="text" icon={<CopyOutlined />} onClick={() => copyText(record.code, '邀请码')}>
          复制
        </Button>
      ),
    },
  ]

  const userColumns: TableProps<User>['columns'] = [
    {
      title: '用户名',
      dataIndex: 'username',
      render: (username: string, record) => (
        <Space size={10}>
          <Avatar
            size={28}
            style={{
              background: record.role === 'ADMIN' ? 'var(--accent)' : 'var(--panel-2)',
              color: record.role === 'ADMIN' ? 'var(--accent-ink)' : 'var(--ink-2)',
              border: '1px solid var(--line)',
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            {(username[0] ?? '?').toUpperCase()}
          </Avatar>
          <Typography.Text strong>{username}</Typography.Text>
          {record.id === currentUser?.id && (
            <Tag color="blue" variant="filled" style={{ marginInlineEnd: 0, fontSize: 11 }}>
              当前登录
            </Tag>
          )}
        </Space>
      ),
    },
    {
      title: '角色',
      dataIndex: 'role',
      width: 130,
      render: (role: User['role']) =>
        role === 'ADMIN' ? (
          <Tag color="green" variant="filled">
            管理员
          </Tag>
        ) : (
          <Tag color="default" variant="filled">
            普通用户
          </Tag>
        ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 140,
      align: 'right',
      render: (_, record) => (
        <Button size="small" icon={<KeyOutlined />} onClick={() => openResetModal(record)}>
          重置密码
        </Button>
      ),
    },
  ]

  return (
    <div className="adm-container">
      <div className="adm-page-header">
        <div>
          <h2>账号与邀请</h2>
          <p className="adm-page-desc">生成带个人额度规则的注册邀请码，查看全站账号并协助忘记密码的用户重置密码。</p>
        </div>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
          刷新
        </Button>
      </div>

      {error && <Alert type="error" showIcon title="加载账号数据失败" description={error} />}

      <Card
        className="adm-card-elevated"
        title={
          <Space>
            <span>邀请码管理</span>
            <Tag color={activeCount > 0 ? 'success' : 'default'} variant="filled">
              可用 {activeCount} / 共 {invitations.length}
            </Tag>
          </Space>
        }
        extra={
          <Segmented<InviteFilter>
            size="small"
            value={inviteFilter}
            onChange={setInviteFilter}
            options={[
              { label: '全部', value: 'all' },
              { label: '可用', value: 'active' },
              { label: '已用尽', value: 'exhausted' },
            ]}
          />
        }
      >
        <div
          style={{
            padding: '14px 16px 2px',
            marginBottom: 16,
            borderRadius: 10,
            background: 'var(--panel-2)',
            border: '1px solid var(--line)',
          }}
        >
          <Form<InviteFormValues>
            form={inviteForm}
            layout="vertical"
            initialValues={{ maxUses: 1, maxBooks: null, maxTokens: null }}
            onFinish={(v) => void handleCreateInvitation(v)}
          >
            <Row gutter={[12, 0]} align="bottom">
              <Col xs={24} sm={12} md={6}>
                <Form.Item
                  label="可用次数"
                  name="maxUses"
                  rules={[{ required: true, message: '请输入可用次数' }]}
                  style={{ marginBottom: 12 }}
                >
                  <InputNumber style={{ width: '100%' }} min={1} max={2147483647} precision={0} suffix="人" disabled={creating} />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} md={6}>
                <Form.Item label="每人书数上限" name="maxBooks" style={{ marginBottom: 12 }}>
                  <InputNumber style={{ width: '100%' }} min={0} precision={0} placeholder="留空沿用设置，0 不限" suffix="本" disabled={creating} />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} md={7}>
                <Form.Item label="每人累计 token 上限" name="maxTokens" style={{ marginBottom: 12 }}>
                  <InputNumber style={{ width: '100%' }} min={0} precision={0} placeholder="留空沿用设置，0 不限" suffix="token" disabled={creating} />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} md={5}>
                <Form.Item style={{ marginBottom: 12 }}>
                  <Button type="primary" htmlType="submit" icon={<PlusOutlined />} block loading={creating} disabled={loading}>
                    生成并复制
                  </Button>
                </Form.Item>
              </Col>
            </Row>
          </Form>
        </div>

        <Table<Invitation>
          rowKey="code"
          loading={loading}
          columns={invitationColumns}
          dataSource={filteredInvitations}
          locale={{ emptyText: <Empty description="暂无符合条件的邀请码" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
          pagination={{ pageSize: 10, hideOnSinglePage: true, showTotal: (t) => `共 ${t} 条邀请码` }}
          scroll={{ x: 760 }}
        />
      </Card>

      <Card
        className="adm-card-elevated"
        title={
          <Space>
            <span>账号列表</span>
            <Tag variant="filled">{users.length} 位用户</Tag>
          </Space>
        }
        extra={
          <Input.Search
            allowClear
            size="small"
            placeholder="搜索用户名"
            style={{ width: 200 }}
            value={userQuery}
            onChange={(e) => setUserQuery(e.target.value)}
          />
        }
      >
        <Table<User>
          rowKey="id"
          loading={loading}
          columns={userColumns}
          dataSource={filteredUsers}
          locale={{ emptyText: <Empty description="暂无用户" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
          pagination={{ pageSize: 12, hideOnSinglePage: true, showTotal: (t) => `共 ${t} 位用户` }}
        />
      </Card>

      <Modal
        title={resetTarget ? `重置「${resetTarget.username}」的密码` : '重置密码'}
        open={resetTarget !== null}
        onCancel={() => !resetBusy && setResetTarget(null)}
        okText="确认重置"
        cancelText="取消"
        okButtonProps={{ danger: true, loading: resetBusy }}
        onOk={() => resetForm.submit()}
        destroyOnHidden
      >
        <Alert
          type="warning"
          showIcon
          title="重置后该用户当前会话将失效，需使用新密码重新登录。"
          style={{ marginBottom: 16 }}
        />
        <Form<{ password: string }> form={resetForm} layout="vertical" onFinish={(v) => void handleResetPassword(v)}>
          <Form.Item
            label="新密码（8–128 个字符）"
            name="password"
            rules={[
              { required: true, message: '请输入新密码' },
              { min: 8, max: 128, message: '密码长度须为 8–128 个字符' },
            ]}
          >
            <Input.Password autoComplete="new-password" placeholder="输入或点击下方生成随机强密码" disabled={resetBusy} />
          </Form.Item>
          <Space>
            <Button
              size="small"
              icon={<SafetyCertificateOutlined />}
              disabled={resetBusy}
              onClick={() => {
                const pwd = generateRandomPassword()
                resetForm.setFieldValue('password', pwd)
                copyText(pwd, '随机密码')
              }}
            >
              生成强密码并复制
            </Button>
            <Button
              size="small"
              type="text"
              icon={<CopyOutlined />}
              disabled={resetBusy}
              onClick={() => {
                const cur = resetForm.getFieldValue('password') as string | undefined
                if (!cur) {
                  message.warning('请先填写或生成密码')
                  return
                }
                copyText(cur, '当前密码')
              }}
            >
              复制当前密码
            </Button>
          </Space>
        </Form>
      </Modal>
    </div>
  )
}
