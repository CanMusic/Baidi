#!/usr/bin/env python3
"""Exercise the platform from the public API, desktop browsers and RTSP origin."""

import argparse
from contextlib import contextmanager
from html import escape
from http.cookiejar import CookieJar
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time
import traceback
from threading import Thread
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPCookieProcessor, Request, build_opener
from uuid import uuid4

from fixture import Fixture
from video_wall import check_wall
from webdriver import browser_session, decode_body, eventually, http_json


ROOT = Path(__file__).resolve().parents[2]
DEFAULT_URL = "http://127.0.0.1:18080"
FIXTURE_HOST = "mediamtx:8554"
FIXTURE_RTSP_PORT = 18554
FIXTURE_API_PORT = 19997
FRAME_SCRIPT = """
const video = document.querySelector('video')
if (!video) return {hasVideo: false, body: document.body.innerText.slice(0, 240)}
if (!video.acceptanceFrames && typeof video.requestVideoFrameCallback === 'function') {
  video.acceptanceFrames = {count: 0}
  const frame = () => {
    video.acceptanceFrames.count += 1
    video.requestVideoFrameCallback(frame)
  }
  video.requestVideoFrameCallback(frame)
}
return {
  width: video.videoWidth, height: video.videoHeight,
  frames: video.acceptanceFrames?.count ?? video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0,
  time: video.currentTime, paused: video.paused, ready: video.readyState,
  rtc: video.srcObject instanceof MediaStream,
  audioTracks: video.srcObject instanceof MediaStream ? video.srcObject.getAudioTracks().length : null,
  nav: Boolean(document.querySelector('nav')),
  body: document.body.innerText.slice(0, 240)
}
"""


def outcome(message):
    print(f"通过  {message}", flush=True)


def compose_command(project):
    return [
        "docker", "compose", "--env-file", "/dev/null", "-p", project,
        "-f", "tests/acceptance/compose.yaml",
    ]


class Api:
    def __init__(self, url):
        self.base_url = url.rstrip("/")
        entrance = urlsplit(self.base_url)
        self.origin = f"{entrance.scheme}://{entrance.netloc}"
        self.cookie_path = entrance.path or "/"
        self.tokens = []
        cookies = CookieJar()
        self.client = build_opener(HTTPCookieProcessor(cookies))
        self.session = os.getenv("WEBRTSP_ACCEPTANCE_SESSION")
        self.csrf = None
        eventually("Baidi 已就绪", lambda: http_json(f"{self.base_url}/api/health")[0] == 200, timeout=30)
        status = self.call("auth/status")
        if self.session:
            self.csrf = status.get("csrfToken")
            if not self.csrf:
                raise RuntimeError("验收管理员会话无效或已过期")
            return
        if status["initialized"]:
            raise RuntimeError("请使用全新的验收卷，或提供 WEBRTSP_ACCEPTANCE_SESSION")
        setup = self.call("auth/bootstrap", "POST", {
            "username": "acceptance-admin", "password": secrets.token_urlsafe(24),
        }, expected=201)
        self.csrf = setup["csrfToken"]
        self.session = next(cookie.value for cookie in cookies if cookie.name == "webrtsp_session")

    def open(self, route, method="GET", payload=None, headers=None):
        headers = {"Origin": self.origin, **(headers or {})}
        if self.session:
            headers["Cookie"] = f"webrtsp_session={self.session}"
        if self.csrf:
            headers["X-CSRF-Token"] = self.csrf
        return self.client.open(
            Request(f"{self.base_url}/api/{route}", data=payload, headers=headers, method=method), timeout=10
        )

    def call(self, route, method="GET", payload=None, expected=200, authorization=None, form=False):
        headers = {}
        if authorization:
            headers["Authorization"] = authorization
        body = None
        if payload is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded" if form else "application/json"
            body = (urlencode(payload) if form else json.dumps(payload)).encode()
        try:
            with self.open(route, method, body, headers) as response:
                status, data = response.status, decode_body(response)
        except HTTPError as error:
            with error:
                status, data = error.code, decode_body(error)
        if status != expected:
            raise RuntimeError(f"{method} {route} 预期 {expected}，收到 {status} {data}")
        if expected != 204 and not isinstance(data, dict):
            raise RuntimeError(f"{method} {route} 未返回 JSON 对象")
        return data

    def configure_recordings(self):
        settings = {"segmentSeconds": 6, "minFreeBytes": 0}
        values = self.call("settings", "PATCH", settings)["values"]
        assert all(values[key] == value for key, value in settings.items()), values

    def sign_in_browser(self, browser):
        browser.navigate(self.base_url + "/api/health")
        browser.request("POST", "/cookie", {"cookie": {
            "name": "webrtsp_session", "value": self.session, "path": self.cookie_path,
            "httpOnly": True, "sameSite": "Strict",
            "secure": self.base_url.startswith("https://"),
        }})

    def status(self, token):
        return self.call(f"streams/{token}/status")

    def check_clients(self, token, clients):
        def match():
            status = self.status(token)
            if status["clients"] != clients:
                raise RuntimeError(f"实际客户端数 {status['clients']}")
            return status

        return eventually(f"{token} 客户端数应为 {clients}", match)

    def create(self, token, name, fixture, path, transport):
        result = self.call("streams", "POST", {
            "token": token, "name": name, "rtspUrl": fixture.source(path),
            "enabled": True, "transport": transport,
        }, expected=201)
        self.tokens.append(token)
        assert result["token"] == token and result["name"] == name, result
        assert result["rtspUrl"] == fixture.source(path), result
        assert result["pullMode"] == "on-demand", result
        return result

    def playback(self, mode, token):
        query = urlencode({"token": token, "autoplay": "true"})
        return f"{self.base_url}/{mode}.html?{query}"

    def delete(self, token):
        impact = self.call(f"streams/{token}/deletion")
        self.call(f"streams/{token}", "DELETE", {"confirmation": impact["confirmation"]}, expected=204)
        if token in self.tokens:
            self.tokens.remove(token)

    def close(self):
        for token in self.tokens[:]:
            self.delete(token)


@contextmanager
def embedded_players(urls):
    iframes = "".join(
        f'<iframe title="{mode}" allow="autoplay; fullscreen" allowfullscreen src="{escape(url)}"></iframe>'
        for mode, url in urls.items()
    )
    payload = f"""<!doctype html><html><head><style>
      body{{margin:0;display:flex;gap:8px}} iframe{{border:0;width:49vw;height:64vh}}
      </style></head><body>{iframes}</body></html>""".encode()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format_string, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/"
        finally:
            server.shutdown()
            thread.join()


def ensure_video_advances(browser, mode, audio=False, timeout=35, size=(640, 360)):
    def playing():
        state = browser.execute(FRAME_SCRIPT)
        if (state.get("width"), state.get("height")) != size or state.get("paused", True):
            raise RuntimeError(str(state))
        if state["rtc"] != (mode == "rtc") or state["nav"]:
            raise RuntimeError(str(state))
        if audio and not state["audioTracks"]:
            raise RuntimeError(str(state))
        return state

    first = eventually(f"{mode} 画面开始解码", playing, timeout=timeout)

    def frames_advance():
        after = playing()
        if after["frames"] < first["frames"] + 3 or after["time"] < first["time"] + .20:
            raise RuntimeError(f"初始 {first}，当前 {after}")
        return after

    result = eventually(f"{mode} 持续出帧", frames_advance, timeout=15)
    gained = result["frames"] - first["frames"]
    print(f"      {mode.upper()} {size[0]}×{size[1]}，至少新增 {gained} 帧", flush=True)


def exercise_api(api, fixture, tcp, udp):
    item = api.create(tcp, "验收 TCP", fixture, "av", "tcp")
    assert item["enabled"] and item["transport"] == "tcp", item
    assert item["createdAt"] and item["updatedAt"], item
    api.call("streams", "POST", {
        "token": tcp, "name": "重复", "rtspUrl": fixture.source("av"),
    }, expected=409)
    api.create(udp, "验收 UDP", fixture, "g711", "udp")
    path = f"streams/{tcp}"
    changes = api.call(path, "PUT", {"name": "验收 TCP 更新"}, expected=200)
    assert changes["token"] == tcp and changes["name"] == "验收 TCP 更新", changes
    disabled = api.call(path, "PUT", {"enabled": False})
    assert disabled["enabled"] is False, disabled
    assert api.status(tcp)["state"] == "disabled"
    assert api.call(path, "PUT", {"enabled": True})["enabled"] is True
    selection = api.call("streams?" + urlencode({"q": tcp, "pageSize": 1}))
    assert selection["total"] == 1 and selection["items"][0]["token"] == tcp, selection
    single = api.call(path)
    assert single["name"] == "验收 TCP 更新" and single["rtspUrl"] == fixture.source("av"), single
    outcome("REST 新增、查询、搜索、更新、启停、重复标识冲突及完整 RTSP 地址")

    assert api.call(path, "PUT", {"pullMode": "always"})["pullMode"] == "always"
    fixture.check_readers("av", 1)
    eventually("常拉流时获取音视频编码", lambda: api.status(tcp)["audioCodec"] == "AAC")
    assert api.status(tcp)["clients"] == 0
    assert api.call(path, "PUT", {"pullMode": "on-demand"})["pullMode"] == "on-demand"
    fixture.check_readers("av", 0)
    outcome("常拉流在无观众时接收音视频，切回按需拉流后释放上游")

    for token, path in ((tcp, "av"), (udp, "g711")):
        probe = api.call(f"streams/{token}/test", "POST")
        assert probe["ok"] and probe["videoCodec"].upper() == "H264", probe
        assert probe["audioCodec"], probe
        assert "fixture-password" not in str(probe), probe
        print(f"      {path} 探测视频 {probe['videoCodec']}，音频 {probe['audioCodec']}，"
              f"尺寸 {probe['width']}×{probe['height']}", flush=True)
        fixture.check_readers(path, 0)
    bad_probe = api.call(f"streams/{tcp}/test", "POST", {
        "rtspUrl": fixture.source("missing"), "transport": "tcp",
    })
    assert bad_probe["ok"] is False and "fixture-password" not in str(bad_probe), bad_probe
    assert api.call(f"streams/{tcp}/test", "POST")["ok"]
    system = api.call("system/status")
    assert system["engineOnline"] and system["totalStreams"] >= 2, system
    assert system["memoryBytes"] > 0 and system["cpuPercent"] >= 0, system
    outcome("TCP/UDP 连接探测、探测后回收、系统状态")


def exercise_browser(browser, api, fixture, tcp, udp, restart, reconnect):
    browser.navigate(api.playback("mse", tcp))
    ensure_video_advances(browser, "mse")
    browser.navigate(api.playback("rtc", udp))
    ensure_video_advances(browser, "rtc", audio=True)
    udp_session = fixture.check_readers("g711", 1)[0]
    assert udp_session["transport"].lower() == "udp", udp_session
    browser.navigate("about:blank")
    fixture.check_readers("av", 0)
    fixture.check_readers("g711", 0)
    outcome("独立 MSE 与 WebRTC 播放，G.711 音轨和实际 UDP 拉流")

    modes = {"rtc": api.playback("rtc", tcp), "mse": api.playback("mse", tcp)}
    with embedded_players(modes) as page:
        browser.navigate(page)
        for index, mode in enumerate(modes):
            browser.frame(index)
            ensure_video_advances(browser, mode)
            browser.frame()
        session = fixture.check_readers("av", 1)[0]
        assert session["transport"].lower() == "tcp", session
        api.check_clients(tcp, 2)
        eventually("视频源标记为正在拉流", lambda: api.status(tcp)["state"] == "pulling")
        system = api.call("system/status")
        assert system["activeStreams"] >= 1 and system["clients"] >= 2, system
        outcome("跨源 iframe 双协议持续出帧，同时共享一个 TCP 上游连接")
        browser.execute("document.querySelector('iframe[title=mse]').remove()")
        api.check_clients(tcp, 1)
        assert fixture.check_readers("av", 1)[0]["id"] == session["id"]
        browser.frame(0)
        ensure_video_advances(browser, "rtc")
        browser.frame()
        browser.navigate("about:blank")
        fixture.check_readers("av", 0)
        api.check_clients(tcp, 0)
        outcome("部分观众退出后上游保持，最后一名退出后归零")

    if reconnect:
        for mode, token, path in (("mse", tcp, "av"), ("rtc", udp, "g711")):
            browser.navigate(api.playback(mode, token))
            ensure_video_advances(browser, mode)
            fixture.check_readers(path, 1)
            assert api.call(f"streams/{token}", "PUT", {"enabled": False})["enabled"] is False
            eventually("已禁用播放器释放视频源", lambda: browser.execute("""
                const video = document.querySelector('video')
                return !video || (video.paused && !video.srcObject && !video.getAttribute('src'))
            """))
            fixture.check_readers(path, 0)
            api.check_clients(token, 0)
            assert api.call(f"streams/{token}", "PUT", {"enabled": True})["enabled"] is True
            outcome(f"播放中禁用后释放已打开的 {mode.upper()} 会话及上游")
        sources = {"mse": api.playback("mse", tcp), "rtc": api.playback("rtc", udp)}
        with embedded_players(sources) as page:
            browser.navigate(page)
            browser.frame(0)
            ensure_video_advances(browser, "mse")
            browser.frame()
            browser.frame(1)
            ensure_video_advances(browser, "rtc", audio=True)
            old_session = fixture.check_readers("av", 1)[0]["id"]
            other_session = fixture.check_readers("g711", 1)[0]["id"]
            fixture.stop("av")
            eventually("RTSP 源断开", lambda: not fixture.inspect("paths/get/av")["ready"])
            fixture.check_readers("av", 0)
            ensure_video_advances(browser, "rtc", audio=True)
            assert fixture.check_readers("g711", 1)[0]["id"] == other_session
            fixture.start("av")
            assert fixture.check_readers("av", 1)[0]["id"] != old_session
            browser.frame()
            browser.frame(0)
            ensure_video_advances(browser, "mse")
            browser.frame()
            outcome("RTSP 断线期间其他源继续出帧，故障源恢复后原页面续播")
            browser.navigate("about:blank")
            fixture.check_readers("av", 0)
            fixture.check_readers("g711", 0)

    if restart:
        for component in ("app", "go2rtc"):
            restart(component)
            eventually("引擎重新上线", lambda: api.call("system/status")["engineOnline"], timeout=45)
            item = api.call(f"streams/{tcp}")
            assert item["name"] == "验收 TCP 更新" and item["enabled"], item
            assert api.call(f"streams/{udp}")["transport"] == "udp"
            browser.navigate(api.playback("mse", tcp))
            ensure_video_advances(browser, "mse")
            browser.navigate(api.playback("rtc", udp))
            ensure_video_advances(browser, "rtc", audio=True)
            browser.navigate("about:blank")
            fixture.check_readers("av", 0)
            fixture.check_readers("g711", 0)
            name = "容器" if component == "app" else "go2rtc 进程"
            outcome(f"{name}重启后配置仍存在且两种协议均可播放")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default=DEFAULT_URL)
    parser.add_argument("--fixture-host", default=FIXTURE_HOST)
    parser.add_argument("--fixture-rtsp-port", type=int, default=FIXTURE_RTSP_PORT)
    parser.add_argument("--fixture-api-port", type=int, default=FIXTURE_API_PORT)
    parser.add_argument("--browser", nargs="+", choices=["chrome", "safari"], default=["chrome", "safari"])
    parser.add_argument("--chrome-driver", default=os.getenv("CHROMEDRIVER", "chromedriver"))
    parser.add_argument("--compose-project", default="webrtsp-e2e")
    parser.add_argument("--fixture-only", action="store_true")
    parser.add_argument("--wall-outage-seconds", type=int, default=0, help="增加视频墙断流恢复验收，指定断流秒数")
    parser.add_argument("--skip-restarts", action="store_true")
    args = parser.parse_args()

    def restart(component):
        compose = compose_command(args.compose_project)
        if component == "app":
            subprocess.run([*compose, "restart", "app"], check=True, cwd=ROOT)
            return
        find_pid = '''
        for file in /proc/[0-9]*/comm; do
            read -r name 2>/dev/null < "$file" || continue
            if [ "$name" = go2rtc ]; then
                pid=${file#/proc/}
                printf '%s' "${pid%/comm}"
                exit
            fi
        done
        '''

        def engine_pid():
            return subprocess.check_output([*compose, "exec", "-T", "app", "sh", "-c", find_pid],
                                           text=True, cwd=ROOT).strip()

        before = engine_pid()
        assert before.isdigit(), "找不到容器内 go2rtc 进程"
        subprocess.run([*compose, "exec", "-T", "app", "sh", "-c", 'kill -TERM "$1"', "sh", before],
                       check=True, cwd=ROOT)

        def replaced():
            current = engine_pid()
            return current.isdigit() and current != before

        eventually("容器内 go2rtc 进程重启", replaced, timeout=20)

    with Fixture(args.fixture_rtsp_port, args.fixture_api_port, args.fixture_host) as fixture:
        if not args.fixture_only:
            api = Api(args.url)
            eventually("Baidi 已就绪", lambda: api.call("system/status").get("engineOnline"), timeout=30)
        for path in ("av", "g711"):
            stream = fixture.start(path)
            assert len(stream["tracks"]) == 2, stream["tracks"]
            outcome(f"合成源 {path} 已上线，包含 {stream['tracks']}")
        if args.fixture_only:
            return
        tcp = f"e2e-tcp-{uuid4().hex[:8]}"
        udp = f"e2e-udp-{uuid4().hex[:8]}"
        try:
            exercise_api(api, fixture, tcp, udp)
            failures = []
            for index, name in enumerate(args.browser):
                last = index == len(args.browser) - 1
                try:
                    with browser_session(name, args.chrome_driver) as browser:
                        api.sign_in_browser(browser)
                        if args.wall_outage_seconds > 0:
                            check_wall(browser, api, fixture, tcp, udp, args.wall_outage_seconds)
                        exercise_browser(
                            browser, api, fixture, tcp, udp,
                            restart if last and not args.skip_restarts else None, last,
                        )
                except (AssertionError, OSError, RuntimeError, subprocess.CalledProcessError) as error:
                    failures.append(name)
                    print(f"失败  {name}", file=sys.stderr, flush=True)
                    traceback.print_exception(error)
                finally:
                    api.check_clients(tcp, 0)
                    api.check_clients(udp, 0)
            for token in (tcp, udp):
                api.delete(token)
                api.call(f"streams/{token}", expected=404)
            outcome("删除后查询返回 404")
            if failures:
                raise SystemExit("验收失败 " + "、".join(failures))
        finally:
            api.close()


if __name__ == "__main__":
    main()
