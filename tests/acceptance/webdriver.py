"""Minimal W3C WebDriver client for the installed Chrome, Edge and Safari."""

import contextlib
import json
import os
import shutil
import socket
import subprocess
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen


def local_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def decode_body(response):
    body = response.read()
    if not body:
        return None
    try:
        return json.loads(body)
    except json.JSONDecodeError:
        return body.decode(errors="replace")


def http_json(url, method="GET", payload=None, timeout=10):
    request = Request(
        url,
        method=method,
        data=json.dumps(payload, ensure_ascii=False).encode() if payload is not None else None,
        headers={"Content-Type": "application/json"} if payload is not None else {},
    )
    try:
        with urlopen(request, timeout=timeout) as response:
            return response.status, decode_body(response)
    except HTTPError as error:
        return error.code, decode_body(error)


def eventually(description, predicate, timeout=25):
    deadline = time.monotonic() + timeout
    observed = None
    while time.monotonic() < deadline:
        try:
            observed = predicate()
            if observed:
                return observed
        except (OSError, RuntimeError) as error:
            observed = str(error)
        time.sleep(.25)
    raise AssertionError(f"{description}超时（最后观察值 {observed!r}）")


class Browser:
    def __init__(self, base_url, session):
        self.base_url = base_url
        self.session = session

    def request(self, method, route, payload=None):
        status, result = http_json(
            f"{self.base_url}/session/{self.session}{route}", method, payload, timeout=35
        )
        if status >= 400:
            raise RuntimeError(f"WebDriver {route}: {result}")
        return result["value"]

    def navigate(self, url):
        self.request("POST", "/url", {"url": url})

    def execute(self, script, *args):
        return self.request("POST", "/execute/sync", {"script": script, "args": args})

    def frame(self, index=None):
        self.request("POST", "/frame", {"id": index})


@contextlib.contextmanager
def browser_session(name, chrome_driver):
    drivers = {"chrome": chrome_driver, "edge": os.getenv("EDGEDRIVER", "msedgedriver"), "safari": "safaridriver"}
    driver = shutil.which(drivers[name])
    if not driver:
        raise FileNotFoundError(f"找不到 {name} 的 WebDriver")
    port = local_port()
    base_url = f"http://127.0.0.1:{port}"
    arguments = ["--port", str(port)] if name == "safari" else [f"--port={port}"]
    process = subprocess.Popen(
        [driver, *arguments], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    try:
        eventually("WebDriver 启动", lambda: http_json(base_url + "/status")[0] == 200)
        capabilities = {"browserName": "MicrosoftEdge" if name == "edge" else name}
        if name == "edge" and os.getenv("EDGE_BINARY"):
            capabilities["ms:edgeOptions"] = {"binary": os.environ["EDGE_BINARY"]}
        if name == "chrome":
            capabilities["goog:chromeOptions"] = {"args": ["--window-size=1310,900"]}
        status, result = http_json(
            base_url + "/session",
            "POST",
            {"capabilities": {"alwaysMatch": capabilities}},
            timeout=35,
        )
        if status >= 400:
            raise RuntimeError(f"{name} 创建会话失败 {result}")
        session = result["value"]
        print(f"{name} {session['capabilities']['browserVersion']}", flush=True)
        browser = Browser(base_url, session["sessionId"])
        try:
            yield browser
        finally:
            browser.request("DELETE", "")
    finally:
        process.terminate()
        process.wait(timeout=5)
