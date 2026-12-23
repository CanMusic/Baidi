"""Local FFmpeg publishers are started and stopped by the acceptance checks."""

from pathlib import Path
import subprocess
import tempfile

from webdriver import eventually, http_json

TRACKS = {"av": "aac", "g711": "pcm_mulaw"}
READ_AUTH = "fixture:fixture-password"


class Fixture:
    def __init__(self, rtsp_port, api_port, source_host):
        self.push_base = f"rtsp://127.0.0.1:{rtsp_port}"
        self.api_base = f"http://127.0.0.1:{api_port}"
        self.source_host = source_host
        self.publishers = {}
        self.tmp = tempfile.TemporaryDirectory(prefix="webrtsp-rtsp-")

    def __enter__(self):
        return self

    def __exit__(self, *args):
        for path in list(self.publishers):
            self.stop(path)
        self.tmp.cleanup()

    def source(self, path):
        return f"rtsp://{READ_AUTH}@{self.source_host}/{path}"

    def inspect(self, resource):
        status, result = http_json(f"{self.api_base}/v3/{resource}")
        if status != 200:
            raise RuntimeError(f"MediaMTX {resource}: {status}")
        return result

    def start(self, path):
        codec = TRACKS[path]
        g711 = ["-ar", "8000", "-ac", "1"] if codec == "pcm_mulaw" else ["-ar", "48000"]
        log = Path(self.tmp.name, f"{path}.log")
        with log.open("w") as output:
            publisher = subprocess.Popen(
                [
                    "ffmpeg", "-nostdin", "-loglevel", "error",
                    "-re", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=15",
                    "-re", "-f", "lavfi", "-i", "sine=frequency=700",
                    "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
                    "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-g", "15",
                    "-c:a", codec, *g711,
                    "-rtsp_transport", "tcp", "-f", "rtsp", f"{self.push_base}/{path}",
                ],
                stdout=output, stderr=subprocess.STDOUT,
            )
        self.publishers[path] = publisher

        def ready():
            if publisher.poll() is not None:
                raise RuntimeError(log.read_text().strip())
            stream = self.inspect(f"paths/get/{path}")
            return stream if stream["ready"] else None

        return eventually(f"合成源 {path} 上线", ready, timeout=15)

    def stop(self, path):
        publisher = self.publishers.pop(path)
        if publisher.poll() is None:
            publisher.terminate()
            try:
                publisher.wait(timeout=4)
            except subprocess.TimeoutExpired:
                publisher.kill()
                publisher.wait(timeout=4)

    def readers(self, path):
        sessions = self.inspect("rtspsessions/list")["items"]
        return [session for session in sessions if session["state"] == "read" and session["path"] == path]

    def check_readers(self, path, count):
        def correct_readers():
            observed = self.readers(path)
            if len(observed) != count:
                raise RuntimeError(f"{path} 实际 RTSP 会话数 {len(observed)}")
            return {"count": count, "readers": observed}

        return eventually(f"{path} 上游会话应为 {count}", correct_readers)["readers"]
