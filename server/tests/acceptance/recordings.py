"""Verify recordings through an isolated Compose stack and desktop browsers."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
from datetime import datetime, timedelta
from urllib.parse import urlencode
from uuid import uuid4
from zoneinfo import ZoneInfo

from fixture import Fixture
from playback import Api, DEFAULT_URL, FIXTURE_HOST, FIXTURE_RTSP_PORT, FIXTURE_API_PORT, ROOT, compose_command
from webdriver import browser_session, eventually


def check_browser(browser, api, token):
    api.sign_in_browser(browser)
    try:
        for mode in ('mse', 'rtc'):
            browser.navigate(api.playback(mode, token))
            eventually(mode + ' 实时播放出帧', lambda: browser.execute(
                'const v = document.querySelector("video"); return v?.videoWidth > 0 && v.currentTime > 0.3'))
        browser.navigate(api.base_url + '/recordings?tab=files&token=' + token)
        eventually('录像文件回放按钮', lambda: browser.execute(
            'const button = document.querySelector("button[aria-label=回放]"); if (!button) return false; button.click(); return true'))
        eventually('录像开始回放', lambda: browser.execute(
            'const v = document.querySelector("video"); if (!v) return false; v.muted = true; v.play().catch(() => {}); return v.videoWidth > 0 && v.currentTime > 0.3'))
        browser.execute('const v = document.querySelector("video"); v.pause(); v.currentTime = Math.min(2, v.duration / 2)')
        eventually('录像进度跳转', lambda: browser.execute(
            'const v = document.querySelector("video"); return !v.seeking && v.currentTime > 0.7 && v.readyState >= 2'))
        download = browser.execute('return document.querySelector("a[aria-label=下载]")?.href')
        assert download and download.endswith('?download=true'), download
    finally:
        browser.navigate('about:blank')


def check_file(api, file, token):
    endpoint = 'recordings/files/' + file['id'] + '/content'
    with api.open(endpoint, headers={'Range': 'bytes=8-23'}) as response:
        assert response.status == 206 and len(response.read()) == 16
    with api.open(endpoint + '?download=true') as response:
        assert response.headers['Content-Disposition'].startswith('attachment;')
        payload = response.read()
    assert len(payload) == file['sizeBytes'] and file['token'] == token
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory, 'recording.mp4')
        path.write_bytes(payload)
        info = json.loads(subprocess.check_output([
            'ffprobe', '-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'json', str(path),
        ]))
        assert [stream['codec_name'] for stream in info['streams']] == ['h264', 'aac'], info
        subprocess.run(['ffmpeg', '-v', 'error', '-xerror', '-i', str(path), '-f', 'null', '-'], check=True)
    return hashlib.sha256(payload).hexdigest()[:12]


def check_recordings(args, api, fixture):
    token = 'test-' + uuid4().hex[:8]
    api.call('streams', 'POST', {'token': token, 'name': '合成摄像头', 'rtspUrl': fixture.source('av')}, 201)
    records = 'recordings/'

    def sessions():
        return api.call(records + 'sessions?token=' + token)['items']

    def files():
        return api.call(records + 'files?token=' + token)['items']

    def session_pair():
        items = sessions()
        return len(items) == 2 and all(item['status'] == 'recording' for item in items)

    def complete_pair():
        items = files()
        return items if {item['kind'] for item in items} >= {'manual', 'scheduled'} else None

    try:
        zone = api.call(records + 'plans')['timeZone']
        now = datetime.now(ZoneInfo(zone))
        api.call(records + 'plans', 'POST', {
            'token': token, 'name': '验收计划', 'enabled': True, 'days': list(range(1, 8)),
            'startTime': (now - timedelta(minutes=1)).strftime('%H:%M'),
            'endTime': (now + timedelta(minutes=30)).strftime('%H:%M'),
        }, 201)
        eventually('计划录像出帧', lambda: any(item['kind'] == 'scheduled' and item['status'] == 'recording' for item in sessions()))
        manual = api.call(records + 'sessions', 'POST', {'token': token}, 201)
        conflict = api.call(records + 'sessions', 'POST', {'token': token}, 409)
        assert conflict['error']['code'] == 'MANUAL_RECORDING_EXISTS', conflict
        eventually('两路录像出帧', session_pair)
        fixture.check_readers('av', 1)
        status = api.call('system/status')
        assert status['clients'] == 0 and status['activeStreams'] == 1 and status['recordingCount'] == 2, status
        original_ids = {item['id'] for item in sessions()}
        complete = eventually('两路输出完整分段', complete_pair, timeout=45)
        file = complete[-1]
        digest = check_file(api, file, token)
        start = datetime.fromisoformat(file['createdAt'])
        params = urlencode({'token': token, 'kind': file['kind'], 'from': file['createdAt'],
                            'to': (start + timedelta(milliseconds=1)).isoformat(timespec='milliseconds')})
        matches = api.call(records + 'files?' + params)['items']
        assert any(item['id'] == file['id'] for item in matches), matches
        assert all(item['kind'] == file['kind'] and item['createdAt'] == file['createdAt'] for item in matches), matches
        print('两路录像共用一个上游，录像不计作观众，MP4 音视频可解码，Range 和下载通过', digest, flush=True)
        for name in args.browser:
            with browser_session(name, args.chrome_driver) as browser:
                check_browser(browser, api, token)
            fixture.check_readers('av', 1)
            print(name + ' 实时播放及录像回放与跳转通过', flush=True)
        subprocess.run([*compose_command(args.compose_project), 'restart', 'app'], check=True, cwd=ROOT)

        def recovered():
            return {item['id'] for item in sessions() if item['status'] == 'recording'} == original_ids
        eventually('容器重启后恢复两路相同会话', recovered, timeout=45)
        new_files = {item['id'] for item in files()}
        api.call(records + 'sessions/' + manual['id'] + '/stop', 'POST', expected=204)
        assert [item['kind'] for item in sessions()] == ['scheduled']
        assert {item['id'] for item in files()} - new_files
        fixture.check_readers('av', 1)
        print('容器重启后继续原会话并开新段，停止一路保存末段，另一路继续', flush=True)
    finally:
        api.call('streams/' + token, 'DELETE', expected=204)
        assert files(), '删除视频源后应保留历史录像'
        fixture.check_readers('av', 0)
        for file in files():
            api.call(records + 'files/' + file['id'], 'DELETE', expected=204)


def check_g711(api, fixture):
    token = 'test-' + uuid4().hex[:8]
    api.call('streams', 'POST', {'token': token, 'name': 'G.711 合成源', 'rtspUrl': fixture.source('g711')}, 201)
    sessions = 'recordings/sessions'
    files = 'recordings/files'
    try:
        session = api.call(sessions, 'POST', {'token': token}, 201)
        get_sessions = lambda: api.call(sessions + '?token=' + token)['items']
        eventually('G.711 录像出帧', lambda: any(item['status'] == 'recording' for item in get_sessions()))
        api.call(sessions + '/' + session['id'] + '/stop', 'POST', expected=204)
        file = eventually('G.711 录像末段', lambda: api.call(files + '?token=' + token)['items'])[0]
        check_file(api, file, token)
        print('G.711 音轨转为 AAC，录像可解码', flush=True)
    finally:
        api.call('streams/' + token, 'DELETE', expected=204)
        for file in api.call(files + '?token=' + token)['items']:
            api.call(files + '/' + file['id'], 'DELETE', expected=204)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', default=DEFAULT_URL)
    parser.add_argument('--fixture-rtsp-port', type=int, default=FIXTURE_RTSP_PORT)
    parser.add_argument('--fixture-api-port', type=int, default=FIXTURE_API_PORT)
    parser.add_argument('--browser', nargs='*', choices=['chrome', 'safari'], default=['chrome', 'safari'])
    parser.add_argument('--chrome-driver', default=os.getenv('CHROMEDRIVER', 'chromedriver'))
    parser.add_argument('--compose-project', default='webrtsp-recording-check')
    args = parser.parse_args()
    api = Api(args.url)
    api.configure_recordings()
    with Fixture(args.fixture_rtsp_port, args.fixture_api_port, FIXTURE_HOST) as fixture:
        fixture.start('av')
        check_recordings(args, api, fixture)
        fixture.start('g711')
        check_g711(api, fixture)


if __name__ == '__main__':
    main()
