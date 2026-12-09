"""Single-attempt, deadline-bound HTTPS transport for guarded Responses routes."""
from __future__ import annotations

from contextlib import closing, contextmanager
from dataclasses import dataclass
import errno
from http.client import HTTPConnection
import io
import select
import socket
import ssl
import threading
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit


POLL_SECONDS = 0.05
DNS_SLOTS = threading.BoundedSemaphore(4)


@dataclass(frozen=True)
class Limits:
    connect: float
    first_event: float
    idle: float
    drain: float


class DeadlineExpired(TimeoutError):
    def __init__(self, stage):
        super().__init__("upstream allowance exhausted")
        self.stage = stage


class PeerClosed(ConnectionError):
    """The downstream HTTP client is no longer accepting this response."""


def peer_closed(peer):
    if not isinstance(peer, socket.socket): return False
    try:
        readable, _, _ = select.select([peer], [], [], 0)
        return bool(readable) and peer.recv(1, socket.MSG_PEEK | getattr(socket, "MSG_DONTWAIT", 0)) == b""
    except BlockingIOError:
        return False
    except (OSError, ValueError):
        return True


def wait_queue(delay, peer):
    deadline = time.monotonic() + delay
    while True:
        if peer_closed(peer): raise PeerClosed("client disconnected before dispatch")
        left = deadline - time.monotonic()
        if left <= 0: return
        time.sleep(min(left, POLL_SECONDS))


class _Watch:
    def __init__(self, absolute, peer):
        self.absolute, self.peer = absolute, peer
        self.stage, self.phase_deadline = "upstream_connect", absolute
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.sock = self.failure = None
        self.thread = threading.Thread(target=self.run, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.stop.set()
        self.thread.join()

    def check(self, *, prune_peer=False):
        with self.lock:
            self.tick(prune_peer)
            if self.failure is not None: raise self.failure
            return max(0.001, min(self.absolute, self.phase_deadline) - time.monotonic())

    def tick(self, check_peer):
        if self.failure is not None: return
        now = time.monotonic()
        if check_peer and peer_closed(self.peer):
            self.failure = PeerClosed("client disconnected while awaiting upstream")
        elif now >= self.absolute:
            self.failure = DeadlineExpired("upstream_total")
        elif now >= self.phase_deadline:
            self.failure = DeadlineExpired(self.stage)
        if self.failure is not None and self.sock is not None:
            try: socket.socket.shutdown(self.sock, socket.SHUT_RDWR)
            except OSError: pass

    def arm(self, stage, seconds):
        with self.lock:
            self.tick(True)
            if self.failure is not None: raise self.failure
            self.stage = stage
            self.phase_deadline = time.monotonic() + seconds

    def attach(self, sock):
        with self.lock:
            self.sock = sock
            self.tick(True)
            if self.failure is not None: raise self.failure

    def run(self):
        while not self.stop.wait(POLL_SECONDS):
            with self.lock:
                self.tick(True)
                if self.failure is not None: return


def _addresses(host, port, watch):
    # The OS resolver cannot be interrupted; bound its background resource use.
    if not DNS_SLOTS.acquire(blocking=False):
        raise OSError("upstream resolver busy")
    done = threading.Event()
    result = []

    def resolve():
        try: result.append(socket.getaddrinfo(host, port, type=socket.SOCK_STREAM))
        except OSError as exc: result.append(exc)
        finally:
            DNS_SLOTS.release()
            done.set()

    try: threading.Thread(target=resolve, daemon=True).start()
    except BaseException:
        DNS_SLOTS.release()
        raise
    while not done.wait(min(POLL_SECONDS, watch.check())): pass
    watch.check()
    if not result: raise OSError("upstream resolver failed")
    if isinstance(result[0], OSError): raise result[0]
    return result[0]


def _dial_tls(host, port, watch):
    context = ssl.create_default_context()
    last = None
    for family, kind, proto, _, address in _addresses(host, port, watch):
        sock = socket.socket(family, kind, proto)
        wire = None
        try:
            watch.attach(sock)
            sock.setblocking(False)
            status = sock.connect_ex(address)
            if status in (errno.EINPROGRESS, errno.EWOULDBLOCK, errno.EALREADY, errno.EINTR):
                while True:
                    _, ready, errors = select.select([], [sock], [sock], min(POLL_SECONDS, watch.check()))
                    if ready or errors: break
                status = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
            if status: raise OSError(status, "upstream connect failed")
            sock.settimeout(watch.check())
            wire = context.wrap_socket(sock, server_hostname=host, do_handshake_on_connect=False)
            watch.attach(wire)
            wire.do_handshake()
            watch.check()
            return wire
        except BaseException as exc:
            if wire is not None: wire.close()
            sock.close()
            watch.check()
            # Another resolved address may be tried before TLS, never after it begins.
            if not isinstance(exc, OSError) or wire is not None or isinstance(exc, ssl.SSLError): raise
            last = exc
    raise last or OSError("upstream host has no usable address")


class _OneConnection(HTTPConnection):
    def connect(self):
        raise OSError("upstream socket is closed; no automatic reconnect")


class Reply:
    def __init__(self, response, watch, limits):
        self.response, self.watch, self.limits = response, watch, limits
        self.headers = response.headers
        self.draining = False

    def read1(self, length):
        self.watch.check()
        chunk = self.response.read1(length)
        self.watch.check()
        return chunk

    def progress(self, *, terminal):
        if self.draining: return
        self.draining = terminal
        stage, seconds = ("terminal_drain", self.limits.drain) if terminal else ("stream_idle", self.limits.idle)
        self.watch.arm(stage, seconds)

    def check(self):
        self.watch.check(prune_peer=True)


@contextmanager
def open_guarded(request, *, absolute, limits, peer, on_dispatch, dial=_dial_tls):
    url = urlsplit(request.full_url)
    if (url.scheme != "https" or not url.hostname or url.username or url.password or
            url.query or url.fragment or url.port not in (None, 443) or request.get_method() != "POST"):
        raise ValueError("invalid guarded upstream endpoint")
    with _Watch(absolute, peer) as watch:
        try:
            watch.arm("upstream_connect", limits.connect)
            with closing(_OneConnection(url.hostname, url.port or 443)) as connection:
                connection.sock = dial(url.hostname, url.port or 443, watch)
                watch.arm("first_event", limits.first_event)
                connection.sock.settimeout(max(0.001, absolute - time.monotonic()))
                on_dispatch()
                connection.request("POST", url.path or "/", body=request.data,
                                   headers={**request.headers, "Connection": "close"})
                with closing(connection.getresponse()) as response:
                    watch.check()
                    if not 200 <= response.status < 300:
                        raw = response.read(16385) if response.status in (400, 413, 422, 429) else b""
                        watch.check()
                        raise HTTPError(request.full_url, response.status, "upstream HTTP response",
                                        response.headers, io.BytesIO(raw))
                    yield Reply(response, watch, limits)
        except OSError:
            watch.check()
            raise
