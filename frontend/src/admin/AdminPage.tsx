/** 后台统一入口：基于 Ant Design v6 搭建左侧导航与纸墨主题壳体，支持深浅色实时联动与未保存切页拦截。 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App as AntApp, Avatar, Button, ConfigProvider, Drawer, Layout, Menu, Spin, Tooltip, type MenuProps } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import {
  ApiOutlined,
  ArrowLeftOutlined,
  BarChartOutlined,
  ExperimentOutlined,
  MenuOutlined,
  MessageOutlined,
  MoonOutlined,
  SettingOutlined,
  SunOutlined,
  TeamOutlined,
  UserOutlined,
} from '@ant-design/icons'
import { apiUrl } from '../api'
import { THEME_LABEL, useTheme, type ThemePref } from '../theme'
import { useAuth } from '../useAuth'
import { AdminShellContext, buildAdminTheme, useResolvedDark, type AdminTab } from './adminTheme'
import UsagePanel from './UsagePanel'
import ModelsPanel from './ModelsPanel'
import SettingsPanel from './SettingsPanel'
import AccountsPanel from './AccountsPanel'
import FeedbackPanel from './FeedbackPanel'
import './admin.css'

const EvalPage = lazy(() => import('../eval/EvalPage'))

const TAB_TITLES: Record<AdminTab, string> = {
  usage: '用量看板',
  feedback: '用户反馈',
  models: '模型配置',
  settings: '系统设置',
  eval: '评测中心',
  accounts: '账号与邀请',
}

const VALID_TABS = new Set<string>(Object.keys(TAB_TITLES))

function readTabFromUrl(): AdminTab {
  const value = new URLSearchParams(window.location.search).get('tab')
  return value && VALID_TABS.has(value) ? (value as AdminTab) : 'usage'
}

const MENU_ITEMS: MenuProps['items'] = [
  {
    type: 'group',
    label: '运营监控',
    children: [
      { key: 'usage', icon: <BarChartOutlined />, label: '用量看板' },
      { key: 'feedback', icon: <MessageOutlined />, label: '用户反馈' },
    ],
  },
  {
    type: 'group',
    label: '模型与系统',
    children: [
      { key: 'models', icon: <ApiOutlined />, label: '模型配置' },
      { key: 'settings', icon: <SettingOutlined />, label: '系统设置' },
      { key: 'eval', icon: <ExperimentOutlined />, label: '评测中心' },
    ],
  },
  {
    type: 'group',
    label: '权限管理',
    children: [{ key: 'accounts', icon: <TeamOutlined />, label: '账号与邀请' }],
  },
]

function ThemeIcon({ pref }: { pref: ThemePref }) {
  if (pref === 'light') return <SunOutlined />
  if (pref === 'dark') return <MoonOutlined />
  return <span style={{ fontSize: 14, lineHeight: 1 }}>◐</span>
}

export default function AdminPage() {
  const { pref, cycle } = useTheme()
  const isDark = useResolvedDark(pref)
  const themeConfig = useMemo(() => buildAdminTheme(isDark), [isDark])

  return (
    <ConfigProvider locale={zhCN} theme={themeConfig}>
      <AntApp>
        <AdminShell themePref={pref} onCycleTheme={cycle} />
      </AntApp>
    </ConfigProvider>
  )
}

function AdminShell({ themePref, onCycleTheme }: { themePref: ThemePref; onCycleTheme: () => void }) {
  const { modal } = AntApp.useApp()
  const { user, openAccount } = useAuth()
  const [tab, setTab] = useState<AdminTab>(readTabFromUrl)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const dirtyKeysRef = useRef<Set<string>>(new Set())

  const setDirty = useCallback((key: string, dirty: boolean) => {
    if (dirty) dirtyKeysRef.current.add(key)
    else dirtyKeysRef.current.delete(key)
  }, [])

  useEffect(() => {
    const onPopState = () => setTab(readTabFromUrl())
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyKeysRef.current.size > 0) {
        e.preventDefault()
      }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  useEffect(() => {
    document.title = `${TAB_TITLES[tab]} · 织影后台`
  }, [tab])

  const commitTab = useCallback((next: AdminTab) => {
    window.history.pushState(null, '', apiUrl(`/admin?tab=${next}`))
    setTab(next)
    setDrawerOpen(false)
    window.scrollTo(0, 0)
  }, [])

  const selectTab = useCallback(
    (next: AdminTab) => {
      if (next === tab) {
        setDrawerOpen(false)
        return
      }
      if (dirtyKeysRef.current.size > 0) {
        modal.confirm({
          title: '离开当前页面？',
          content: '当前页签有未保存的修改，切换后这些更改将被丢弃。',
          okText: '放弃修改并切换',
          cancelText: '留在当前页',
          okButtonProps: { danger: true },
          onOk: () => {
            dirtyKeysRef.current.clear()
            commitTab(next)
          },
        })
        return
      }
      commitTab(next)
    },
    [tab, modal, commitTab],
  )

  const contextValue = useMemo(() => ({ setDirty, selectTab }), [setDirty, selectTab])

  const initialChar = (user?.username?.[0] ?? 'A').toUpperCase()
  const sidebarBody = (
    <div className="adm-sider-inner">
      <div className="adm-brand">
        <span className="adm-brand-mark" aria-hidden>织</span>
        <div className="adm-brand-text">
          <h1 className="adm-brand-title">织影</h1>
          <span className="adm-brand-sub">管理控制台</span>
        </div>
      </div>

      <div className="adm-menu-scroll">
        <Menu
          mode="inline"
          selectedKeys={[tab]}
          items={MENU_ITEMS}
          onClick={({ key }) => selectTab(key as AdminTab)}
        />
      </div>

      <div className="adm-sider-foot">
        <button type="button" className="adm-user-card" onClick={() => openAccount()} title="账号设置与退出">
          <Avatar size={32} style={{ background: 'var(--accent)', color: 'var(--accent-ink)', fontWeight: 600, flexShrink: 0 }}>
            {initialChar}
          </Avatar>
          <div className="adm-user-meta">
            <span className="adm-user-name">{user?.username ?? '管理员'}</span>
            <span className="adm-user-role">管理员账号</span>
          </div>
          <UserOutlined style={{ color: 'var(--muted)', fontSize: 13 }} />
        </button>

        <div className="adm-foot-actions">
          <Button className="adm-back-btn" icon={<ArrowLeftOutlined />} href={apiUrl('/')}>
            返回图谱
          </Button>
          <Tooltip title={`主题：${THEME_LABEL[themePref]}（点击切换）`}>
            <Button
              aria-label={`主题：${THEME_LABEL[themePref]}`}
              icon={<ThemeIcon pref={themePref} />}
              onClick={onCycleTheme}
            />
          </Tooltip>
        </div>
      </div>
    </div>
  )

  return (
    <AdminShellContext.Provider value={contextValue}>
      <Layout className="adm-shell">
        <Layout.Sider width={236} className="adm-sider" theme="light">
          {sidebarBody}
        </Layout.Sider>

        <Layout className="adm-content">
          <div className="adm-mobile-bar">
            <div className="adm-mobile-title">
              <Button type="text" icon={<MenuOutlined />} aria-label="打开导航" onClick={() => setDrawerOpen(true)} />
              <strong>织影 · {TAB_TITLES[tab]}</strong>
            </div>
            <Tooltip title={`主题：${THEME_LABEL[themePref]}`}>
              <Button type="text" icon={<ThemeIcon pref={themePref} />} onClick={onCycleTheme} />
            </Tooltip>
          </div>

          <Drawer
            placement="left"
            open={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            closable={false}
            size={248}
            styles={{ body: { padding: 0 } }}
          >
            {sidebarBody}
          </Drawer>

          <Layout.Content>
            {tab === 'usage' && <UsagePanel onOpenSettings={() => selectTab('settings')} />}
            {tab === 'models' && <ModelsPanel />}
            {tab === 'settings' && <SettingsPanel />}
            {tab === 'accounts' && <AccountsPanel />}
            {tab === 'feedback' && <FeedbackPanel />}
            {tab === 'eval' && (
              <div className="adm-eval-wrap">
                <Suspense fallback={<div style={{ padding: 64, textAlign: 'center' }}><Spin size="large" /></div>}>
                  <EvalPage />
                </Suspense>
              </div>
            )}
          </Layout.Content>
        </Layout>
      </Layout>
    </AdminShellContext.Provider>
  )
}
