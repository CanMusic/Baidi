import { useEffect, useLayoutEffect, useState } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router'
import { ChevronDown, ChevronRight, LogOut, Moon, ScanLine, Sun, type LucideIcon } from 'lucide-react'
import { DropdownMenu } from 'radix-ui'
import { Button } from '../ui/button'
import { IconButton } from '../ui/icon-button'
import { useSession } from '../auth/SessionProvider'
import { messageOf } from '../lib/request'
import { cn } from '../ui/cn'

interface Page {
  to: string
  label: string
  icon: LucideIcon
}

const themeKey = 'webrtsp-theme'

/** 将外观设置应用到所有管理页面，包括登录和初始化。 */
export function useAdminTheme() {
  const [theme, setTheme] = useState(/** 首次访问时跟随操作系统的外观。 */ () =>
    localStorage.getItem(themeKey) ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'))
  useLayoutEffect(/** 绘制前同步根元素的配色。 */ () => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    return () => { document.documentElement.classList.remove('dark') }
  }, [theme])

  /** 保存并应用用户选择的外观。 */
  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    localStorage.setItem(themeKey, next)
  }
  return { dark: theme === 'dark', toggleTheme }
}

/** 在顶栏或下拉菜单中显示管理路由。 */
function Navigation({ pages }: { pages: Page[] }) {
  const primary = pages.slice(0, 3)
  return (
    <nav aria-label="Main navigation" className="flex items-center gap-1">
      {primary.map(/** 渲染常用页面的顶栏入口。 */ ({ to, label }) => (
        <Button key={to} asChild variant="ghost" size="sm" className="hidden aria-[current=page]:bg-accent lg:inline-flex">
          <NavLink to={to} end={to === '/'}>{label}</NavLink>
        </Button>
      ))}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <Button variant="ghost" size="sm" aria-label="Manage Edge">Manage<ChevronDown aria-hidden /></Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content align="end" sideOffset={8} className="z-30 min-w-44 rounded-lg border border-line bg-card p-1 shadow-lg">
            {pages.map(/** 在下拉菜单中渲染剩余入口。 */ ({ to, label, icon: Icon }, index) => (
              <DropdownMenu.Item key={to} asChild className={cn(
                'flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-2 outline-none data-[highlighted]:bg-accent aria-[current=page]:font-medium',
                index < primary.length && 'lg:hidden',
              )}>
                <NavLink to={to} end={to === '/'}><Icon aria-hidden className="size-4 text-muted" />{label}</NavLink>
              </DropdownMenu.Item>
            ))}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </nav>
  )
}

/** 注销当前会话并显示失败提示。 */
function useLogout() {
  const { signOut } = useSession()
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState('')

  /** 发起注销请求。 */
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

  return { signingOut, signOutError, logout }
}

/** 组织全宽顶栏和管理页面内容。 */
export function AdminLayout({ product, pages, dark, toggleTheme }: {
  product: string
  pages: Page[]
  dark: boolean
  toggleTheme: () => void
}) {
  const { signingOut, signOutError, logout } = useLogout()
  const { pathname } = useLocation()
  useEffect(/** 切换页面时回到内容顶部。 */ () => { window.scrollTo(0, 0) }, [pathname])
  const current = pages.find(page => page.to === pathname || (page.to !== '/' && pathname.startsWith(page.to + '/')))

  return (
    <div className="min-h-full">
      <header className="page-gutter sticky top-0 z-20 flex h-16 items-center gap-1 border-b bg-card sm:gap-2">
        <NavLink to="/" aria-label={product + ' home'} className="flex shrink-0 items-center gap-2.5 text-base font-semibold tracking-tight">
          <span className="grid size-8 place-items-center rounded-lg bg-primary text-primary-ink"><ScanLine aria-hidden className="size-[17px]" /></span>
          {product}
        </NavLink>
        <nav aria-label="Breadcrumb" className="ml-4 hidden min-w-0 items-center gap-2 text-sm sm:flex">
          <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted" />
          <span aria-current="page" className="truncate font-medium">{current?.label}</span>
        </nav>
        <div className="ml-auto" />
        <Navigation pages={pages} />
        <IconButton label={dark ? 'Switch to light theme' : 'Switch to dark theme'} onClick={toggleTheme}>
          {dark ? <Sun /> : <Moon />}
        </IconButton>
        <IconButton label="Sign out" disabled={signingOut} onClick={() => void logout()}><LogOut aria-hidden /></IconButton>
      </header>
      {signOutError && <p role="alert" className="border-b border-danger-line bg-danger-surface px-4 py-2 text-sm text-danger">
        Could not sign out. {signOutError}
      </p>}
      <main id="main-content" tabIndex={-1} className="page-gutter mx-auto max-w-[1920px] pt-8 pb-10 outline-none lg:pt-12">
        <Outlet />
      </main>
    </div>
  )
}
