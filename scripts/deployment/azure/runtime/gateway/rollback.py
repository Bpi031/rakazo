"""Content-free evidence of guarded admissions, retained through legacy rollback."""

from contextlib import closing
from pathlib import Path
import re
import sqlite3
import stat


TABLE = "gateway_guarded_admission_v1"


def initialize(db):
    db.execute(f"CREATE TABLE IF NOT EXISTS {TABLE} (session_model TEXT PRIMARY KEY NOT NULL)")


def record(db, session_model):
    if not isinstance(session_model, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", session_model):
        raise ValueError("invalid guarded session pin")
    db.execute(f"INSERT INTO {TABLE} VALUES(?) ON CONFLICT(session_model) DO NOTHING", (session_model,))


def review_backup(path):
    """Read only a private, consistent backup; never authorize rollback from this alone."""
    path = Path(path).absolute()
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_nlink != 1:
        raise ValueError("use a private, regular gateway ledger backup")
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=3)) as db:
            exists = db.execute("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'", (TABLE,)).fetchone()
            recorded = db.execute(f"SELECT count(*) FROM {TABLE}").fetchone()[0] if exists else None
    except sqlite3.Error as exc:
        raise ValueError("could not verify guarded admission inventory") from exc
    return {
        "schema": "rost/gateway-rollback-inventory/v1",
        "guardedSessionRevisions": recorded,
        "legacyReader": ("history_unknown" if recorded is None else
                         "guarded_reader_required" if recorded else "no_guarded_admission_recorded"),
        "rollbackAuthorized": False,
    }
