#!/usr/bin/env python3
"""验证首播、共享、HLS 授权和最后一位观众离场。"""

from http.client import HTTPConnection
import json
import re
import secrets
import time
from urllib.parse import urlsplit

from api import wait
from lab import Lab

ORIGIN = "http://localhost:19000"


class Player:
    def __init__(self, api, source_id):
        self.session = api.session(source_id)
        self.api = api
        assert self.session["hlsUrl"].startswith(api.url + "/api/live/hls/")
        base = urlsplit(self.session["hlsUrl"])
        self.path = base.path.removesuffix("index.m3u8")
        self.http = HTTPConnection(base.hostname, base.port, timeout=12)
        self.headers = {"Authorization": "Bearer " + self.session["playbackToken"],
                        "X-Player-Id": secrets.token_urlsafe(32)}

    def request(self, file="index.m3u8", headers=None, expected=200, method="GET"):
        fields = self.headers if headers is None else headers
        self.http.request(method, self.path + file, headers={"Origin": ORIGIN, **fields})
        response = self.http.getresponse()
        content = response.read()
        if expected == 200 and response.status == 503:
            raise RuntimeError(f"推流未就绪 {content[:200]!r}")
        assert response.status == expected, (file, expected, response.status)
        assert response.getheader("Access-Control-Allow-Origin") in ("*", ORIGIN)
        if method == "OPTIONS":
            allowed = response.getheader("Access-Control-Allow-Headers", "").lower()
            assert "authorization" in allowed and "x-player-id" in allowed
        return content

    def playlist(self):
        manifest = self.request().decode()
        assert manifest.startswith("#EXTM3U")
        init = re.search(r'^#EXT-X-MAP:URI="([^"]+)"', manifest, re.M)
        files = [line for line in manifest.splitlines() if line and not line.startswith("#")]
        assert init and 1 <= len(files) <= 6 and all(file.endswith(".m4s") for file in files)
        return init[1], files

    def close(self):
        self.http.close()
        self.api.end(self.session)


def decode(lab, media, resolution):
    report = lab.compose("exec", "-T", "edge", "ffprobe", "-v", "error", "-count_frames",
                         "-show_entries", "stream=codec_name,width,height,nb_read_frames,r_frame_rate",
                         "-of", "json", "pipe:0", data=media, capture=True)
    tracks = {s["codec_name"]: s for s in json.loads(report)["streams"]}
    assert set(tracks) == {"h264", "aac"}, tracks
    video = tracks["h264"]
    assert (video["width"], video["height"]) == resolution and video["r_frame_rate"] == "25/1", tracks
    assert all(int(s["nb_read_frames"]) > 0 for s in tracks.values()), tracks


def verify(lab, api, edge, cam, source_id, resolution, audio):
    original = lab.media("paths/get/" + cam)
    assert original["tracks"] == ["H264", audio] and not original["readers"], original["tracks"]
    first = Player(api, source_id)
    second = Player(api, source_id)
    try:
        first.request(headers={"Access-Control-Request-Method": "GET",
                               "Access-Control-Request-Headers": "authorization,x-player-id"},
                      expected=204, method="OPTIONS")
        first.request(headers={}, expected=403)
        time.sleep(1)
        assert not edge.call("push/config")["active"] and not lab.readers(cam)
        init, files = wait("第一次授权请求启动推流", first.playlist)
        for file in ["index.m3u8", init, *files]:
            first.request(file, {**first.headers, "X-Player-Id": secrets.token_urlsafe(32)}, 403)
            first.request(file, {"X-Player-Id": first.headers["X-Player-Id"]}, 403)
        media = first.request(init) + b"".join(first.request(file) for file in files)
        decode(lab, media, resolution)
        other_init, other_files = second.playlist()
        assert other_init == init and second.request(other_files[-1])
        assert edge.call("push/config")["active"] == [cam] and lab.readers(cam) == 1
        api.renew(second.session)
        api.end(first.session)
        first.request(expected=403)
        first.http.close()
        first = None

        def advanced():
            current, segments = second.playlist()
            assert current == init
            return segments[-1] != other_files[-1] and second.request(segments[-1])

        wait("首位观众退出后继续播放", advanced, timeout=15)
        assert edge.call("push/config")["active"] == [cam] and lab.readers(cam) == 1
    finally:
        second.close()
        if first:
            first.close()
    wait("末位观众退出后停止推流", lambda: not edge.call("push/config")["active"], timeout=5)
    wait("释放 RTSP 上游", lambda: not lab.readers(cam), timeout=20)
    print(f"通过  {cam} {resolution[1]}p H.264/AAC 解码、跨域授权、拒绝接管、共享上行和回收", flush=True)


if __name__ == "__main__":
    stack = Lab()
    client = stack.backend()
    admin = stack.edge()
    sources = {item["name"]: item["id"] for item in client.call("live/sources")["items"]}
    verify(stack, client, admin, "CAM001", sources["CAM001"], (1280, 720), "MPEG-4 Audio")
    verify(stack, client, admin, "CAM002", sources["CAM002"], (1920, 1080), "G711")
