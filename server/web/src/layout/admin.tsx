import { useEffect, useLayoutEffect, useState } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router'
import { ChevronRight, LogOut, Moon, ScanLine, Sun } from 'lucide-react'
import { Button } from '../ui/button'
import { IconButton } from '../ui/icon-button'
import { request } from '../lib/request'
import { messageOf } from '../lib/request'
interface Navigation { pages: { to: string; label: string }[]; product: string; version: string }

/** 切换并持久化管理页主题。 */
function ThemeButton() {
  const [theme, setTheme] = useState(/** 优先使用已保存的主题，其次跟随浏览器设置。 */ () =>
    localStorage.getItem('webrtsp-theme') ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'))
  useLayoutEffect(/** 绘制前将主题同步到文档根Edge。 */ () => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    return () => { document.documentElement.classList.remove('dark') }
  }, [theme])

  /** 切换外观并保存用户选择。 */
  function toggleTheme() {
    const nextTheme = theme === 'dark' ? 'light' : 'dark'
    setTheme(nextTheme)
    localStorage.setItem('webrtsp-theme', nextTheme)
  }

  return (
    <IconButton label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} className="ml-auto" onClick={toggleTheme}>
      {theme === 'dark' ? <Sun /> : <Moon />}
    </IconButton>
  )
}

/** 处理退出请求，向顶栏提供当前用户及失败提示。 */
function useLogout() {
  const [showLogout, setShowLogout] = useState(false)
  useEffect(/** 按 Changfeng 的频率检查会话，在页面重新可见时立即复查。 */ () => {
    const controller = new AbortController()
    /** 读取当前会话状态，网络故障时等待下一次检查。 */
    async function check() {
      if (document.visibilityState !== 'visible') return
      try {
        const result = await request<{ local: boolean }>('/auth/status', { signal: controller.signal })
        setShowLogout(!result.local)
      } catch {
        // 会话失效由统一的认证事件处理。
      }
    }
    /** 重新请求当前页面，由服务端返回验证码页面。 */
    const expire = () => location.reload()
    window.addEventListener('webrtsp:auth-expired', expire)
    document.addEventListener('visibilitychange', check)
    window.addEventListener('pageshow', check)
    const timer = window.setInterval(check, 60_000)
    void check()
    return /** 清理定时器和事件订阅。 */ () => {
      controller.abort()
      window.clearInterval(timer)
      window.removeEventListener('webrtsp:auth-expired', expire)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('pageshow', check)
    }
  }, [])
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState('')

  /** 注销当前登录会话。 */
  async function logout() {
    setSigningOut(true)
    setSignOutError('')
    try {
      await request('/auth/logout', { method: 'POST', body: {} })
      location.reload()
    } catch (cause) {
      setSignOutError(messageOf(cause))
    } finally {
      setSigningOut(false)
    }
  }

  return { showLogout, signingOut, signOutError, logout }
}

/** 组织侧栏、顶栏和管理页面内容。 */
export function AdminLayout(navigation: Navigation) {
  const { showLogout, signingOut, signOutError, logout } = useLogout()
  const { pathname } = useLocation()
  useEffect(/** 切换页面时回到内容顶部。 */ () => { window.scrollTo(0, 0) }, [pathname])
  const current = navigation.pages.find(page => page.to === pathname || (page.to !== '/' && pathname.startsWith(page.to + '/')))

  return (
    <div className="flex min-h-full">
      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-20 flex h-16 shrink-0 items-center gap-1 sm:gap-3 border-b bg-card page-gutter">
          <NavLink to="/" aria-label="Baidi Server 首页" className="flex items-center gap-2.5 text-base font-semibold tracking-tight">
            <span className="grid size-8 place-items-center rounded-lg bg-primary text-primary-ink"><ScanLine className="size-[17px]" /></span>
            {navigation.product}
          </NavLink>
          <nav aria-label="当前位置" className="ml-4 hidden min-w-0 items-center gap-2 text-sm sm:flex">
            <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted" />
            <span aria-current="page" className="truncate font-medium">{current?.label ?? 'Streams'}</span>
          </nav>
          <ThemeButton />
          <nav aria-label="Main navigation" className="flex gap-1">
            {navigation.pages.map(/** 生成管理页面导航入口。 */ page => <Button key={page.to} asChild variant="ghost" size="sm"
              className="aria-[current=page]:bg-accent"><NavLink to={page.to} end={page.to === '/'}>{page.label}</NavLink></Button>)}
          </nav>
          <Button asChild variant="ghost" size="sm"><NavLink to="/settings/edges">Settings</NavLink></Button>
          {showLogout && <Button variant="ghost" size="icon" aria-label="退出登录" disabled={signingOut} onClick={() => void logout()}><LogOut aria-hidden /></Button>}
        </header>
        {signOutError && <p role="alert" className="shrink-0 border-b border-danger-line bg-danger-surface px-4 py-2 text-sm text-danger">
          退出登录失败。{signOutError}
        </p>}
        <main id="main-content" tabIndex={-1} className="mx-auto max-w-[1920px] outline-none">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
