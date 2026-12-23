import { createRoot } from 'react-dom/client'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router'
import { Network, Plug, Video } from 'lucide-react'
import { AdminLayout } from './layout/admin'
import { SessionProvider, RequireSession } from './auth/SessionProvider'
import { LoginPage } from './auth/login'
import { SetupPage } from './auth/setup'
import { IntegrationsPage } from './integrations/page'
import { TooltipProvider } from './ui/tooltip'
import { basePath } from './lib/base-path.ts'
import webPackage from '../package.json'
import { PasswordButton } from './auth/password'
import { StreamsPage } from './streams/page'
import { NodesPage } from './nodes/page'
import './index.css'

const product = 'WebRTSP Cloud'
const pages = [
  { to: '/', label: '视频源管理', icon: Video, table: true },
  { to: '/nodes', label: '节点管理', icon: Network },
  { to: '/integrations', label: '第三方应用', icon: Plug },
]

createRoot(document.getElementById('root')!).render(
  <TooltipProvider delayDuration={240}>
    <BrowserRouter basename={basePath || '/'}>
      <SessionProvider>
        <Routes>
          <Route path="/login" element={<LoginPage product={product} />} />
          <Route path="/setup" element={<SetupPage product={product} />} />
          <Route element={<RequireSession>
            <AdminLayout product={product} version={webPackage.version} pages={pages} actions={<PasswordButton />} />
          </RequireSession>}>
            <Route index element={<StreamsPage />} />
            <Route path="/nodes" element={<NodesPage />} />
            <Route path="/integrations" element={<IntegrationsPage />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </SessionProvider>
    </BrowserRouter>
  </TooltipProvider>,
)
