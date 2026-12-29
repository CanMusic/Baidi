#!/usr/bin/env python3
"""10 个真实 Edge、每节点 100 路登记、20 路上行、100 个独立 HLS 客户端。"""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import time

from api import wait
from lab import Lab
from verify import Player

CAMERAS = ("CAM001", "CAM002")
DURATION = 90


class Viewer:
    def __init__(self, api, source):
        self.player = Player(api, source)
        self.init = ""
        self.last = None
        self.received = 0
        self.segments = 0
        self.updated = 0
        self.renew_at = time.monotonic() + 30

    def fetch(self, start=False):
        if time.monotonic() >= self.renew_at:
            self.player.api.renew(self.player.session)
            self.renew_at += 30
        init, files = wait("首播", self.player.playlist, 60) if start else self.player.playlist()
        if start:
            self.init = init
            assert b"moov" in self.player.request(init)
        else:
            assert self.init == init and self.last in files, "任务被替换或错过播放窗口"
            files = files[files.index(self.last) + 1:]
        for file in files:
            media = self.player.request(file)
            assert b"moof" in media and b"mdat" in media
            self.received += len(media)
            self.segments += 1
            self.last = file
            self.updated = time.monotonic()
        assert time.monotonic() - self.updated < 10, "分片停止更新"


def measure(lab, cloud):
    sources = cloud.call("streams")["items"]
    counts = Counter(s["nodeId"] for s in sources if s["connected"])
    assert len(counts) == 10 and set(counts.values()) == {100}, counts
    selected = [s["id"] for s in sources if s["name"].endswith(CAMERAS)]
    assert len(set(selected)) == 20
    api = lab.backend()
    edges = [lab.edge(i) for i in range(10)]
    viewers = [Viewer(api, source) for source in selected for _ in range(5)]
    with ThreadPoolExecutor(max_workers=100) as pool:
        list(pool.map(Viewer.fetch, viewers, [True] * 100))
        assert len({v.init for v in viewers}) == 20, "100 个客户端应共享 20 路上行"
        started = checkpoint = time.monotonic()
        while time.monotonic() - started < DURATION:
            current = time.monotonic()
            list(pool.map(Viewer.fetch, viewers))
            if current >= checkpoint:
                for edge in edges:
                    assert sorted(edge.call("push/config")["active"]) == list(CAMERAS)
                assert all(lab.readers(camera) == 10 for camera in CAMERAS)
                memory = lab.compose("exec", "-T", "cloud", "cat", "/sys/fs/cgroup/memory.current",
                                     capture=True)
                print(f"{current-started:.1f} 秒，Cloud 容器占用 {int(memory)/2**20:.1f} MiB，"
                      f"每客户端最少收到 {min(v.segments for v in viewers)} 片", flush=True)
                checkpoint += 15
            time.sleep(max(0, 1 - (time.monotonic() - current)))
        elapsed = time.monotonic() - started
        list(pool.map(lambda viewer: viewer.player.close(), viewers))
    wait("全部上游回收", lambda: all(not lab.readers(cam) for cam in CAMERAS), timeout=20)
    assert all(not edge.call("push/config")["active"] for edge in edges)
    logs = lab.compose("logs", "--no-log-prefix", "cloud", capture=True).decode()
    # 事件标识保持稳定，中文日志描述可以独立调整。
    entries = (json.loads(line) for line in logs.splitlines() if line.startswith("{"))
    sizes = [entry["bytes"] for entry in entries if entry.get("event") == "push.cache.released"]
    assert len(sizes) == 20 and min(sizes) > 0, sizes
    counts = Counter(v.segments for v in viewers)
    print(f'客户端分片数分布 {dict(sorted(counts.items()))}', flush=True)
    assert min(counts) >= DURATION // 2 - 3, counts
    print(f"通过  100 客户端持续拉取 {elapsed:.1f} 秒，合计收到 {sum(v.received for v in viewers)/2**20:.1f} MiB")
    print(f"停止时缓存合计 {sum(sizes)/2**20:.1f} MiB，单路最大 {max(sizes)/2**20:.1f} MiB")


if __name__ == "__main__":
    stack = Lab(capacity=True)
    try:
        cloud = stack.up()
        measure(stack, cloud)
    finally:
        stack.down(reset=True)
