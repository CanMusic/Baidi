import { createRoot } from 'react-dom/client'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router'
import { Video } from 'lucide-react'
import { AdminLayout } from './layout/admin'
import { TooltipProvider } from './ui/tooltip'
import { basePath } from './lib/base-path.ts'
import webPackage from '../package.json'
import { StreamsPage } from './streams/page'
import { NodesPage } from './nodes/page'
import { MediaDetailPage } from './streams/detail'
import './index.css'

const product = 'Baidi Server'
const pages = [
  { to: '/', label: 'Streams', icon: Video },
]

createRoot(document.getElementById('root')!).render(
  <TooltipProvider delayDuration={240}>
    <BrowserRouter basename={basePath || '/'}>
      <Routes>
        <Route element={<AdminLayout product={product} version={webPackage.version} pages={pages} />}>
          <Route index element={<StreamsPage />} />
          <Route path="/streams/:id" element={<MediaDetailPage />} />
          <Route path="/settings/edges" element={<NodesPage />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  </TooltipProvider>,
)
