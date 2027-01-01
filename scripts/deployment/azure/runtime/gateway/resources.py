"""Optional resource-based admission for a gateway in a bounded Linux cgroup."""

import os
from pathlib import Path
import threading


MODE = os.environ.get("ROST_INFERENCE_RESOURCE_MODE", "fixed")
if MODE not in ("adaptive", "fixed"):
    raise ValueError("invalid gateway resource mode")
ADAPTIVE = MODE == "adaptive"
CGROUP = Path("/sys/fs/cgroup")
MIB = 1024**2


class CapacityError(Exception):
    """Fail closed if the process cannot safely buffer more data."""


def memory_bounds():
    try:
        bounds = [(CGROUP / name).read_text().strip() for name in ("memory.max", "memory.high")]
        maximum = min(int(value) for value in bounds if value != "max")
        current = int((CGROUP / "memory.current").read_text())
        if maximum <= 0 or current < 0:
            raise ValueError()
        return maximum, current
    except (OSError, ValueError) as exc:
        raise CapacityError("adaptive mode needs a bounded memory cgroup") from exc


# Leave room for Python, SQLite, TLS, the HTTP server and unrelated activity.
# Size estimates cover raw bytes, Unicode, request translation and SSE copies.
POOL = memory_bounds()[0] * 3 // 4 if ADAPTIVE else 0
COPIES = 16
_lock = threading.Lock()
_reserved = 0


def buffer_bytes(fixed):
    return POOL // COPIES if ADAPTIVE else fixed


def too_many(count, fixed=256):
    # Many tiny tool items can expand into several events per item.
    return count > (buffer_bytes(0) // 4096 if ADAPTIVE else fixed)


class Lease:
    """Reserve peak working bytes across all requests until their finally blocks."""

    def __init__(self):
        self.held = 0
        self.reply = 0

    def take(self, amount):
        global _reserved
        if not ADAPTIVE or not amount:
            return
        with _lock:
            maximum, current = memory_bounds()
            if (amount < 0 or _reserved + amount > min(POOL, maximum * 3 // 4)
                    or current + amount > maximum * 7 // 8):
                raise CapacityError("gateway memory pressure")
            _reserved += amount
            self.held += amount

    def document(self, raw):
        if ADAPTIVE:
            # Dense arrays and objects cost substantially more than strings.
            self.take(128 * sum(raw.count(b) for b in (b"{", b"[", b",")))

    def grow_reply(self, size):
        if ADAPTIVE and size > self.reply:
            # Avoid a cgroup read for every small network chunk.
            target = ((size + 65535) // 65536) * 65536
            self.take((target - self.reply) * COPIES)
            self.reply = target

    def close(self):
        global _reserved
        if self.held:
            with _lock:
                _reserved -= self.held
                self.held = 0


def disk_allowances(path, size, bot_limit, store_limit):
    if not ADAPTIVE:
        return bot_limit, store_limit
    try:
        fs = os.statvfs(path)
    except OSError as exc:
        raise CapacityError("cannot measure continuation storage") from exc
    total = fs.f_blocks * fs.f_frsize
    available = fs.f_bavail * fs.f_frsize
    # Leave at least 10% free and room for SQLite's journal. One bot must
    # not fill a shared filesystem, even if other bots are currently idle.
    if available < total // 10 + 4 * size + MIB:
        raise CapacityError("continuation disk pressure")
    return total // 100, total // 20
