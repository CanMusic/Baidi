import { Suspense, lazy, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Navigate, Route, Routes, useLocation, useSearchParams } from 'react-router'
import { Film, LayoutDashboard, Network, Plug, Settings, UserRoundCog, Video } from 'lucide-react'
import { AdminLayout, useAdminTheme } from './layout/admin'
import { Player } from './player/Player'
import { SessionProvider, RequireSession } from './auth/SessionProvider'
import { LoginPage } from './auth/login'
import { SetupPage } from './auth/setup'
import { TooltipProvider } from './ui/tooltip'
import { basePath } from './lib/base-path.ts'
import './index.css'

const product = 'Baidi Edge'
const pages = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/streams', label: 'Streams', icon: Video },
  { to: '/video-wall', label: 'Video wall', icon: Video },
  { to: '/recordings', label: 'Recordings', icon: Film },
  { to: '/settings', label: 'Settings', icon: Settings },
  { to: '/integrations', label: 'Integrations', icon: Plug },
  { to: '/push', label: 'Publishing', icon: Network },
  { to: '/accounts', label: 'Accounts', icon: UserRoundCog },
]

const StreamsPage = lazy(/** 按需加载视频源页面。 */ async () => ({ default: (await import('./streams/page')).StreamsPage }))
const SystemPage = lazy(/** 按需加载仪表盘页面。 */ async () => ({ default: (await import('./system/page')).SystemPage }))

const RecordingsPage = lazy(/** 按需加载录像页面。 */ async () => ({ default: (await import('./recordings/page')).RecordingsPage }))
const VideoWallPage = lazy(/** 按需加载视频墙页面。 */ async () => ({ default: (await import('./video-wall/page')).VideoWallPage }))

const SettingsPage = lazy(/** 按需加载系统设置页面。 */ async () => ({ default: (await import('./settings/page')).SettingsPage }))
const PushPage = lazy(/** 按需加载推流页面。 */ async () => ({ default: (await import('./push/page')).PushPage }))
const IntegrationsPage = lazy(/** 按需加载第三方应用页面。 */ async () => ({ default: (await import('./integrations/page')).IntegrationsPage }))
const AccountsPage = lazy(/** 按需加载账号页面。 */ async () => ({ default: (await import('./auth/accounts')).AccountsPage }))

/** 显示异步页面加载期间的占位内容。 */
function PageLoading() {
  return <p role="status" className="text-sm text-muted">Loading…</p>
}

/** 在管理布局外打开独立播放器。 */
function Standalone({ mode }: { mode: 'rtc' | 'mse' }) {
  const [parameters] = useSearchParams()
  const location = useLocation()
  const token = parameters.get('token')
  const session = parameters.get('session')
  const autoplay = parameters.get('autoplay') === 'true'

  /** 按播放方式渲染视频。 */
  function renderPlayer() {
    if (session) return <LivePlayer key={session + mode} session={session} mode={mode} autoplay={autoplay} />
    if (token) {
      return <Player key={`${token}-${mode}`} token={token} initialMode={mode} autoplay={autoplay}
        standalone loginFrom={location.pathname + location.search + location.hash} />
    }
    return <p role="alert" className="mx-4 text-center text-sm text-white">A playback session or stream token is required.</p>
  }

  return (
    <main className="flex min-h-dvh flex-col justify-center bg-[#0c1922]">
      {renderPlayer()}
    </main>
  )
}

/** 从路由读取播放参数并渲染直播页。 */
function LivePlayer({ session, mode, autoplay }: { session: string; mode: 'rtc' | 'mse'; autoplay: boolean }) {
  const [live] = useState(/** 为本次播放生成独立且仅驻留内存的标识。 */ () => {
    // 播放器重连时沿用实例标识，分享地址中不携带此标识。
    const player = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
    return { session, player }
  })
  return <Player token="" live={live} initialMode={mode} autoplay={autoplay} standalone />
}

/** 组织登录、初始化和受保护的管理页面路由。 */
function AdminRoutes() {
  const theme = useAdminTheme()
  return (
    <SessionProvider>
      <Routes>
        <Route path="/login" element={<LoginPage product={product} />} />
        <Route path="/setup" element={<SetupPage product={product} />} />
        <Route element={<RequireSession><AdminLayout product={product} pages={pages} {...theme} /></RequireSession>}>
          <Route index element={<Suspense fallback={<PageLoading />}><SystemPage /></Suspense>} />
          <Route path="/dashboard" element={<Navigate to="/" replace />} />
          <Route path="/system" element={<Navigate to="/" replace />} />
          <Route path="/streams" element={<Suspense fallback={<PageLoading />}><StreamsPage /></Suspense>} />
          <Route path="/video-wall" element={<Suspense fallback={<PageLoading />}><VideoWallPage /></Suspense>} />
          <Route path="/settings" element={<Suspense fallback={<PageLoading />}><SettingsPage /></Suspense>} />
          <Route path="/integrations" element={<Suspense fallback={<PageLoading />}><IntegrationsPage /></Suspense>} />
          <Route path="/push" element={<Suspense fallback={<PageLoading />}><PushPage /></Suspense>} />
          <Route path="/accounts" element={<Suspense fallback={<PageLoading />}><AccountsPage /></Suspense>} />
          <Route path="/recordings/:view?" element={<Suspense fallback={<PageLoading />}><RecordingsPage /></Suspense>} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </SessionProvider>
  )
}

createRoot(document.getElementById('root')!).render(
  <TooltipProvider delayDuration={240}>
    <BrowserRouter basename={basePath || '/'}>
      <Routes>
        <Route path="/rtc.html" element={<Standalone mode="rtc" />} />
        <Route path="/mse.html" element={<Standalone mode="mse" />} />
        <Route path="*" element={<AdminRoutes />} />
      </Routes>
    </BrowserRouter>
  </TooltipProvider>,
)
