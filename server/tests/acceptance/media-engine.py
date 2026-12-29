"""检查隔离 Edge 镜像中的 MP4 输入和只读 RTSP 分发。"""

import argparse
from pathlib import Path
import subprocess
import tempfile
from urllib.error import HTTPError
from urllib.parse import urlencode
from uuid import uuid4

from playback import Api
from webdriver import eventually


def fixture(path, codec, bframes=0):
    """生成短视频源，供循环和转码检查使用。"""
    subprocess.run([
        'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
        '-i', 'testsrc2=size=320x180:rate=15', '-t', '3', '-c:v', codec,
        '-pix_fmt', 'yuv420p', '-g', '15', '-bf', str(bframes), str(path),
    ], check=True)


def upload(api, token, data, replace=False, expected=201):
    """上传原始 MP4 字节并验证响应状态。"""
    route = 'streams/' + token + '/mp4' if replace else 'streams/mp4?' + urlencode({
        'token': token, 'name': '循环视频 ' + token, 'pullMode': 'on-demand',
    })
    try:
        with api.open(route, 'PUT' if replace else 'POST', data, {'Content-Type': 'video/mp4'}) as response:
            assert response.status == expected, response.read()
    except HTTPError as error:
        assert error.code == expected, (error.code, error.read())


def ffmpeg(url, seconds, *extra):
    """从对外 RTSP 入口解码视频帧。"""
    return ['ffmpeg', '-hide_banner', '-nostdin', '-loglevel', 'error', '-rtsp_transport', 'tcp',
            '-timeout', '4000000', '-i', url, '-t', str(seconds), '-an', *extra, '-f', 'null', '-']


def check(args):
    api = Api(args.edge)
    token = 'mp4-' + uuid4().hex[:8]
    route = 'streams/' + token
    address = 'rtsp://' + args.rtsp + '/' + token
    with tempfile.TemporaryDirectory() as directory:
        first, second = [Path(directory, filename) for filename in ('compatible.mp4', 'convert.mp4')]
        reordered = Path(directory, 'reordered.mp4')
        fixture(first, 'libx264')
        fixture(second, 'mpeg4')
        fixture(reordered, 'libx264', 2)
        upload(api, token, first.read_bytes())
        try:
            assert api.call(route)['sourceType'] == 'mp4'
            assert api.call('settings/rtsp')['authenticated'] is False
            info = api.call(route + '/distribution')
            assert info['url'].endswith(':8554/' + token)
            with subprocess.Popen(ffmpeg(address, 9), stdout=subprocess.PIPE, stderr=subprocess.PIPE) as video:
                client = eventually('RTSP 播放客户端登记', lambda: api.call(route + '/distribution')['clients'], timeout=12)[0]
                assert client['ip'] and client['startedAt']
                assert video.wait(timeout=18) == 0, video.stderr.read().decode()
            eventually('外部断开后释放按需源', lambda: api.call(route + '/status')['state'] == 'idle', timeout=12)
            print('兼容 MP4 循环跨过三次片长，RTSP 连接统计和按需释放通过', flush=True)

            upload(api, token, b'damaged mp4', replace=True, expected=422)
            subprocess.run(ffmpeg(address, 1), check=True, timeout=12)
            for video in [second, reordered]:
                upload(api, token, video.read_bytes(), replace=True, expected=200)
                result = subprocess.check_output(['ffprobe', '-v', 'error', '-rtsp_transport', 'tcp', '-timeout', '4000000',
                                                  '-show_entries', 'stream=codec_name,has_b_frames', '-of', 'csv=p=0', address], timeout=12)
                assert result.strip() == b'h264,0', result
            print('失败替换保留旧视频，转码替换保持 Token 并输出 H.264', flush=True)

            api.call('settings/rtsp', 'PUT', {'host': '', 'username': 'viewer', 'password': 'test-password'})
            assert 'test-password' not in str(api.call('settings/rtsp'))
            assert 'test-password' not in api.call(route + '/distribution')['url']
            assert 'viewer:test-password@' in api.call(route + '/distribution?credentials=true')['url']
            for url in [address, address.replace('rtsp://', 'rtsp://viewer:wrong@')]:
                assert subprocess.run(ffmpeg(url, 1), capture_output=True, timeout=12).returncode != 0
            authorized = address.replace('rtsp://', 'rtsp://viewer:test-password@')
            subprocess.run(ffmpeg(authorized, 1), check=True, timeout=12)
            assert subprocess.run(ffmpeg(authorized.rsplit('/', 1)[0] + '/unknown', 1), capture_output=True, timeout=12).returncode != 0
            print('匿名、错误凭据、有效凭据和不存在的 Token 处理通过', flush=True)

            api.call(route, 'PUT', {'enabled': False})
            assert subprocess.run(ffmpeg(authorized, 1), capture_output=True, timeout=12).returncode != 0
            api.call(route, 'PUT', {'enabled': True})
            subprocess.run(ffmpeg(authorized, 1), check=True, timeout=12)
        finally:
            api.call('settings/rtsp', 'PUT', {'host': '', 'username': '', 'password': ''})
            confirmation = api.call(route + '/deletion')['confirmation']
            api.call(route, 'DELETE', {'confirmation': confirmation}, 204)
        api.call(route, expected=404)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--edge', default='http://127.0.0.1:18881')
    parser.add_argument('--rtsp', default='127.0.0.1:18854')
    check(parser.parse_args())
