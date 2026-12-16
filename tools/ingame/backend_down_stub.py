#!/usr/bin/env python3
"""A Worker that refuses everything, so the client's behaviour with a dead backend can be watched.

Every request gets 500 with the same body Cloudflare puts in front of a Worker that throws, and every request is
logged with a timestamp and its path so the gaps between attempts show whether the client backs off or hammers.
The client is pointed here with VELO_SERVER_URL (the launcher) and -Dvelo.serverUrl (the game).
"""
import http.server
import sys
import time

LOG = sys.argv[2] if len(sys.argv) > 2 else "/tmp/backend-down-requests.log"


class Refuse(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _refuse(self):
        with open(LOG, "a", encoding="utf-8") as f:
            f.write("%.3f %s %s\n" % (time.time(), self.command, self.path.split("?")[0]))
        body = b"error code: 1101"
        self.send_response(500)
        self.send_header("content-type", "text/plain")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = _refuse
    do_POST = _refuse
    do_PUT = _refuse
    do_DELETE = _refuse
    do_HEAD = _refuse

    def log_message(self, *_args):
        pass


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8788
    open(LOG, "w", encoding="utf-8").close()
    http.server.ThreadingHTTPServer(("127.0.0.1", port), Refuse).serve_forever()
