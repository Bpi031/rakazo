"""Exercise guarded deadlines over real local sockets with no provider or credentials."""
from contextlib import contextmanager, suppress
import os
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.client import HTTPException, HTTPSConnection, IncompleteRead, LineTooLong
from unittest.mock import patch
from urllib.error import HTTPError
from urllib import request as urlrequest
from urllib.request import ProxyHandler, Request, build_opener


RUNTIME = Path(__file__).resolve().parents[1] / "scripts/deployment/azure/runtime"
sys.path.insert(0, str(RUNTIME))
try:
    from gateway.upstream import DeadlineExpired, Limits, PeerClosed, open_guarded, open_legacy, wait_queue
    from gateway import upstream as transport
finally:
    sys.path.pop(0)


HEADER = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"


class GuardedTransportTests(unittest.TestCase):
    @contextmanager
    def upstream(self, respond):
        client, server = socket.socketpair()
        client.settimeout(2)
        server.settimeout(2)
        opened, received, errors = [], [], []
        stopped = threading.Event()

        def serve():
            try:
                raw = b""
                while b"\r\n\r\n{}" not in raw:
                    part = server.recv(4096)
                    if not part: return
                    raw += part
                received.append(raw)
                respond(server)
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as exc:
                errors.append(exc)
            finally:
                stopped.set()
                server.close()

        worker = threading.Thread(target=serve, daemon=True)
        worker.start()

        def dial(host, port, watch):
            opened.append((host, port))
            if watch is not None:
                watch.attach(client)
            return client

        try: yield dial, opened, received, stopped
        finally:
            client.close()
            worker.join(timeout=3)
            self.assertFalse(worker.is_alive(), "fixture upstream did not terminate")
            self.assertFalse(errors, errors)

    def open(self, dial, *, limits=None, total=1.5, peer=None, dispatch=lambda: None):
        request = Request("https://fixture.invalid/v1/responses", data=b"{}", method="POST")
        return open_guarded(request, absolute=time.monotonic() + total, limits=limits or Limits(.5, .5, .5, .5),
                            peer=peer, on_dispatch=dispatch, dial=dial)

    @contextmanager
    def legacy(self, dial, *, total=1.5, peer=None):
        request = Request("https://fixture.invalid/v1/responses", data=b"{}", method="POST")
        with patch.object(HTTPSConnection, "connect", lambda conn: setattr(conn, "sock", dial(conn.host, conn.port, None))), \
                open_legacy(request, absolute=time.monotonic() + total, timeout=2, peer=peer,
                            opener_factory=lambda *handlers: build_opener(ProxyHandler({}), *handlers)) as reply:
            yield reply

    def test_legacy_absolute_deadline_interrupts_trickling_headers(self):
        def respond(server):
            server.sendall(b"HTTP/1.1 200 OK\r\nX-Fixture: ")
            while True:
                server.sendall(b"a")
                time.sleep(.02)

        with self.upstream(respond) as (dial, opened, received, stopped):
            with self.assertRaises(DeadlineExpired) as expired, self.legacy(dial, total=.2):
                self.fail("the upstream never finished sending headers")
            self.assertEqual(expired.exception.stage, "upstream_total")
            self.assertTrue(stopped.wait(.5))
            self.assertEqual((len(opened), len(received)), (1, 1))

    def test_legacy_error_envelope_and_retry_after_survive_without_a_redirect(self):
        body = b'{"error":{"type":"rate_limit_error"}}'
        for status in (302, 429):
            def respond(server):
                server.sendall(f"HTTP/1.1 {status} Fixture\r\nContent-Length: {len(body)}\r\n"
                               "Location: https://other.invalid/\r\nRetry-After: 4\r\n"
                               "Connection: close\r\n\r\n".encode() + body)

            with self.subTest(status=status), self.upstream(respond) as (dial, opened, received, _):
                with self.assertRaises(HTTPError) as rejected, self.legacy(dial):
                    self.fail("HTTP error is not a successful reply")
                with rejected.exception as error:
                    self.assertEqual((error.code, error.headers["Retry-After"]), (status, "4"))
                    self.assertEqual(error.read(), body if status == 429 else b"")
                self.assertEqual(opened, [("fixture.invalid", 443)])
                self.assertEqual(len(received), 1)

    def test_chunked_eof_needs_a_complete_trailer_section(self):
        frame = b"event: response.completed\ndata: {}\n\n"
        head = (b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                b"Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
        chunk = f"{len(frame):x}\r\n".encode() + frame + b"\r\n"
        line = b"X-Fixture: seen\r\n"
        cases = ((b"0\r\n\r\n", None), (b"0\r\n" + line * 100 + b"\r\n", None),
                 (b"0\r\n", IncompleteRead), (b"0\r\n" + line, IncompleteRead),
                 (b"0\r\n\r", IncompleteRead), (b"0\r\n" + line * 101 + b"\r\n", HTTPException),
                 (b"0\r\nX-Fixture: " + b"x" * 65536 + b"\r\n\r\n", LineTooLong))
        for open_reply in (self.open, self.legacy):
            for suffix, failure in cases:
                with self.subTest(transport=open_reply.__name__, suffix=suffix[:20], size=len(suffix)), \
                        self.upstream(lambda server: server.sendall(head + chunk + suffix)) as (dial, opened, received, _):
                    with open_reply(dial) as reply:
                        self.assertEqual(reply.read1(1024), frame)
                        if failure:
                            with self.assertRaises(failure):
                                reply.read1(1024)
                        else:
                            self.assertEqual(reply.read1(1024), b"")
                    self.assertEqual((len(opened), len(received)), (1, 1))

    def test_first_event_deadline_interrupts_read_even_after_headers_and_comments(self):
        def respond(server):
            server.sendall(HEADER + b": heartbeat\n\n")
            self.assertEqual(server.recv(1), b"")

        with self.upstream(respond) as (dial, opened, received, stopped):
            with self.assertRaises(DeadlineExpired) as expired, self.open(dial, limits=Limits(.5, .15, .5, .5)) as reply:
                self.assertEqual(reply.read1(1024), b": heartbeat\n\n")
                reply.read1(1024)
            self.assertEqual(expired.exception.stage, "first_event")
            self.assertTrue(stopped.wait(.5))
            self.assertEqual(len(opened), 1)
            self.assertEqual(len(received), 1)

    def test_idle_and_terminal_drain_use_distinct_deadlines(self):
        def respond(server):
            server.sendall(HEADER + b"fixture-event")
            self.assertEqual(server.recv(1), b"")

        for terminal, stage, limits in ((False, "stream_idle", Limits(.5, .5, .15, .5)),
                                        (True, "terminal_drain", Limits(.5, .5, .5, .15))):
            with self.subTest(stage=stage), self.upstream(respond) as (dial, _, _, stopped):
                with self.assertRaises(DeadlineExpired) as expired, self.open(dial, limits=limits) as reply:
                    self.assertEqual(reply.read1(1024), b"fixture-event")
                    reply.progress(terminal=terminal)
                    reply.progress(terminal=False)
                    reply.read1(1024)
                self.assertEqual(expired.exception.stage, stage)
                self.assertTrue(stopped.wait(.5))

    def test_progress_never_renews_absolute_deadline(self):
        def respond(server):
            server.sendall(HEADER)
            while True:
                server.sendall(b"event\n")
                time.sleep(.025)

        with self.upstream(respond) as (dial, opened, _, stopped):
            with self.assertRaises(DeadlineExpired) as expired, self.open(dial, total=.3) as reply:
                while reply.read1(1024): reply.progress(terminal=False)
            self.assertEqual(expired.exception.stage, "upstream_total")
            self.assertTrue(stopped.wait(.5))
            self.assertEqual(len(opened), 1)

    def test_peer_disconnect_interrupts_a_stalled_upstream(self):
        def respond(server):
            server.sendall(HEADER)
            self.assertEqual(server.recv(1), b"")

        peer, downstream = socket.socketpair()
        with peer, downstream, self.upstream(respond) as (dial, opened, _, stopped):
            with self.assertRaises(PeerClosed), self.open(dial, peer=peer) as reply:
                downstream.close()
                reply.read1(1024)
            self.assertTrue(stopped.wait(.5))
            self.assertEqual(len(opened), 1)
            with self.assertRaises(PeerClosed): wait_queue(1, peer)

    def test_connect_deadline_and_peer_close_do_not_dispatch(self):
        dispatches = []
        def dial(_host, _port, watch):
            while True: time.sleep(min(.05, watch.check()))

        with self.assertRaises(DeadlineExpired) as expired, \
                self.open(dial, limits=Limits(.1, .5, .5, .5), dispatch=lambda: dispatches.append(1)):
            self.fail("connected fixture should not reach this point")
        self.assertEqual(expired.exception.stage, "upstream_connect")
        self.assertEqual(dispatches, [])
        peer, downstream = socket.socketpair()
        with peer, downstream:
            downstream.close()
            with self.assertRaises(PeerClosed), self.open(dial, peer=peer, dispatch=lambda: dispatches.append(1)):
                self.fail("a closed downstream must not reach upstream")
        self.assertEqual(dispatches, [])

    def test_redirect_is_returned_once_without_following_location(self):
        def respond(server):
            server.sendall(b"HTTP/1.1 302 Found\r\nLocation: https://other.invalid/\r\nContent-Length: 0\r\n\r\n")

        with self.upstream(respond) as (dial, opened, received, _):
            with self.assertRaises(HTTPError) as rejected, self.open(dial):
                self.fail("a redirect must not be a successful reply")
            rejected.exception.close()
            self.assertEqual(rejected.exception.code, 302)
            self.assertEqual(opened, [("fixture.invalid", 443)])
            self.assertEqual(len(received), 1)

    @unittest.skipUnless(os.getenv("ROST_TEST_LOOPBACK_TLS") == "1" and shutil.which("openssl"),
                         "opt-in loopback TLS fixture uses an ephemeral OpenSSL test certificate")
    def test_https_verifies_the_requested_hostname_and_does_not_retry_bad_tls(self):
        real_context = ssl.create_default_context
        payload = b"fixture response"
        endings = ("clean-close", "abrupt-close", "content-length", "chunked")
        with tempfile.TemporaryDirectory(prefix="rost-guarded-tls-") as directory:
            root = Path(directory)
            cert, key = root / "fixture.pem", root / "fixture.key"
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                            "-subj", "/CN=fixture.invalid", "-addext", "subjectAltName=DNS:fixture.invalid",
                            "-keyout", str(key), "-out", str(cert)],
                           check=True, capture_output=True, timeout=15)
            server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            server_context.load_cert_chain(cert, key)
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
                listener.bind(("127.0.0.1", 0))
                listener.listen(2)
                listener.settimeout(3)
                address = listener.getsockname()
                handshakes, rejected, requests, errors, tunnels = [], [], [], [], []

                def serve():
                    try:
                        for attempt in range(5 + 2 * len(endings)):
                            raw, _ = listener.accept()
                            with raw:
                                raw.settimeout(2)
                                if attempt == 4:
                                    with raw.makefile("rb") as proxy:
                                        tunnels.append(proxy.readline())
                                        while proxy.readline() not in (b"\r\n", b""): pass
                                    raw.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
                                try: client = server_context.wrap_socket(raw, server_side=True)
                                except ssl.SSLError:
                                    rejected.append(True)
                                    continue
                                with client, client.makefile("rb") as incoming:
                                    handshakes.append(True)
                                    requests.append(incoming.readline())
                                    while incoming.readline() not in (b"\r\n", b""): pass
                                    self.assertEqual(incoming.read(2), b"{}")
                                    ending = endings[(attempt - 5) % len(endings)] if attempt >= 5 else "content-length"
                                    if ending == "content-length":
                                        framing = f"Content-Length: {len(payload)}\r\n\r\n".encode()
                                        client.sendall(HEADER[:-2] + framing + payload)
                                    elif ending == "chunked":
                                        client.sendall(HEADER[:-2] + b"Transfer-Encoding: chunked\r\n\r\n"
                                                       + f"{len(payload):x}\r\n".encode() + payload + b"\r\n0\r\n\r\n")
                                    else:
                                        client.sendall(HEADER + payload)
                                    if ending == "clean-close":
                                        with suppress(ssl.SSLEOFError, ConnectionResetError):
                                            client.unwrap().close()
                    except Exception as exc:
                        errors.append(exc)

                worker = threading.Thread(target=serve, daemon=True)
                worker.start()
                lookups, dispatched = [], []

                def resolve(host, port, _family=0, type=0):
                    lookups.append((host, port, type))
                    return [(socket.AF_INET, type, socket.IPPROTO_TCP, "", address)]

                with patch.object(transport.socket, "getaddrinfo", side_effect=resolve), \
                        patch.object(transport.ssl, "create_default_context", side_effect=lambda: real_context(cafile=str(cert))), \
                        patch.object(ssl, "_create_default_https_context", side_effect=lambda: real_context(cafile=str(cert))), \
                        patch.object(urlrequest, "proxy_bypass", return_value=False):
                    def open_host(host):
                        req = Request(f"https://{host}/v1/responses", data=b"{}", method="POST")
                        return open_guarded(req, absolute=time.monotonic() + 2, limits=Limits(1, 1, 1, 1),
                                            peer=None, on_dispatch=lambda: dispatched.append(host))
                    with open_host("fixture.invalid") as reply:
                        self.assertEqual(reply.read1(1024), b"fixture response")
                    with self.assertRaises(ssl.SSLCertVerificationError), open_host("wrong.invalid"):
                        self.fail("hostname mismatch must not reach HTTP")
                    for host, proxy in (("fixture.invalid", {}), ("wrong.invalid", {}),
                                        ("fixture.invalid", {"https": "http://proxy.invalid:3128"})):
                        req = Request(f"https://{host}/v1/responses", data=b"{}", method="POST")
                        legacy = open_legacy(req, absolute=time.monotonic() + 2, timeout=1, peer=None,
                                             opener_factory=lambda *handlers: build_opener(ProxyHandler(proxy), *handlers))
                        if host == "wrong.invalid":
                            with self.assertRaises(urlrequest.URLError) as invalid, legacy:
                                self.fail("legacy hostname mismatch must not reach HTTP")
                            self.assertIsInstance(invalid.exception.reason, ssl.SSLCertVerificationError)
                        else:
                            with legacy as reply:
                                self.assertEqual(reply.read(), payload)
                    for guarded in (True, False):
                        for ending in endings:
                            with self.subTest(guarded=guarded, ending=ending):
                                req = Request("https://fixture.invalid/v1/responses", data=b"{}", method="POST")
                                connection = open_host("fixture.invalid") if guarded else open_legacy(
                                    req, absolute=time.monotonic() + 2, timeout=1, peer=None,
                                    opener_factory=lambda *handlers: build_opener(ProxyHandler({}), *handlers))
                                with connection as reply:
                                    self.assertEqual(reply.read1(1024), payload)
                                    if ending == "abrupt-close":
                                        with self.assertRaises(ssl.SSLEOFError):
                                            reply.read1(1024)
                                    else:
                                        self.assertEqual(reply.read1(1024), b"")
                worker.join(timeout=4)
                self.assertFalse(worker.is_alive())
                self.assertEqual(errors, [])
                self.assertEqual(handshakes, [True] * (3 + 2 * len(endings)))
                self.assertEqual(rejected, [True] * 2)
                self.assertEqual(requests, [b"POST /v1/responses HTTP/1.1\r\n"] * (3 + 2 * len(endings)))
                self.assertEqual(dispatched, ["fixture.invalid"] * (1 + len(endings)))
                self.assertEqual([entry[0] for entry in lookups],
                                 ["fixture.invalid", "wrong.invalid", "fixture.invalid", "wrong.invalid", "proxy.invalid"]
                                 + ["fixture.invalid"] * (2 * len(endings)))
                self.assertEqual(len(tunnels), 1)
                self.assertTrue(tunnels[0].startswith(b"CONNECT fixture.invalid:443 HTTP/1."))


if __name__ == "__main__":
    unittest.main()
