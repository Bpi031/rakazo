"""Stage the supplied Linux Rost bundle without compiling or rewriting it."""

import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import tarfile
import tempfile


SHA = re.compile(r"[0-9a-f]{64}")
COMMIT = re.compile(r"[0-9a-f]{40}")
TOOLS = {"rost", "rostc", "roster-solve", "rost-mcp", "rost-lsp"}
REQUIRED = {"rost", "rostc", "roster-solve"}
TOP = TOOLS | {"BUILD_PROVENANCE.json", "LICENSE", "README.txt", "AGENTS.md", "CLAUDE.md", "EXPERT_EXTENSIONS.md"}
LIMIT = 768 * 1024**2


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def distinct_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def read_json(path, limit=64 * 1024):
    with path.open("rb") as stream:
        content = stream.read(limit + 1)
    if len(content) > limit:
        raise ValueError("JSON exceeds the size limit")
    value = json.loads(content, object_pairs_hook=distinct_object)
    if not isinstance(value, dict):
        raise ValueError("expected a JSON object")
    return value


def member_kind(member):
    name = member.name.removeprefix("./").rstrip("/")
    path = PurePosixPath(name)
    if (name == "." or not name) and member.isdir() and member.name in {".", "./"}:
        return None, "root"
    if (not name or path.as_posix() != name or any(p == ".." for p in path.parts)
            or not re.fullmatch(r"[a-zA-Z0-9_./-]{1,256}", name)
            or not (member.isdir() or member.isfile()) or member.mode & 0o7000 or member.issparse()):
        raise ValueError("unsafe archive member")
    if member.isdir() and (name == "skills" or name.startswith("skills/rost") and path.parts[:2] == ("skills", "rost")):
        return name, "directory"
    if member.isfile() and (name in TOP or (path.parts[:2] == ("skills", "rost") and len(path.parts) >= 3
            and not any(p.startswith(".") for p in path.parts)
            and path.suffix in {".md", ".py", ".json", ".yaml", ".yml", ".rost", ".cnl"})):
        return name, "runtime"
    # Other agent-platform copies are not installed in the runtime image.
    if path.parts[0] in {".claude", ".github"} and (member.isdir() or path.suffix == ".md") \
            and not any(p.startswith(".") for p in path.parts[1:]):
        return name, "documentation"
    raise ValueError("unexpected archive member")


def verify_provenance(root):
    metadata = read_json(root / "BUILD_PROVENANCE.json")
    binary_hashes = metadata.get("binaries")
    actual = {tool for tool in TOOLS if (root / tool).is_file()}
    if (metadata.get("schema") != "rost/private-development-release/v1"
            or metadata.get("target") != "x86_64-unknown-linux-gnu"
            or metadata.get("licence_files_embedded") is not False
            or not COMMIT.fullmatch(str(metadata.get("source_commit", "")))
            or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?", str(metadata.get("version", "")))
            or not isinstance(binary_hashes, dict) or set(binary_hashes) != actual or not REQUIRED <= actual
            or any(not isinstance(value, str) or not SHA.fullmatch(value) for value in binary_hashes.values())
            or not (root / "skills/rost/SKILL.md").is_file() or not (root / "LICENSE").is_file()):
        raise ValueError("unsupported or incomplete package provenance")
    linkage = metadata.get("linkage")
    sealed = (metadata.get("launcher_target") == "x86_64-unknown-linux-musl" and isinstance(linkage, dict)
              and linkage.get("launcher") == "static musl ELF")
    for name in sorted(actual):
        with (root / name).open("rb") as stream:
            header = stream.read(64)
        if (len(header) != 64 or header[:6] != b"\x7fELF\x02\x01"
                or header[16:18] not in {b"\x02\x00", b"\x03\x00"} or header[18:20] != b"\x3e\x00"
                or not sealed and digest(root / name) != binary_hashes[name]):
            raise ValueError("package binary identity or Linux AMD64 architecture failed verification")
    # A sealed bundle's archive hash authenticates its outer launchers. The
    # offline native smoke must check the unpacked programs against this manifest.
    return {"version": metadata["version"], "source_commit": metadata["source_commit"]}


def stage_package(archive, expected, out):
    if not SHA.fullmatch(expected) or out.exists() or out.is_symlink():
        raise ValueError("expected independent SHA-256 and a new staging directory")
    with tempfile.TemporaryDirectory(prefix="rost-package-", dir=out.parent) as directory:
        temp = Path(directory)
        snapshot = temp / "supplied.tar.gz"
        # Hash and extract the same private snapshot, not two reads of a mutable upload path.
        sha = hashlib.sha256()
        size = 0
        with archive.open("rb") as source, snapshot.open("xb") as target:
            while chunk := source.read(1024**2):
                size += len(chunk)
                if size > LIMIT:
                    raise ValueError("archive exceeds the compressed size limit")
                target.write(chunk)
                sha.update(chunk)
        if sha.hexdigest() != expected:
            raise ValueError("supplied Rost package checksum mismatch")
        root = temp / "package"
        root.mkdir()
        total = 0
        seen = set()
        with tarfile.open(snapshot, "r:gz") as stream:
            for member in stream:
                name, kind = member_kind(member)
                total += member.size
                if (name in seen or len(seen) >= 512 or total > LIMIT or member.size < 0
                        or member.size > (384 * 1024**2 if name in TOOLS else 2 * 1024**2)
                        or member.isdir() and member.size):
                    raise ValueError("duplicate, oversized or invalid archive member")
                seen.add(name)
                if kind != "runtime":
                    continue
                destination = root / name
                destination.parent.mkdir(parents=True, exist_ok=True)
                with stream.extractfile(member) as source, destination.open("xb") as target:
                    shutil.copyfileobj(source, target)
                if destination.stat().st_size != member.size:
                    raise ValueError("incomplete archive member")
                destination.chmod(0o755 if name in TOOLS else 0o644)
        provenance = verify_provenance(root)
        out.mkdir(mode=0o700)
        root.rename(out / "package")
    return {**provenance, "archive_sha256": expected, "platform": "linux/amd64"}
