#!/usr/bin/env python3
"""验证 Cloud 跨域 iframe 实际出帧、主动停止和断线恢复。"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import os
from pathlib import Path
import sys
from threading import Event
import time

from playback import embedded_players, ensure_video_advances, outcome
from recovery import player_status, simulate_network
from webdriver import browser_session, eventually

sys.path.insert(0, str(Path(__file__).parent / "integration"))
from lab import Lab


@contextmanager
def watching(lab, browser, camera, size):
    backend = lab.backend()
    source = next(s for s in backend.call("live/sources")["items"] if s["name"] == camera)
    session = backend.session(source["id"])
    stop = Event()

    def keepalive():
        # 应用访问令牌只有 5 分钟有效期。断流期间也要持续续约。
        while not stop.wait(30):
            lab.backend().renew(session)

    with ThreadPoolExecutor(1) as pool, embedded_players({camera: session["url"]}) as page:
        renewal = pool.submit(keepalive)
        try:
            browser.navigate(page)
            browser.frame(0)
            ensure_video_advances(browser, "hls", timeout=60, size=size)
            yield
        finally:
            stop.set()
            renewal.result()
        browser.execute("document.querySelector('button[aria-label=停止]').click()")
        eventually("播放器停止", lambda: player_status(browser) == "Stopped")
        browser.frame()
        browser.navigate("about:blank")
        eventually("主动停止后回收上游", lambda: not lab.readers(camera), timeout=20)


def recover(lab, browser, component, duration):
    player = component == "player"
    if player:
        browser.request("POST", "/goog/cdp/execute", {"cmd": "Network.enable", "params": {}})
        duration = 40
    started = time.monotonic()
    if player:
        simulate_network(browser, True)
    else:
        lab.compose("stop", "-t", "3", component)
    stopped = time.monotonic()
    print(f"{component} 已中断，等待 {duration} 秒", flush=True)
    try:
        eventually("60 秒内提示离线", lambda: "offline" in (player_status(browser) or "").lower(),
                   timeout=max(1, 60 - (time.monotonic() - started)))
        offline = time.monotonic() - started
        assert offline <= 60
        time.sleep(max(0, stopped + duration - time.monotonic()))
    finally:
        restored = time.monotonic()
        if player:
            simulate_network(browser, False)
        else:
            lab.compose("start", component)
    limit = started + 90 if player else restored + 120
    ensure_video_advances(browser, "hls", timeout=max(1, limit-time.monotonic()), size=(1280, 720))
    assert time.monotonic() <= limit
    outcome(f"{component} 中断 {duration} 秒，{offline:.1f} 秒提示离线，恢复后 {time.monotonic()-restored:.1f} 秒续播")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", choices=["chrome", "edge", "safari"], nargs="+",
                        default=["chrome", "edge", "safari"])
    parser.add_argument("--fault", choices=["cam001", "edge", "player"], nargs="+", default=[])
    parser.add_argument("--outage-seconds", type=int, default=600)
    args = parser.parse_args()
    if args.outage_seconds <= 0:
        parser.error("断流时间必须为正整数")
    if "player" in args.fault and args.browser != ["chrome"]:
        parser.error("播放器断网使用 Chrome DevTools，请指定 --browser chrome")
    lab = Lab()
    for name in args.browser:
        with browser_session(name, os.getenv("CHROMEDRIVER", "chromedriver")) as browser:
            with watching(lab, browser, "CAM001", (1280, 720)):
                for target in args.fault:
                    recover(lab, browser, target, args.outage_seconds)
            with watching(lab, browser, "CAM002", (1920, 1080)):
                outcome(f"{name} 跨域 iframe 720p 和 1080p 实际出帧")


if __name__ == "__main__":
    main()
