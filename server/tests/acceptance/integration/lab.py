#!/usr/bin/env python3
"""启动、初始化或清理独立的 Baidi 联调栈。"""

import argparse
from base64 import b32encode, b64encode
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
from urllib.request import Request, urlopen

from api import Api, wait

ROOT = Path(__file__).resolve().parent


class Lab:
    def __init__(self, capacity=False):
        self.port = 18101 if capacity else int(os.getenv("WEBRTSP_LAB_PORT", "18081"))
        self.name = "capacity" if capacity else ("lab" if self.port == 18081 else f"lab-{self.port}")
        self.directory = ROOT / "data" / self.name
        self.file = self.directory / "credentials.json"
        self.nodes = 10 if capacity else 1
        self.count = 100 if capacity else 2
        self.cloud_url = f"http://127.0.0.1:{self.port + self.nodes}"
        self.media_url = f"http://127.0.0.1:{self.port + self.nodes + 1}"
        self.totp = self.directory / "totp" if capacity else Path.home() / ".config/totp/secret"
        self.credentials = json.loads(self.file.read_text()) if self.file.exists() else {}

    def edge_url(self, index=0):
        return f"http://localhost:{self.port + index}"

    def save(self):
        temporary = self.file.with_suffix(".tmp")
        with open(temporary, "w", opener=lambda path, flags: os.open(path, flags, 0o600)) as output:
            json.dump(self.credentials, output, indent=2)
        temporary.replace(self.file)

    def prepare(self):
        if self.credentials:
            return
        self.directory.mkdir(parents=True, mode=0o700, exist_ok=True)
        if self.nodes > 1:
            # 容量栈使用独立的临时凭据，退出后随该栈一起删除。
            self.totp.write_text(b32encode(secrets.token_bytes(20)).decode())
        self.credentials = {
            "project": f"webrtsp-{self.name}-{secrets.token_hex(5)}",
            "media": secrets.token_hex(24),
            "edges": [secrets.token_urlsafe(24) for _ in range(self.nodes)],
            "keys": [secrets.token_hex(32) for _ in range(self.nodes)],
            "nodes": [],
        }
        self.save()

    def compose(self, *args, capture=False, data=None):
        if not self.credentials:
            raise RuntimeError("请先执行 python3 lab.py up")
        keys = self.credentials["keys"]
        env = dict(os.environ, LAB_MTX_PASSWORD=self.credentials["media"], LAB_TOTP_FILE=str(self.totp), LAB_EDGE_KEY=keys[0],
                   LAB_EDGE_PORT=str(self.port), LAB_CLOUD_PORT=str(self.port + self.nodes),
                   LAB_MTX_PORT=str(self.port + self.nodes + 1))
        command = ["docker", "compose", "--env-file", os.devnull, "-p", self.credentials["project"],
                   "-f", "compose.yaml"]
        if self.nodes > 1:
            extra = self.directory / "edges.json"
            services = {}
            for i in range(1, self.nodes):
                env[f"LAB_EDGE_{i}_KEY"] = keys[i]
                services[f"edge{i}"] = {
                    "image": "baidi-edge:1.1.0", "init": True, "pull_policy": "never",
                    "environment": {"AUTH_ENCRYPTION_KEY": "${LAB_EDGE_%d_KEY}" % i},
                    "ports": [f"127.0.0.1:{self.port+i}:8080"], "volumes": ["/data", "/recordings", "/media"],
                }
            extra.write_text(json.dumps({"services": services}))
            command.extend(["-f", str(extra)])
        result = subprocess.run([*command, *args], env=env, cwd=ROOT, check=True, input=data,
                                stdout=subprocess.PIPE if capture else None)
        return result.stdout

    def media(self, resource):
        basic = b64encode(f"observer:{self.credentials['media']}".encode()).decode()
        request = Request(f"{self.media_url}/v3/{resource}", headers={"Authorization": "Basic " + basic})
        with urlopen(request, timeout=5) as response:
            return json.load(response)

    def readers(self, camera):
        return len(self.media("paths/get/" + camera)["readers"])

    def edge(self, i=0):
        return Api(self.edge_url(i)).login(self.credentials["edges"][i])

    def backend(self):
        return Api(self.cloud_url).authorize(self.credentials["app"])

    def configure(self, i):
        edge = self.edge(i)
        existing = {item["token"] for item in edge.call("streams?pageSize=100")["items"]}
        tokens = [f"CAM{n+1:03}" for n in range(self.count)]
        for n, token in enumerate(tokens):
            if token not in existing:
                edge.call("streams", "POST", {
                    "token": token, "name": token if self.nodes == 1 else f"N{i+1:02}-{token}",
                    "rtspUrl": f"rtsp://mediamtx:8554/CAM00{1+n%2}",
                    "enabled": True, "transport": "tcp", "pullMode": "on-demand",
                }, 201)
        issued = self.credentials["nodes"][i]
        edge.call("push/exports", "PUT", {"sources": tokens})
        edge.call("push/config", "PUT", {
            "enabled": True, "url": "http://cloud:8080", "nodeId": issued["node"]["id"],
            "token": issued["token"], "ignoreCertificateErrors": False,
        })

    def up(self):
        self.prepare()
        self.compose("up", "-d", "--wait", "--wait-timeout", "120")
        for cam in ["CAM001", "CAM002"]:
            wait(f"{cam} 上线", lambda: self.media(f"paths/get/{cam}")["ready"])
        credentials = self.credentials
        cloud = Api(self.cloud_url)
        if self.nodes > 1 or "app" not in credentials or len(credentials["nodes"]) < self.nodes:
            from getpass import getpass
            cloud.headers = {"Origin": self.cloud_url, "X-Requested-With": "changfeng"}
            if self.nodes > 1:
                code = self.compose("exec", "-T", "-w", "/opt/baidi/server", "cloud", "node", "-e",
                    "const secret = require('node:fs').readFileSync('/home/node/.config/totp/secret','utf8');"
                    "console.log(require('otplib').generateSync({secret}))", capture=True).decode().strip()
            else:
                code = getpass("Changfeng 验证码：")
            cloud.call("auth/login", "POST", {"code": code})
        if "app" not in credentials:
            credentials["app"] = cloud.call("integrations/apps", "POST", {"name": "Changfeng"}, 201)
            self.save()
        while len(credentials["nodes"]) < self.nodes:
            node = cloud.call("push/nodes", "POST", {"name": f"Edge-{len(credentials['nodes'])+1:02}"}, 201)
            credentials["nodes"].append(node)
            self.save()
        if not credentials.get("configured"):
            with ThreadPoolExecutor(self.nodes) as pool:
                list(pool.map(self.configure, range(self.nodes)))
            credentials["configured"] = True
            self.save()
        client = self.backend()

        def synced():
            items = client.call("live/sources")["items"]
            return len({item["id"] for item in items}) == self.count * self.nodes and all(
                item["available"] for item in items)

        wait("Cloud 完成清单同步", synced)
        print(f"已上线 {self.nodes} 个节点，{self.nodes*self.count} 路视频源", flush=True)
        if self.nodes == 1:
            print(f"Edge   {self.edge_url()}  admin  {credentials['edges'][0]}")
            print(f"Server {self.cloud_url}")
            print("节点 ID", credentials["nodes"][0]["node"]["id"])
            for key in ["client_id", "client_secret"]:
                print(key, credentials["app"][key])
            print("请妥善保管凭据", self.file)
        return cloud

    def down(self, reset=False):
        if self.credentials:
            self.compose("down", *(["-v"] if reset else []))
            if reset:
                shutil.rmtree(self.directory)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["up", "down", "reset"])
    options = parser.parse_args()
    lab = Lab()
    if options.action == "up":
        lab.up()
    else:
        lab.down(options.action == "reset")
