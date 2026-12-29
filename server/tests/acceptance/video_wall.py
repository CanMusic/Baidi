"""验证视频墙按窗口重连、同源复用及离开页面时释放拉流。"""

import time

from webdriver import eventually


def check_wall(browser, api, fixture, tcp, udp, outage):
    browser.navigate(api.base_url + "/video-wall")

    def add(token, count):
        name = api.call("streams/" + token)["name"]
        eventually("双击视频源", lambda: browser.execute("""
            const source = Array.from(document.querySelectorAll('aside button[draggable]'))
                .find(button => button.textContent.trim() === arguments[0])
            if (!source) return false
            source.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
            return true
        """, name))
        eventually("视频墙增加窗口", lambda: browser.execute("return document.querySelectorAll('video').length") == count)

    def playing(index):
        return browser.execute("""
            const video = document.querySelectorAll('video')[arguments[0]]
            if (!video || video.paused || !video.videoWidth) return 0
            return video.currentTime
        """, index)

    add(tcp, 1)
    add(udp, 2)
    add(tcp, 3)
    eventually("三个窗口均使用 MSE 出帧", lambda: all(playing(i) > .5 for i in range(3)), timeout=35)
    fixture.check_readers("av", 1)
    fixture.check_readers("g711", 1)
    initial = playing(1)
    started = time.monotonic()
    fixture.stop("av")
    try:
        eventually("两个同源窗口提示离线", lambda: browser.execute("""
            return Array.from(document.querySelectorAll('[aria-label^="Window "] [role=status]'))
                .filter(label => label.textContent.includes('Offline')).length === 2
        """), timeout=60)
        offline = time.monotonic() - started
        time.sleep(max(0, outage - offline))
        assert playing(1) > initial + 1, "其他源未持续播放"
        assert len(fixture.check_readers("g711", 1)) == 1
    finally:
        fixture.start("av")
    restored = time.monotonic()
    eventually("两个窗口恢复原协议", lambda: playing(0) > .5 and playing(2) > .5, timeout=120)
    fixture.check_readers("av", 1)
    elapsed = time.monotonic() - restored
    assert elapsed <= 120 and offline <= 60
    browser.navigate("about:blank")
    fixture.check_readers("av", 0)
    fixture.check_readers("g711", 0)
    print(f"通过  视频墙同源双窗口 {offline:.1f} 秒提示离线，恢复后 {elapsed:.1f} 秒续播，其他源保持连接", flush=True)
