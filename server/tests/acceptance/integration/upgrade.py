#!/usr/bin/env python3
"""用原版 1.0.0 镜像创建数据，分两步升级并核对直播、授权和重启。"""

from base64 import b32encode
import json
import os
from pathlib import Path
import secrets
import subprocess
from tempfile import TemporaryDirectory

from api import Api, wait
from verify import Player

ROOT = Path(__file__).resolve().parent
REGISTRY = "shgbit-rd-registry-ee-r1n2xs-registry.cn-shanghai.cr.aliyuncs.com/space365"


def check_live(url, application, source):
    """使用升级前签发的应用凭据获取新的播放会话，读取实际媒体。"""
    client = Api(url).authorize(application)
    wait("原节点恢复发布", lambda: any(item["id"] == source and item["available"]
         for item in client.call("live/sources")["items"]))
    player = Player(client, source)
    try:
        init, segments = wait("首个播放清单", player.playlist)
        assert b"moov" in player.request(init)
        assert b"mdat" in player.request(segments[-1])
    finally:
        player.close()
    return client


def run(directory):
    """仅在独立项目中复用两端数据卷和节点密钥。"""
    name = "baidi-upgrade-" + secrets.token_hex(6)
    secret = directory / "totp"
    secret.write_text(b32encode(secrets.token_bytes(20)).decode())
    # 临时目录仅当前用户可进入，容器内 UID 1000 通过只读挂载读取测试密钥。
    secret.chmod(0o644)
    env = dict(os.environ, LAB_MTX_PASSWORD=secrets.token_hex(24), LAB_TOTP_FILE=str(secret),
               LAB_EDGE_KEY=secrets.token_hex(32), LAB_EDGE_PORT="18901", LAB_CLOUD_PORT="18902",
               LAB_MTX_PORT="18903", LAB_CLOUD_KEY=secrets.token_hex(32))
    override = directory / "legacy.json"

    def compose(*args, capture=False):
        """复用本地联调清单，禁止拉取其他镜像。"""
        result = subprocess.run(["docker", "compose", "--env-file", os.devnull, "-p", name,
                                 "-f", "compose.yaml", "-f", str(override), *args],
                                env=env, cwd=ROOT, check=True, text=True, stdout=subprocess.PIPE if capture else None)
        return result.stdout

    def configure(*legacy, rollback=False):
        """保持内部地址一致，回滚时切换到停机备份卷。"""
        services = {key: {"image": f"{REGISTRY}/webrtsp-{key}:1.0.0", "platform": "linux/amd64"} for key in legacy}
        if "cloud" in services:
            services["cloud"]["environment"] = {"AUTH_ENCRYPTION_KEY": "${LAB_CLOUD_KEY}"}
        if rollback:
            for key in legacy:
                services[key]["volumes"] = [f"{key}-backup:/data", f"{key}-db:/previous:ro"]
        override.write_text(json.dumps({"services": services, "volumes": {"cloud-backup": {}, "edge-backup": {}}}))

    def start(*legacy, rollback=False):
        """仅从本地启动所选版本并等待就绪。"""
        configure(*legacy, rollback=rollback)
        compose("up", "-d", "--pull", "never", "--wait", "--wait-timeout", "120")

    cloud_url = "http://127.0.0.1:18902"
    edge_url = "http://127.0.0.1:18901"
    password = secrets.token_urlsafe(24)
    try:
        start("cloud", "edge")
        cloud = Api(cloud_url).login(password)
        edge = Api(edge_url).login(password)
        node = cloud.call("push/nodes", "POST", {"name": "原节点"}, 201)
        app = cloud.call("integrations/apps", "POST", {"name": "原应用"}, 201)
        source = f"cascade:{node['node']['id']}:CAM001"
        edge.call("streams", "POST", {"token": "CAM001", "name": "入口", "rtspUrl": "rtsp://mediamtx:8554/CAM001"}, 201)
        edge.call("push/exports", "PUT", {"sources": ["CAM001"]})
        edge.call("push/config", "PUT", {"enabled": True, "url": "http://cloud:8080",
                  "nodeId": node["node"]["id"], "token": node["token"], "ignoreCertificateErrors": False})
        check_live(cloud_url, app, source)
        print("通过  1.0.0 Cloud 和 Edge 创建应用、节点、视频源并播放")

        compose("stop", "edge", "cloud")
        configure("cloud", "edge", rollback=True)
        for service in ("cloud", "edge"):
            compose("run", "--rm", "-T", "--no-deps", "--entrypoint", "node", service, "-e",
                    "require('node:fs').cpSync('/previous', '/data', {recursive:true})")
        start("edge")
        client = check_live(cloud_url, app, source)
        client.call("playback/sources", expected=403)
        admin = Api(cloud_url)
        admin.headers = {"Origin": cloud_url, "X-Requested-With": "changfeng"}
        code = compose("exec", "-T", "-w", "/opt/baidi/server", "cloud", "node", "-e",
                       "const secret = require('node:fs').readFileSync('/home/node/.config/totp/secret','utf8');"
                       "console.log(require('otplib').generateSync({secret}))", capture=True).strip()
        admin.call("auth/login", "POST", {"code": code})
        assert admin.call("push/nodes")["items"][0]["id"] == node["node"]["id"]
        original, = admin.call("integrations/apps")["items"]
        assert original["client_id"] == app["client_id"] and original["live"] and not original["playback"]
        admin.call("integrations/apps/" + app["client_id"], "PATCH", {"name": "升级后应用", "playback": True})
        print("通过  Server 自动迁移，旧 Edge 直播、原凭据和新版验证码登录有效")

        start()
        edge = Api(edge_url).login(password)
        check_live(cloud_url, app, source)
        target, = edge.call("push/targets")["items"]
        assert target["nodeId"] == node["node"]["id"] and target["hasToken"]
        grant, = edge.call("push/targets/" + target["id"] + "/exports")["items"]
        assert grant["token"] == "CAM001" and grant["exported"] and not grant["playback"]
        print("通过  Edge 自动迁移，保留旧连接和直播授权")

        compose("restart", "cloud")
        wait("Server 重启", lambda: admin.call("health")["status"] == "ok")
        saved, = admin.call("integrations/apps")["items"]
        assert saved["name"] == "升级后应用" and saved["playback"]
        assert check_live(cloud_url, app, source).call("playback/sources")["items"] == []
        logs = compose("logs", "--no-log-prefix", "cloud", capture=True)
        assert logs.count('"event":"database.migrated"') == 1 and '"version":"1.1.0"' in logs
        print("通过  重启只迁移一次，保留新版修改，回放仍需 Edge 单独授权")

        compose("stop", "edge", "cloud")
        start("cloud", "edge", rollback=True)
        restored = Api(cloud_url).login(password)
        assert restored.call("integrations/apps")["items"][0]["name"] == "原应用"
        assert Api(edge_url).login(password).call("streams/CAM001")["name"] == "入口"
        check_live(cloud_url, app, source)
        print("通过  恢复两端停机备份后，1.0.0 原账号、应用和直播可用")
    finally:
        # Compose 只回收当前清单引用的卷，中途失败时也要包含两套数据库。
        configure("cloud", "edge", rollback=True)
        compose("down", "-v")


if __name__ == "__main__":
    with TemporaryDirectory(prefix="baidi-upgrade-") as tmp:
        run(Path(tmp))
