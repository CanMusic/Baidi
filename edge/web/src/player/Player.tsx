import { useCallback, useRef, useState } from 'react';
import { Info, Maximize, Play, Radio, Square, Volume2, VolumeX } from 'lucide-react';
import { Link } from 'react-router';
import { Button } from '../ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import type { LivePlayback, PlaybackMode } from './protocol';
import { usePlayback } from './use-playback';

interface PlayerProps {
  token: string;
  live?: LivePlayback;
  initialMode?: PlaybackMode;
  autoplay?: boolean;
  standalone?: boolean;
  loginFrom?: string;
  muted?: boolean;
  compact?: boolean;
}

const stateLabels = {
  idle: 'Stopped',
  connecting: 'Connecting…',
  playing: 'Playing',
  buffering: 'Buffering…',
  offline: 'Offline · Reconnecting',
  gesture: 'Ready to play',
  error: 'Playback failed',
  'authentication-required': 'Sign-in required',
};

type Playback = ReturnType<typeof usePlayback>;

/** 渲染视频画面、播放状态和控制栏。 */
export function Player({ token, initialMode = 'mse', autoplay = false, standalone = false, live, loginFrom, muted: mutedProp, compact = false }: PlayerProps) {
  const [mode, setMode] = useState(initialMode);
  const [localMuted, setMuted] = useState(true);
  const muted = mutedProp ?? localMuted;
  const [selection, setSelection] = useState<'initial' | 'manual' | 'fallback'>('initial');

  const fallback = useCallback(/** MSE 播放失败时回退到 WebRTC，当前预览只自动切换一次。 */ () => {
    setMode('rtc');
    setSelection('fallback');
  }, []);
  const allowFallback = !standalone && !live && selection === 'initial' && mode === 'mse';
  const player = usePlayback({
    token, mode, live, canSignIn: Boolean(loginFrom), onFallback: allowFallback ? fallback : undefined,
  }, autoplay);
  const { container, fullscreen, controlsError } = useFullscreen(player.video);

  /** 手动切换后保持用户选择，点击当前模式不重连。 */
  function changeMode(value: PlaybackMode) {
    if (mode === value) return;
    setMode(value);
    setSelection('manual');
  }

  return (
    <div ref={container} className={`flex w-full flex-col overflow-hidden bg-slate-950 text-slate-100 ${compact ? 'h-full' : standalone ? 'h-dvh' : 'rounded-xl'}`}>
      <VideoScreen player={player} muted={muted} standalone={standalone || compact} loginFrom={loginFrom} />
      <div className={compact ? "absolute inset-x-2 top-2 flex justify-end" : "flex min-h-12 flex-wrap items-center justify-between gap-2 bg-slate-950 px-2 py-1.5 sm:px-3"}>
        {!compact && <div className="flex flex-wrap items-center gap-1">
          <Control label="Stop" action={player.stop} disabled={player.state === 'idle' || player.state === 'authentication-required'}><Square className="size-4" /></Control>
          <Control label={muted ? 'Unmute' : 'Mute'} action={() => setMuted((value) => !value)}>
            {muted ? <VolumeX className="size-4" /> : <Volume2 className="size-4" />}
          </Control>
          <Control label="Full screen" action={() => void fullscreen()}><Maximize className="size-4" /></Control>
          {!standalone && <ModeSelector mode={mode} onChange={changeMode} />}
        </div>}
        <PlaybackStatus player={player} controlsError={controlsError} fellBack={selection === 'fallback'} />
      </div>
    </div>
  );
}

/** 管理容器全屏，浏览器仅支持原生视频全屏时使用视频元素。 */
function useFullscreen(video: Playback['video']) {
  const container = useRef<HTMLDivElement>(null);
  const [controlsError, setControlsError] = useState('');

  /** 切换播放器的全屏状态。 */
  async function fullscreen() {
    const nativeVideo = video.current as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
    setControlsError('');
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (document.fullscreenEnabled) await container.current?.requestFullscreen();
      else if (nativeVideo?.webkitEnterFullscreen) nativeVideo.webkitEnterFullscreen();
      else setControlsError('Full screen is unavailable on this page.');
    } catch {
      setControlsError('Full screen is unavailable on this page.');
    }
  }

  return { container, fullscreen, controlsError };
}

/** 显示视频画面及当前可用的播放或登录入口。 */
function VideoScreen({ player, muted, standalone, loginFrom }: {
  player: Playback;
  muted: boolean;
  standalone: boolean;
  loginFrom?: string;
}) {
  const canPlay = !player.ended && ['idle', 'gesture', 'error'].includes(player.state);

  return (
    <div className={`relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black ${standalone ? '' : 'aspect-video'}`}>
      <video ref={player.video} muted={muted} playsInline disableRemotePlayback
        className="absolute inset-0 size-full object-contain"
        aria-label="Video" />
      {canPlay && (
        <Button type="button" variant="outline" size="icon" onClick={player.play} aria-label="Play"
          className="z-10 size-14 rounded-full border-white/30 bg-slate-900/90 text-white hover:bg-slate-700 hover:text-white">
          <Play className="size-6" />
        </Button>
      )}
      {player.state === 'authentication-required' && loginFrom && (
        <Button asChild variant="outline" className="z-10 border-white/30 bg-slate-900/90 text-white hover:bg-slate-700 hover:text-white">
          <Link to="/login" state={{ from: loginFrom }}>Sign in to continue playback</Link>
        </Button>
      )}
    </div>
  );
}

/** 显示当前播放方式并允许用户手动切换。 */
function ModeSelector({ mode, onChange }: { mode: PlaybackMode; onChange: (mode: PlaybackMode) => void }) {
  return (
    <div aria-label="Playback mode" role="group" className="ml-1 flex gap-1 rounded-md bg-slate-900 p-0.5">
      {(['rtc', 'mse'] as const).map(/** 生成可用播放模式按钮。 */ (value) => (
        <Button key={value} type="button" size="sm" variant="ghost" aria-pressed={mode === value} onClick={() => onChange(value)}
          className={`h-7 px-2 text-xs ${mode === value ? 'bg-slate-700 text-white' : 'text-slate-300'} hover:bg-slate-700 hover:text-white`}>
          {value === 'rtc' ? 'WebRTC' : 'MSE'}
        </Button>
      ))}
    </div>
  );
}

/** 汇总连接状态、编码兼容性和实际播放参数。 */
function PlaybackStatus({ player, controlsError, fellBack }: {
  player: Playback;
  controlsError: string;
  fellBack: boolean;
}) {
  const audioWarning = player.state === 'playing' && player.source?.audioCodec && !player.media.audioCodec
    ? `Source audio (${player.source.audioCodec}) is unsupported in this playback mode.`
    : '';
  const description = [
    player.message,
    controlsError,
    audioWarning,
    player.size ? `Resolution ${player.size}` : '',
    player.media.videoCodec ? `Video ${player.media.videoCodec}` : '',
    player.media.audioCodec ? `Audio ${player.media.audioCodec}` : '',
  ].filter(Boolean);

  return (
    <div className="flex items-center gap-1.5">
      <span role="status" className={`inline-flex items-center gap-1.5 text-xs ${['error', 'offline', 'authentication-required'].includes(player.state) ? 'text-rose-300' : 'text-slate-300'}`}>
        <Radio className={`size-3.5 ${player.state === 'playing' ? 'text-emerald-400' : ''}`} />
        {stateLabels[player.state]}
      </span>
      {fellBack && <span role="status" className="text-xs text-slate-300">Switched to WebRTC</span>}
      {description.length > 0 && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button type="button" size="icon" variant="ghost" aria-label="Playback details"
              className="size-8 text-slate-300 hover:bg-slate-800 hover:text-white">
              <Info className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {description.map((entry) => <p key={entry}>{entry}</p>)}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

/** 渲染带提示的播放控制按钮。 */
function Control({ label, action, disabled, children }: {
  label: string;
  action: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" size="icon" variant="ghost" aria-label={label} onClick={action} disabled={disabled}
          className="size-8 text-slate-200 hover:bg-slate-800 hover:text-white">
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
