import { createRoot } from 'react-dom/client'
import { TooltipProvider } from '../ui/tooltip'
import { Player } from './Player'
import { embeddedSession } from './session'
import '../index.css'

const session = embeddedSession(location.search)
createRoot(document.getElementById('root')!).render(
  <TooltipProvider delayDuration={240}>
    {session ? <Player {...session} /> : <p role="alert" className="grid h-dvh place-items-center bg-black text-sm text-white">A valid playback session is required</p>}
  </TooltipProvider>,
)
