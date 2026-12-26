import asyncio
import base64
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

from starlette.requests import Request
from starlette.responses import Response

from llm_handler import LLMClient
from web import server


def make_request(
    client_host, scheme="https", authorization=None, method="GET", origin=None
):
    headers = []
    if authorization:
        headers.append((b"authorization", authorization.encode("ascii")))
    if origin:
        headers.append((b"origin", origin.encode("ascii")))
    return Request({
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": scheme,
        "path": "/",
        "raw_path": b"/",
        "query_string": b"",
        "headers": headers,
        "client": (client_host, 12345),
        "server": ("photomagic.test", 443),
    })


class TestRemoteAccessProtection(unittest.TestCase):
    def test_remote_requests_need_auth_and_https(self):
        async def next_handler(request):
            return Response("ok")

        token = "t" * 32
        with mock.patch.object(server, "_WEB_AUTH_TOKEN", token):
            missing = asyncio.run(server.security_headers(
                make_request("192.0.2.1"), next_handler
            ))
            self.assertEqual(missing.status_code, 401)
            self.assertEqual(
                missing.headers["www-authenticate"], 'Basic realm="PhotoMagic Web"'
            )

            credentials = base64.b64encode(f"photomagic:{token}".encode()).decode()
            insecure = asyncio.run(server.security_headers(
                make_request("192.0.2.1", "http", f"Basic {credentials}"),
                next_handler,
            ))
            self.assertEqual(insecure.status_code, 426)

            unicode_credentials = base64.b64encode(f"攻击者:{token}".encode()).decode()
            rejected = asyncio.run(server.security_headers(
                make_request("192.0.2.1", "https", f"Basic {unicode_credentials}"),
                next_handler,
            ))
            self.assertEqual(rejected.status_code, 401)

            authorized_request = make_request(
                "192.0.2.1", "https", f"Basic {credentials}"
            )
            accepted = asyncio.run(server.security_headers(
                authorized_request, next_handler
            ))
            self.assertEqual(accepted.status_code, 200)
            self.assertEqual(authorized_request.state.user_id, "remote")
            with mock.patch.object(server.db, "get_review_history", return_value=[]):
                asyncio.run(server.get_history(authorized_request, "spoofed-user"))
                server.db.get_review_history.assert_called_once_with("remote")

            cross_site = asyncio.run(server.security_headers(
                make_request(
                    "192.0.2.1", "https", f"Basic {credentials}",
                    method="POST", origin="https://attacker.example",
                ),
                next_handler,
            ))
            self.assertEqual(cross_site.status_code, 403)

    def test_remote_requests_fail_closed_without_a_strong_token(self):
        async def next_handler(request):
            return Response("ok")

        for token in ("", "short"):
            with self.subTest(token_length=len(token)), mock.patch.object(
                server, "_WEB_AUTH_TOKEN", token
            ):
                response = asyncio.run(server.security_headers(
                    make_request("192.0.2.1"), next_handler
                ))
                self.assertEqual(response.status_code, 503)


class TestPinnedLlmAddress(unittest.TestCase):
    def test_safe_url_returns_all_checked_public_ips(self):
        with mock.patch.object(
            server, "_resolve_ip_strings", return_value=["8.8.8.8", "1.1.1.1"]
        ):
            self.assertEqual(
                server.resolve_safe_api_url_ips("https://api.example"),
                ["8.8.8.8", "1.1.1.1"],
            )

        with mock.patch.object(
            server, "_resolve_ip_strings", return_value=["8.8.8.8", "127.0.0.1"]
        ):
            self.assertEqual(
                server.resolve_safe_api_url_ips("https://api.example"), []
            )

    def test_request_connects_to_pinned_ip_preserving_hostname(self):
        class Handler(BaseHTTPRequestHandler):
            seen_host = None

            def do_POST(self):
                self.server.seen_host = self.headers["Host"]
                self.rfile.read(int(self.headers["Content-Length"]))
                body = json.dumps({
                    "choices": [{"message": {"content": '{"ok": true}'}}]
                }).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, fmt, *args):
                pass

        httpd = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=httpd.serve_forever)
        thread.start()
        try:
            client = LLMClient(
                f"http://api.example:{httpd.server_port}",
                "test-key",
                "test-model",
                allow_redirects=False,
                pinned_ips=["127.0.0.1"],
            )
            self.assertEqual(client._post_and_extract([], 32, None), {"ok": True})
            self.assertEqual(
                httpd.seen_host, f"api.example:{httpd.server_port}"
            )
        finally:
            httpd.shutdown()
            thread.join()
            httpd.server_close()


if __name__ == "__main__":
    unittest.main()
