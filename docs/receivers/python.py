"""Verify a Clawmark webhook in Python. Standard library only."""
import hashlib
import hmac
import time


def verify(secret: str, raw_body: bytes, header: str, tolerance_secs: int = 300) -> bool:
    """`raw_body` must be the exact bytes received, before any JSON parsing."""
    pairs = [p.split("=", 1) for p in header.split(",") if "=" in p]
    timestamps = [v for k, v in pairs if k == "t"]
    if not timestamps or not timestamps[0].isdigit():
        return False
    t = int(timestamps[0])
    if abs(time.time() - t) > tolerance_secs:
        return False
    expected = hmac.new(secret.encode(), f"{t}.".encode() + raw_body, hashlib.sha256).hexdigest()
    # During a secret rotation the header has two v1 values; accept either.
    return any(hmac.compare_digest(v, expected) for k, v in pairs if k == "v1")


if __name__ == "__main__":
    # A tiny receiver:  WEBHOOK_SECRET=whsec_... python3 python.py
    import json
    import os
    from http.server import BaseHTTPRequestHandler, HTTPServer

    SECRET = os.environ["WEBHOOK_SECRET"]

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("content-length", 0)))
            if not verify(SECRET, body, self.headers.get("clawmark-signature", "")):
                self.send_response(401)
                self.end_headers()
                return
            event = json.loads(body)
            print(event["type"], event["id"])
            self.send_response(200)
            self.end_headers()

    HTTPServer(("127.0.0.1", 4350), Handler).serve_forever()
