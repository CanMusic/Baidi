#!/usr/bin/env python3
"""在独立 Compose 环境验证摄像机、原播放器和录像断流恢复。"""

import argparse
import base64
import os
import time
from urllib.parse import urlencode
from uuid import uuid4

from fixture import Fixture
from playback import Api, DEFAULT_URL, FIXTURE_HOST, FIXTURE_RTSP_PORT, FIXTURE_API_PORT, ensure_video_advances, outcome
from webdriver import browser_session, eventually


def player_status(browser):
    return browser.execute("return document.querySelector('[role=status]')?.textContent")


def check_source_recovery(browser, api, fixture, args, token):
    browser.navigate(api.playback(args.mode, token))
    ensure_video_advances(browser, args.mode)
    session = api.call("recordings/sessions", "POST", {"token": token}, expected=201)
    try:
        def clips():
            return api.call("recordings/files?" + urlencode({"token": token, "pageSize": 100}))["items"]

        eventually("首个录像片段可用", clips, timeout=60)
        for outage_seconds in args.outage_seconds:
            existing = {clip["id"] for clip in clips()}
            started = time.monotonic()
            fixture.stop("av")
            eventually("播放器在 60 秒内显示离线", lambda: "offline" in (player_status(browser) or "").lower(), timeout=60)
            offline_elapsed = time.monotonic() - started
            time.sleep(max(0, outage_seconds - (time.monotonic() - started)))
            fixture.start("av")
            ensured_on = time.monotonic()
            ensure_video_advances(browser, args.mode, timeout=105)
            recovery_elapsed = time.monotonic() - ensured_on
            assert recovery_elapsed <= 120

            def recovered_clip():
                return next((clip for clip in clips() if clip["id"] not in existing and clip.get("gapBefore")), None)

            gap = eventually("恢复后写入带断流缺口的新片段", recovered_clip, timeout=60)["gapBefore"]
            assert gap["startedAt"] < gap["endedAt"], gap
            sessions = api.call("recordings/sessions?" + urlencode({"token": token}))["items"]
            assert any(item["id"] == session["id"] for item in sessions)
            outcome(f"设备中断 {outage_seconds} 秒，{offline_elapsed:.1f} 秒提示离线，"
                    f"源恢复后 {recovery_elapsed:.1f} 秒续播，同一录像任务写入带缺口的新片段")
    finally:
        api.call(f"recordings/sessions/{session['id']}/stop", "POST", expected=204)
    browser.navigate("about:blank")
    if args.pull_mode == "always":
        fixture.check_readers("av", 1)
        fixture.stop("av")
        fixture.check_readers("av", 0)
        fixture.start("av")
        eventually("无人观看时常拉流恢复", lambda: fixture.readers("av"), timeout=120)
        outcome("无人观看时常拉流恢复")


def simulate_network(browser, offline):
    browser.request("POST", "/goog/cdp/execute", {"cmd": "Network.emulateNetworkConditions", "params": {
        "offline": offline, "latency": 0, "downloadThroughput": -1, "uploadThroughput": -1,
    }})


def check_player_recovery(browser, api, token, mode):
    app = api.call("integrations/apps", "POST", {"name": "断线恢复验收"}, expected=201)
    try:
        basic = base64.b64encode(f"{app['client_id']}:{app['client_secret']}".encode()).decode()
        access = api.call("live/token", "POST", {"grant_type": "client_credentials"},
                          authorization=f"Basic {basic}", form=True)
        bearer = f"Bearer {access['access_token']}"
        session = api.call("live/sessions", "POST", {"sourceId": token, "mode": mode}, expected=201, authorization=bearer)
        browser.navigate(session["url"])
        ensure_video_advances(browser, mode)
        api.call(f"live/sessions/{session['id']}/keepalive", "POST", authorization=bearer)
        original = browser.request("GET", "/window")
        browser.request("POST", "/goog/cdp/execute", {"cmd": "Network.enable", "params": {}})
        started = time.monotonic()
        simulate_network(browser, True)
        try:
            eventually("原播放器离线", lambda: "offline" in (player_status(browser) or "").lower(), timeout=25)
            time.sleep(max(0, 30 - (time.monotonic() - started)))
            api.call(f"live/sessions/{session['id']}/keepalive", "POST", authorization=bearer)
            # Wait through the server's two heartbeat intervals before attempting to take over.
            time.sleep(max(0, 43 - (time.monotonic() - started)))
            other = browser.request("POST", "/window/new", {"type": "tab"})["handle"]
            browser.request("POST", "/window", {"handle": other})
            try:
                browser.navigate(session["url"])
                eventually("另一个播放器不能接管会话", lambda: player_status(browser) == "Playback failed", timeout=15)
            finally:
                browser.request("DELETE", "/window")
                browser.request("POST", "/window", {"handle": original})
        finally:
            simulate_network(browser, False)
        api.call(f"live/sessions/{session['id']}/keepalive", "POST", authorization=bearer)
        ensure_video_advances(browser, mode, timeout=max(1, 75 - (time.monotonic() - started)))
        elapsed = time.monotonic() - started
        assert elapsed <= 90
        outcome(f"原播放器在断网后 {elapsed:.1f} 秒恢复，另一个播放器不能接管")
    finally:
        api.call(f"integrations/apps/{app['id']}", "DELETE", expected=204)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default=DEFAULT_URL)
    parser.add_argument("--fixture-host", default=FIXTURE_HOST)
    parser.add_argument("--fixture-rtsp-port", type=int, default=FIXTURE_RTSP_PORT)
    parser.add_argument("--fixture-api-port", type=int, default=FIXTURE_API_PORT)
    parser.add_argument("--chrome-driver", default=os.getenv("CHROMEDRIVER", "chromedriver"))
    parser.add_argument("--outage-seconds", type=int, nargs="+", default=[20, 600])
    parser.add_argument("--mode", choices=["mse", "rtc"], default="mse")
    parser.add_argument("--pull-mode", choices=["always", "on-demand"], default="always")
    args = parser.parse_args()
    if min(args.outage_seconds) <= 0:
        parser.error("--outage-seconds 必须是正整数")
    api = Api(args.url)
    api.configure_recordings()
    token = "recovery-" + uuid4().hex[:8]
    try:
        with Fixture(args.fixture_rtsp_port, args.fixture_api_port, args.fixture_host) as fixture:
            fixture.start("av")
            api.create(token, "断流恢复验收", fixture, "av", "tcp")
            api.call(f"streams/{token}", "PUT", {"pullMode": args.pull_mode})
            with browser_session("chrome", args.chrome_driver) as browser:
                api.sign_in_browser(browser)
                check_source_recovery(browser, api, fixture, args, token)
                check_player_recovery(browser, api, token, args.mode)
    finally:
        api.close()


if __name__ == "__main__":
    main()
