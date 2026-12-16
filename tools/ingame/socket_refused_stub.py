#!/usr/bin/env python3
"""A Worker that answers HTTP normally but refuses every WebSocket upgrade.

This is the case that can spend a whole day's request budget in normal play: the backend is healthy, the client gets a
session and polls, but the socket never opens, so the client used to sit at the 8 s / 20 s pace all day. Every request
is logged with a timestamp, its path, whether it was an upgrade, and a caller tag taken from the User-Agent, so the
launcher's retries and the game client's can be told apart.
"""
import http.server
import json
import sys
import time

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8788
LOG = sys.argv[2] if len(sys.argv) > 2 else "/tmp/socket-refused-requests.log"

NOW = lambda: int(time.time() * 1000)


class Refuse(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _caller(self):
        ua = (self.headers.get("user-agent") or "").lower()
        if "velo" in ua or "java" in ua:
            return "game" if "java" in ua else "launcher"
        return "other"

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _handle(self):
        path = self.path.split("?")[0]
        upgrade = 1 if (self.headers.get("upgrade") or "").lower() == "websocket" else 0
        with open(LOG, "a", encoding="utf-8") as f:
            f.write("%.3f %s %s upgrade=%d caller=%s\n" % (time.time(), self.command, path, upgrade, self._caller()))
        if upgrade:
            # the whole point: the socket never opens
            self.send_response(400)
            self.send_header("content-length", "0")
            self.end_headers()
            return
        length = int(self.headers.get("content-length") or 0)
        if length:
            try:
                self.rfile.read(length)
            except Exception:
                pass
        if path == "/v1/session/offline-claim":
            return self._json({
                "sessionToken": "stub-token",
                "heartbeatIntervalSeconds": 300,
                "sessionTtlSeconds": 3600,
                "realtime": True,
                "staffRoute": False,
            })
        if path == "/v1/session/heartbeat":
            return self._json({"ok": True, "heartbeatIntervalSeconds": 300, "realtime": True})
        if path == "/v1/online":
            return self._json({"users": [], "version": 1, "serverTimeMillis": NOW()})
        if path.startswith("/v1/notes"):
            return self._json({"notes": []})
        if path == "/v1/social/poll":
            return self._json({"seq": 1, "events": [], "pollAfterMs": 30000})
        if path == "/v1/social/state":
            return self._json({"me": {"uuid": "00000000000000000000000000000001", "username": "IngameA"},
                               "friends": [], "incoming": [], "outgoing": []})
        if path == "/v1/party/state":
            return self._json({"party": None, "invites": []})
        if path == "/v1/store/wallet":
            return self._json({"coins": 0, "owned": []})
        if path == "/v1/cosmetics/catalog":
            return self._json({"items": []})
        if path == "/v1/news":
            return self._json({"posts": []})
        if path == "/v1/update-policy":
            return self._json({"minimum": None, "message": None, "engine": "java"})
        if path == "/v1/plus/status":
            return self._json({"plus": False})
        if path.startswith("/v1/assets/file/"):
            return self._json({"error": "not found"}, 404)
        return self._json({})

    do_GET = _handle
    do_POST = _handle
    do_PUT = _handle
    do_DELETE = _handle
    do_HEAD = _handle

    def log_message(self, *_args):
        pass


if __name__ == "__main__":
    open(LOG, "w", encoding="utf-8").close()
    http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Refuse).serve_forever()
