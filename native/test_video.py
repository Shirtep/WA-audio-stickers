import unittest
from pathlib import Path
from unittest.mock import patch

from video import VideoError, direct, source


class Links(unittest.TestCase):
    def test_video_only(self):
        for url in [
            "https://youtu.be/jNQXAC9IVRw?t=8",
            "https://www.youtube.com/watch?list=abc&v=jNQXAC9IVRw",
            "https://youtube.com/shorts/jNQXAC9IVRw",
            "https://m.youtube.com/watch?v=jNQXAC9IVRw",
        ]:
            self.assertEqual(source(url), "jNQXAC9IVRw")

    def test_signed_mp4(self):
        self.assertIsNone(source("https://example.org/a.mp4?token=abc"))

    def test_invalid(self):
        for url in ["file:///tmp/x", "https://youtube.com/watch?v=bad",
                    "https://user@host/x", "https://example.org:8080/x"]:
            with self.assertRaises(VideoError):
                source(url)

    def test_private_redirect(self):
        with patch("video.socket.getaddrinfo", side_effect=[
            [(None, None, None, None, ("8.8.8.8", 443))],
            [(None, None, None, None, ("127.0.0.1", 443))],
        ]), patch("video.http.client.HTTPSConnection") as conn:
            response = conn.return_value.getresponse.return_value
            response.status = 302
            response.getheader.return_value = "https://localhost/video.mp4"
            with self.assertRaises(VideoError):
                direct("https://example.org/video.mp4", Path("unused"))
            self.assertEqual(conn.return_value.request.call_count, 1)


if __name__ == "__main__":
    unittest.main()
