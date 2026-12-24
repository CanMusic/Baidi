import { useEffect, useRef, useState } from 'react';
import { endLive, idleView, PlaybackSession, type PlaybackSettings } from './playback-session';

/** 将用户的播放请求绑定到当前视频元素，播放参数变化时替换整个会话。 */
export function usePlayback({ token, mode, live, canSignIn, onFallback }: PlaybackSettings, autoplay: boolean) {
  const video = useRef<HTMLVideoElement>(null);
  const [requested, setRequested] = useState(autoplay);
  const [view, setView] = useState(idleView);
  const [attempt, retry] = useState(0);
  const [ended, setEnded] = useState(false);

  useEffect(/** 仅在有视频元素且已请求播放时创建会话。 */ () => {
    if (!video.current || (!token && !live) || !requested) return;
    const session = new PlaybackSession({
      token, mode, video: video.current, live, canSignIn, onFallback,
      /** 合并同一轮事件产生的界面更新。 */
      update: changes => setView(previous => ({ ...previous, ...changes })),
    });
    return session.start();
  }, [attempt, canSignIn, live, mode, onFallback, requested, token]);

  /** 用户手势可恢复被浏览器阻止的播放，其他重试重新建立连接。 */
  function play() {
    if (requested && view.state === 'gesture') {
      void video.current?.play().catch(/** 保留手动播放入口以便用户再次尝试。 */ () => {
        setView(previous => ({ ...previous, message: 'The browser blocked playback. Try again.' }));
      });
      return;
    }
    setRequested(true);
    if (requested) retry((previous) => previous + 1);
  }

  /** 停止播放。直播凭据释放后禁止再次使用。 */
  function stop() {
    endLive(live);
    if (live) setEnded(true);
    setRequested(false);
  }

  return { video, ...(requested ? view : idleView), play, stop, ended };
}
