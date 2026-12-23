import { type ReactNode, useLayoutEffect, useState } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router'
import { ChevronRight, LogOut, Moon, PanelLeft, ScanLine, Sun, X, type LucideIcon } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { Dialog } from 'radix-ui'
import { Button } from '../ui/button'
import { cn } from '../ui/cn'
import { IconButton } from '../ui/icon-button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { useSession } from '../auth/SessionProvider'
import { messageOf } from '../lib/request'
interface Navigation {
  pages: { to: string; label: string; icon: LucideIcon; table?: boolean }[]
  product: string
  version: string
}

/** 渲染管理导航和当前选中项。 */
function Sidebar({ pages, product, version, compact = false, onNavigate }: Navigation & { compact?: boolean; onNavigate?: () => void }) {
  return (
    <div className="flex h-full flex-col">
      <div>
        <NavLink to="/" onClick={onNavigate} aria-label={product + ' 首页'} className={cn('flex h-11 items-center gap-2.5 rounded-md px-2 text-[15px] font-semibold tracking-tight hover:bg-subtle', compact && 'justify-center px-0')}>
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-primary-ink">
            <ScanLine aria-hidden className="size-[17px]" />
          </span>
          {!compact && product}
        </NavLink>
        <nav aria-label="管理导航" className="mt-6 grid gap-1">
          {pages.map(/** 按导航配置构造链接。 */ ({ to, label, icon: Icon }) => {
            const link = (
              <NavLink
                to={to} end={to === '/'} onClick={onNavigate} aria-label={label}
                className={/** 根据当前路由突出选中的菜单。 */ ({ isActive }) => cn(
                  'flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm transition-colors hover:bg-subtle hover:text-ink',
                  isActive ? 'bg-selection font-medium text-ink hover:bg-selection' : 'text-muted',
                  compact && 'justify-center px-0',
                )}
              >
                <Icon aria-hidden className="size-4 shrink-0" />
                {!compact && label}
              </NavLink>
            )
            return compact ? (
              <Tooltip key={to}>
                <TooltipTrigger asChild>{link}</TooltipTrigger>
                <TooltipContent side="right">{label}</TooltipContent>
              </Tooltip>
            ) : <div key={to}>{link}</div>
          })}
        </nav>
      </div>
      <div aria-label="平台版本" className={cn('mt-auto border-t border-line pt-3 text-muted',
        compact ? 'text-center font-mono text-[9px]' : 'px-2 text-xs')}>
        v{version}
      </div>
    </div>
  )
}

/** 管理窄屏导航抽屉，选择页面后收起。 */
function MobileNavigation(navigation: Navigation) {
  const [drawerOpen, setDrawerOpen] = useState(false)
  return (
    <Dialog.Root open={drawerOpen} onOpenChange={setDrawerOpen}>
      <Dialog.Trigger asChild>
        <Button size="icon" variant="ghost" aria-label="打开导航" className="md:hidden"><PanelLeft /></Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-overlay fixed inset-0 z-40 bg-black/45" />
        <Dialog.Content aria-describedby={undefined} className="fixed inset-y-0 left-0 z-50 w-[min(17rem,85vw)] border-r border-line bg-surface p-3 shadow-xl outline-none">
          <Dialog.Title className="sr-only">管理导航</Dialog.Title>
          <Sidebar {...navigation} onNavigate={() => setDrawerOpen(false)} />
          <Dialog.Close asChild><Button aria-label="关闭导航" variant="ghost" size="icon" className="absolute top-4 right-3"><X /></Button></Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

/** 切换并持久化管理页主题。 */
function ThemeButton() {
  const [theme, setTheme] = useState(() => localStorage.getItem('webrtsp-theme') === 'dark' ? 'dark' : 'light')
  useLayoutEffect(/** 绘制前将主题同步到文档根节点。 */ () => {
    document.documentElement.dataset.adminTheme = theme
    return () => { delete document.documentElement.dataset.adminTheme }
  }, [theme])

  /** 切换外观并保存用户选择。 */
  function toggleTheme() {
    const nextTheme = theme === 'dark' ? 'light' : 'dark'
    setTheme(nextTheme)
    localStorage.setItem('webrtsp-theme', nextTheme)
  }

  return (
    <IconButton label={theme === 'dark' ? '切换浅色主题' : '切换深色主题'} className="ml-auto" onClick={toggleTheme}>
      {theme === 'dark' ? <Sun /> : <Moon />}
    </IconButton>
  )
}

/** 处理退出请求，向顶栏提供当前用户及失败提示。 */
function useLogout() {
  const { signOut, status } = useSession()
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState('')

  /** 注销当前登录会话。 */
  async function logout() {
    setSigningOut(true)
    setSignOutError('')
    try {
      await signOut()
    } catch (cause) {
      setSignOutError(messageOf(cause))
    } finally {
      setSigningOut(false)
    }
  }

  return { username: status?.user?.username, signingOut, signOutError, logout }
}

/** 组织侧栏、顶栏和管理页面内容。 */
export function AdminLayout({ actions, ...navigation }: Navigation & { actions?: ReactNode }) {
  const { username, signingOut, signOutError, logout } = useLogout()
  const { pathname } = useLocation()
  const [collapsed, setCollapsed] = useState(false)
  const reducedMotion = useReducedMotion()
  const current = navigation.pages.find(page => page.to === pathname || (page.to !== '/' && pathname.startsWith(page.to + '/')))
  const tableViewport = current?.table

  return (
    <div className={cn('flex min-h-dvh bg-canvas', tableViewport && 'h-dvh overflow-hidden')}>
      <aside id="admin-sidebar" className={cn('sticky top-0 hidden h-dvh shrink-0 border-r border-line bg-surface p-3 md:block', collapsed ? 'w-16' : 'w-60 lg:w-64')}>
        <Sidebar {...navigation} compact={collapsed} />
      </aside>
      <div className={cn('min-w-0 flex-1', tableViewport && 'flex min-h-0 flex-col')}>
        <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-3 border-b border-line bg-surface px-4 sm:px-6">
          <IconButton label={collapsed ? '展开导航' : '收起导航'} className="hidden md:inline-flex" aria-controls="admin-sidebar" aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}>
            <PanelLeft />
          </IconButton>
          <MobileNavigation {...navigation} />
          <span aria-hidden className="h-4 w-px bg-line" />
          <nav aria-label="当前位置" className="flex min-w-0 items-center gap-2 text-sm">
            <NavLink to="/" className="text-muted hover:text-ink">{navigation.product}</NavLink>
            <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted" />
            <span aria-current="page" className="truncate font-medium">{current?.label}</span>
          </nav>
          <ThemeButton />
          {actions}
          <span className="hidden text-xs text-muted sm:inline">{username}</span>
          <Button variant="ghost" size="icon" aria-label="退出登录" disabled={signingOut} onClick={() => void logout()}><LogOut aria-hidden /></Button>
        </header>
        {signOutError && <p role="alert" className="shrink-0 border-b border-danger-line bg-danger-surface px-4 py-2 text-sm text-danger">
          退出登录失败。{signOutError}
        </p>}
        <motion.main
          key={pathname}
          initial={reducedMotion ? false : { opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18 }}
          className={cn('mx-auto w-full max-w-[1320px] px-4 sm:px-6 lg:px-8', tableViewport
            ? 'flex min-h-0 flex-1 flex-col overflow-hidden py-4 sm:py-6'
            : 'pt-6 pb-10 lg:pt-8')}
        >
          <Outlet />
        </motion.main>
      </div>
    </div>
  )
}
