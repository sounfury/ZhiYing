/** 后台主题与导航上下文：将织影纸墨色板映射到 Ant Design v6 令牌、联动深浅色偏好，并管理页签未保存拦截。 */
import { createContext, useContext, useEffect, useState } from 'react'
import { theme, type ThemeConfig } from 'antd'
import type { ThemePref } from '../theme'

export type AdminTab = 'usage' | 'models' | 'settings' | 'eval' | 'accounts' | 'feedback'

/** 解析实际生效的明暗模式（跟随系统时监听浏览器配色变化）。 */
export function useResolvedDark(pref: ThemePref): boolean {
  const [systemDark, setSystemDark] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches,
  )
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return pref === 'dark' || (pref === 'system' && systemDark)
}

const LIGHT_PALETTE = {
  bgLayout: '#f3efe6',
  bgContainer: '#fffdf8',
  bgElevated: '#fffdf8',
  border: '#e4ddd0',
  borderSecondary: '#ece6da',
  primary: '#2c5f4a',
  primarySoft: '#e3eee8',
  primarySoftHover: '#d5e6dc',
  primaryBorder: '#b7d4c6',
  infoBg: '#eaf3ee',
  infoBorder: '#c0d9cd',
  successBg: '#e6f3ec',
  successBorder: '#b7d9c7',
  warning: '#b5541f',
  warningBg: '#fdf2e9',
  warningBorder: '#f1cba9',
  error: '#9b2c2c',
  errorBg: '#fdf0ee',
  errorBorder: '#edc5bf',
  text: '#1f1d1a',
  textSecondary: '#4a4540',
  textTertiary: '#857d74',
  fillAlter: '#f8f4ec',
  cardShadow: '0 1px 2px rgba(40, 30, 20, 0.04), 0 4px 14px rgba(40, 30, 20, 0.05)',
}

const DARK_PALETTE = {
  bgLayout: '#171614',
  bgContainer: '#201e1b',
  bgElevated: '#272421',
  border: '#35312c',
  borderSecondary: '#2d2a26',
  primary: '#6fb592',
  primarySoft: '#22362c',
  primarySoftHover: '#2a4236',
  primaryBorder: '#325645',
  infoBg: '#1e3028',
  infoBorder: '#2f4e40',
  successBg: '#1e3028',
  successBorder: '#2f4e40',
  warning: '#e28a52',
  warningBg: '#382518',
  warningBorder: '#5c3c24',
  error: '#e5847a',
  errorBg: '#38201d',
  errorBorder: '#5d322d',
  text: '#ece6dc',
  textSecondary: '#c9c1b5',
  textTertiary: '#958c80',
  fillAlter: '#272421',
  cardShadow: '0 1px 2px rgba(0, 0, 0, 0.25), 0 4px 12px rgba(0, 0, 0, 0.18)',
}

/** 生成贴合织影纸墨气质的 Ant Design v6 主题配置。 */
export function buildAdminTheme(isDark: boolean): ThemeConfig {
  const p = isDark ? DARK_PALETTE : LIGHT_PALETTE

  return {
    algorithm: isDark ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: p.primary,
      colorPrimaryBg: p.primarySoft,
      colorPrimaryBgHover: p.primarySoftHover,
      colorPrimaryBorder: p.primaryBorder,
      colorInfo: p.primary,
      colorInfoBg: p.infoBg,
      colorInfoBorder: p.infoBorder,
      colorSuccess: p.primary,
      colorSuccessBg: p.successBg,
      colorSuccessBorder: p.successBorder,
      colorWarning: p.warning,
      colorWarningBg: p.warningBg,
      colorWarningBorder: p.warningBorder,
      colorError: p.error,
      colorErrorBg: p.errorBg,
      colorErrorBorder: p.errorBorder,
      colorBgLayout: p.bgLayout,
      colorBgContainer: p.bgContainer,
      colorBgElevated: p.bgElevated,
      colorBorder: p.border,
      colorBorderSecondary: p.borderSecondary,
      colorText: p.text,
      colorTextSecondary: p.textSecondary,
      colorTextTertiary: p.textTertiary,
      colorFillAlter: p.fillAlter,
      borderRadius: 10,
      borderRadiusSM: 7,
      borderRadiusLG: 12,
      fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', 'Segoe UI', sans-serif",
      fontFamilyCode: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      controlHeight: 36,
    },
    components: {
      Layout: {
        siderBg: p.bgContainer,
        bodyBg: p.bgLayout,
        headerBg: p.bgContainer,
      },
      Menu: {
        itemBg: 'transparent',
        subMenuItemBg: 'transparent',
        itemSelectedBg: p.primarySoft,
        itemSelectedColor: p.primary,
        itemHoverBg: p.fillAlter,
        itemBorderRadius: 8,
        itemHeight: 38,
        itemMarginInline: 8,
        groupTitleFontSize: 11.5,
      },
      Card: {
        headerBg: 'transparent',
        bodyPadding: 20,
        headerPadding: 20,
        boxShadowTertiary: p.cardShadow,
      },
      Table: {
        headerBg: p.fillAlter,
        rowHoverBg: p.fillAlter,
        borderColor: p.borderSecondary,
        cellPaddingBlock: 11,
        cellPaddingInline: 14,
      },
      Collapse: {
        headerBg: p.fillAlter,
        contentBg: p.bgContainer,
      },
      Tabs: {
        itemSelectedColor: p.primary,
        inkBarColor: p.primary,
      },
    },
  }
}

export type AdminShellContextValue = {
  setDirty: (key: string, dirty: boolean) => void
  selectTab: (tab: AdminTab) => void
}

export const AdminShellContext = createContext<AdminShellContextValue>({
  setDirty: () => {},
  selectTab: () => {},
})

/** 在子面板中登记未保存状态，用于切页签和关闭窗口时二次确认。 */
export function useAdminDirty(key: string, dirty: boolean) {
  const { setDirty } = useContext(AdminShellContext)
  useEffect(() => {
    setDirty(key, dirty)
    return () => setDirty(key, false)
  }, [key, dirty, setDirty])
}

/** 获取切页签方法。 */
export function useAdminNavigation() {
  return useContext(AdminShellContext).selectTab
}

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))
