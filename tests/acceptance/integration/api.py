"""仅用于回环地址联调。管理员、后端和播放器使用独立的认证头。"""

from base64 import b64encode
from http.client import HTTPConnection
import json
import time
from urllib.parse import urlsplit


def wait(label, predicate, timeout=60, interval=.5):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            last = predicate()
            if last:
                return last
        except (OSError, RuntimeError) as error:
            last = str(error)
        time.sleep(interval)
    raise AssertionError(f"{label}超时，最后观察值 {last}")


class Api:
    def __init__(self, url):
        self.url = url
        self.headers = {}

    def call(self, path, method="GET", body=None, expected=200, headers=None):
        base = urlsplit(self.url)
        connection = HTTPConnection(base.hostname, base.port, timeout=15)
        try:
            fields = {**self.headers, **(headers or {})}
            if isinstance(body, dict):
                body = json.dumps(body).encode()
                fields["Content-Type"] = "application/json"
            connection.request(method, "/api/" + path, body=body, headers=fields)
            response = connection.getresponse()
            content = response.read()
            if response.status != expected:
                raise RuntimeError(f"{method} {path} 预期 {expected}，收到 {response.status} {content[:300]!r}")
            cookie = response.getheader("Set-Cookie")
            if cookie:
                self.headers["Cookie"] = cookie.split(";")[0]
            return json.loads(content) if content else None
        finally:
            connection.close()

    def login(self, password):
        self.headers = {"Origin": self.url}
        initialized = self.call("auth/status")["initialized"]
        action = "login" if initialized else "bootstrap"
        session = self.call("auth/" + action, "POST", {"username": "admin", "password": password},
                            200 if initialized else 201)
        self.headers["X-CSRF-Token"] = session["csrfToken"]
        return self

    def authorize(self, app):
        basic = b64encode(f"{app['client_id']}:{app['client_secret']}".encode()).decode()
        access = self.call("live/token", "POST", "grant_type=client_credentials", headers={
            "Authorization": "Basic " + basic, "Content-Type": "application/x-www-form-urlencoded",
        })
        self.headers = {"Authorization": "Bearer " + access["access_token"]}
        return self

    def session(self, source_id):
        return self.call("live/sessions", "POST", {"sourceId": source_id}, 201)

    def renew(self, session):
        self.call(f"live/sessions/{session['id']}/keepalive", "POST")

    def end(self, session):
        self.call(f"live/sessions/{session['id']}", "DELETE", expected=204)
