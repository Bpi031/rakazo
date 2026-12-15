"""Root-owned local XFS project-quota broker. Never accepts commands or caller paths."""
from __future__ import annotations
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import socketserver
import sqlite3
import stat
import subprocess
import time

DEFAULT_BYTES = 50_000_000_000

def quota_bytes(value):
    if type(value) is not int or not 1048576 <= value <= 1_000_000_000_000 or value % 512:
        raise ValueError("finite 512-byte-aligned quota required")
    return value

def safe_component(value, pattern):
    if not isinstance(value, str) or not re.fullmatch(pattern, value): raise ValueError("invalid identity")
    return value

class Broker:
    def __init__(self, data, control, kernel):
        self.data, self.control, self.kernel = Path(data), Path(control), str(kernel)
        for root in (self.data, self.control):
            if not root.is_absolute() or not re.fullmatch(r"/[A-Za-z0-9_./-]+", str(root)) or ".." in root.parts:
                raise ValueError("operator root must be an absolute simple path")
            if root.is_symlink() or root.resolve() != root: raise ValueError("linked roots are forbidden")
        self.control.mkdir(mode=0o750, parents=True, exist_ok=True)
        self.private = self.control / "private"; self.private.mkdir(mode=0o700, exist_ok=True)
        self.maps = self.control / "mappings"; self.maps.mkdir(mode=0o750, exist_ok=True)
        self.members = self.data / "members"; self.members.mkdir(mode=0o750, exist_ok=True)
        for directory in (self.control, self.maps, self.members): os.chown(directory, 0, 1000)
        with self.connect() as db:
            db.execute("CREATE TABLE IF NOT EXISTS members (project INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT UNIQUE NOT NULL, bytes INTEGER NOT NULL)")
            db.execute("INSERT OR IGNORE INTO sqlite_sequence(name,seq) VALUES ('members',999999)")

    @contextmanager
    def connect(self):
        connection = sqlite3.connect(self.private / "ledger.sqlite", timeout=10)
        connection.row_factory = sqlite3.Row
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def call(self, operation, project, amount=None, root=None):
        command = [self.kernel, operation, str(root or self.data), str(project)]
        if amount is not None: command.append(str(amount))
        result = subprocess.run(command, capture_output=True, text=True, timeout=10)
        if result.returncode: raise ValueError("kernel project quota unavailable or enforcement disabled")
        value = json.loads(result.stdout)
        if value.get("enforced") is not True: raise ValueError("kernel enforcement not verified")
        return value

    def dispatch(self, request):
        if not isinstance(request, dict) or set(request) - {"operation", "member", "home", "bytes", "expectedBytes"}:
            raise ValueError("invalid request fields")
        operation = request.get("operation")
        if operation not in {"ensure", "status", "limit"}: raise ValueError("unsupported operation")
        member = safe_component(request.get("member"), r"[a-f0-9]{64}")
        home = request.get("home")
        if home is not None: safe_component(home, r"[A-Za-z0-9_-]{1,160}")
        root = self.members / member
        if root.is_symlink(): raise ValueError("linked member root")
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM members WHERE member=?", (member,)).fetchone()
            if row is None:
                if operation != "ensure": raise ValueError("member storage not initialized")
                amount = quota_bytes(request.get("bytes"))
                if root.exists(): raise ValueError("unowned legacy directory requires offline migration")
                if db.execute("SELECT COUNT(*) FROM members").fetchone()[0] >= 20000: raise ValueError("finite member capacity reached")
                cursor = db.execute("INSERT INTO members(member,bytes) VALUES (?,?)", (member, amount))
                project = cursor.lastrowid
                if not 1000000 <= project <= 2000000000: raise ValueError("invalid allocated project")
                # Commit ownership first: a failed/crashed provision never reallocates this ID.
                db.commit()
                root.mkdir(mode=0o750); os.chown(root, 0, 1000)
                self.call("limit", project, amount)
                subprocess.run(["/usr/sbin/xfs_quota", "-x", "-c", f"project -s -p {root} {project}", str(self.data)],
                               check=True, capture_output=True, timeout=10)
                for name in ("homes", "artifacts", "home-revisions"):
                    child = root / name; child.mkdir(mode=0o750); os.chown(child, 1000, 1000)
                row = db.execute("SELECT * FROM members WHERE member=?", (member,)).fetchone()
                db.execute("BEGIN IMMEDIATE")
            if not root.is_dir() or any(not (root / name).is_dir() for name in ("homes", "artifacts", "home-revisions")):
                raise ValueError("incomplete member provisioning requires operator reconciliation")
            value = self.call("get", row["project"])
            self.call("verify", row["project"], root=root)
            if operation == "limit":
                amount = quota_bytes(request.get("bytes"))
                if type(request.get("expectedBytes")) is not int or request["expectedBytes"] != value["limitBytes"]:
                    raise ValueError("quota changed since review")
                if value["usedBytes"] > amount: raise ValueError("quota below allocated bytes")
                value = self.call("limit", row["project"], amount)
                db.execute("UPDATE members SET bytes=? WHERE member=?", (amount, member))
            elif operation == "ensure" and quota_bytes(request.get("bytes")) != value["limitBytes"]:
                raise ValueError("database/kernel quota drift requires reconciliation")
            if value["limitBytes"] <= 0 or value["inodeLimit"] <= 0: raise ValueError("unbounded project is forbidden")
            if home is not None:
                mapfile = self.maps / (hashlib.sha256(home.encode()).hexdigest() + ".json")
                expected = {"member": member, "home": home}
                if mapfile.is_symlink(): raise ValueError("linked mapping")
                if mapfile.exists() and json.loads(mapfile.read_text()) != expected: raise ValueError("home already belongs to another member")
                if not mapfile.exists():
                    temporary = self.maps / (mapfile.name + ".pending")
                    with temporary.open("x") as stream:
                        json.dump(expected, stream); stream.flush(); os.fsync(stream.fileno())
                    os.chmod(temporary, 0o640); os.chown(temporary, 0, 1000)
                    os.replace(temporary, mapfile)
                homedir = root / "homes" / home
                if homedir.is_symlink(): raise ValueError("linked home")
                homedir.mkdir(mode=0o750, exist_ok=True); os.chown(homedir, 1000, 1000)
            return {"ok": True, "available": True, "member": member, "observedAt": time.time(), **value}

class Server(socketserver.UnixStreamServer):
    allow_reuse_address = False
    request_queue_size = 32

def serve(broker):
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.connection.settimeout(15)
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if self.path != "/v1" or not 0 < length <= 16384: raise ValueError("bounded request required")
                result = broker.dispatch(json.loads(self.rfile.read(length)))
                status = 200
            except Exception:
                result, status = {"ok": False, "error": "storage operation failed closed"}, 409
            body = json.dumps(result).encode()
            self.send_response(status); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
        def log_message(self, *_args): pass
    lock = (broker.private / "server.lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    socket = broker.control / "broker.sock"
    if socket.exists():
        if not stat.S_ISSOCK(socket.lstat().st_mode): raise ValueError("refuse non-socket path")
        socket.unlink()
    with Server(str(socket), Handler) as server:
        os.chmod(socket, 0o660); os.chown(socket, 0, 1000)
        server.serve_forever()

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, required=True); parser.add_argument("--control", type=Path, required=True)
    parser.add_argument("--kernel", type=Path, required=True)
    args = parser.parse_args()
    if os.geteuid() != 0: raise SystemExit("root host service required; never run in an agent computer")
    serve(Broker(args.data.resolve(strict=True), args.control.absolute(), args.kernel.resolve(strict=True)))
