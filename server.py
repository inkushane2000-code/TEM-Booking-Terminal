"""Static file server for the booking site.

Replaces `python -m http.server`, which has a tiny connection queue (5) and sends no
caching or compression headers. During the Friday 12 PM rush every request went to
this one process. This version:
  * accepts a large burst of connections at once,
  * compresses text files (HTML, CSS, JS) once and keeps them in memory,
  * sends Cache-Control so the CDN in front (Cloudflare on Render) and browsers can
    keep files instead of asking again.
"""
import gzip, mimetypes, os, sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.abspath(sys.argv[2] if len(sys.argv) > 2 else os.path.dirname(__file__))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("PORT", "10000"))
TEXT = (".html", ".css", ".js", ".json", ".svg", ".txt")
_gz = {}  # path -> (mtime, bytes)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, *a):  # quiet: avoids slow console writes under load
        pass

    def _cache_header(self):
        path = self.path.split("?", 1)[0]
        if path in ("/", "/index.html") or path.endswith(".html"):
            return "public, max-age=60, must-revalidate"
        if "v=" in self.path and path.endswith((".css", ".js")):
            return "public, max-age=31536000, immutable"  # versioned: ?v= changes on every edit
        if path.startswith("/assets/"):
            return "public, max-age=86400"
        return "public, max-age=300"

    def end_headers(self):
        if not any(h.lower().startswith(b"cache-control") for h in getattr(self, "_headers_buffer", [])):
            self.send_header("Cache-Control", self._cache_header())
        super().end_headers()

    def do_GET(self):
        path = self.translate_path(self.path)
        if os.path.isdir(path):
            path = os.path.join(path, "index.html")
        ext = os.path.splitext(path)[1].lower()
        if ext in TEXT and "gzip" in self.headers.get("Accept-Encoding", "") and os.path.isfile(path):
            mtime = os.path.getmtime(path)
            hit = _gz.get(path)
            if not hit or hit[0] != mtime:
                with open(path, "rb") as f:
                    hit = (mtime, gzip.compress(f.read(), 6))
                _gz[path] = hit
            body = hit[1]
            self.send_response(200)
            self.send_header("Content-Type", (mimetypes.guess_type(path)[0] or "text/plain") + "; charset=utf-8")
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        return super().do_GET()


class Server(ThreadingHTTPServer):
    request_queue_size = 1024  # default is 5: bursts of visitors were being dropped
    daemon_threads = True


if __name__ == "__main__":
    Server(("0.0.0.0", PORT), Handler).serve_forever()
