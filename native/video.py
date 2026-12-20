"""One request per Chromium native messaging port. stdout is binary IPC only."""
import base64
import http.client
import ipaddress
import json
import re
import socket
import struct
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urljoin, urlsplit

LIMIT = 128 * 1024**2
CHUNK = 384 * 1024


class VideoError(Exception):
    pass


def send(**msg):
    data = json.dumps(msg).encode()
    sys.stdout.buffer.write(struct.pack("<I", len(data)) + data)
    sys.stdout.buffer.flush()


def source(url):
    u = urlsplit(url)
    if (u.scheme not in ("http", "https") or not u.hostname or u.username is not None
            or u.port not in (None, 443 if u.scheme == "https" else 80)):
        raise VideoError("url")
    host = u.hostname
    if host in ("youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com",
                "youtu.be", "www.youtube-nocookie.com"):
        parts = u.path.strip("/").split("/")
        if host == "youtu.be":
            vid = parts[0]
        elif parts == ["watch"]:
            vid = parse_qs(u.query).get("v", [""])[0]
        else:
            vid = parts[1] if len(parts) == 2 and parts[0] in ("shorts", "embed", "live") else ""
        if not re.fullmatch(r"[a-zA-Z0-9_-]{11}", vid):
            raise VideoError("url")
        return vid
    return None


def youtube(vid, path):
    args = [sys.executable, "-I", "-m", "yt_dlp", "--ignore-config", "--no-playlist",
            "--js-runtimes", "node", "--no-progress", "--no-cache-dir",
            "--max-filesize", str(LIMIT), "--match-filter", "!is_live",
            "-f", "bv[height<=720][vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4][height<=720]",
            "--merge-output-format", "mp4", "-o", str(path),
            "https://www.youtube.com/watch?v=" + vid]
    with subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as proc:
        try:
            for _ in range(600):
                try:
                    code = proc.wait(timeout=0.5)
                    break
                except subprocess.TimeoutExpired:
                    if sum(p.stat().st_size for p in path.parent.glob("*") if p.is_file()) > LIMIT * 2:
                        raise VideoError("size")
            else:
                raise VideoError("youtube")
        finally:
            if proc.poll() is None:
                proc.kill()
    if code or not path.exists():
        raise VideoError("youtube")


def direct(url, path):
    for _ in range(6):
        source(url)
        u = urlsplit(url)
        cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
        conn = cls(u.hostname, timeout=25)
        # Pin the validated address, keeping the original hostname for TLS and Host.
        addresses = socket.getaddrinfo(u.hostname, conn.port, type=socket.SOCK_STREAM)
        ips = [ipaddress.ip_address(a[4][0]) for a in addresses]
        if not ips or any(not ip.is_global or ip.is_multicast for ip in ips):
            raise VideoError("url")
        ip = next((i for i in ips if i.version == 4), ips[0])
        conn._create_connection = lambda addr, *args: socket.create_connection((str(ip), addr[1]), *args)
        try:
            conn.request("GET", (u.path or "/") + ("?" + u.query if u.query else ""))
            res = conn.getresponse()
            if res.status in (301, 302, 303, 307, 308) and res.getheader("Location"):
                url = urljoin(url, res.getheader("Location"))
                continue
            if res.status != 200:
                raise VideoError("mp4")
            if int(res.getheader("Content-Length", "0")) > LIMIT:
                raise VideoError("size")
            with path.open("wb") as out:
                while data := res.read(CHUNK):
                    if not out.tell() and data[4:8] != b"ftyp":
                        raise VideoError("mp4")
                    if out.tell() + len(data) > LIMIT:
                        raise VideoError("size")
                    out.write(data)
            return
        finally:
            conn.close()
    raise VideoError("url")


def main():
    stream = sys.stdin.buffer
    length, = struct.unpack("<I", stream.read(4))
    if length > 16384:
        raise VideoError("url")
    url = json.loads(stream.read(length))["url"].strip()
    vid = source(url)
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "video.mp4"
        if vid:
            youtube(vid, path)
        else:
            direct(url, path)
        size = path.stat().st_size
        if size > LIMIT:
            raise VideoError("size")
        if not size:
            raise VideoError("mp4")
        with path.open("rb") as f:
            while data := f.read(CHUNK):
                send(chunk=base64.b64encode(data).decode())
    send(done=True, name=(vid or "video") + ".mp4")


if __name__ == "__main__":
    try:
        main()
    except VideoError as exc:
        send(error=str(exc))
    except ValueError:
        send(error="url")
    except Exception:
        send(error="mp4")
