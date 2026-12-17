"""Read-only verifier for a saved Office draft in an exact owned Rost job."""
import base64
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import zipfile

MIB = 1024**2
MAX_DRAFT = 16 * MIB
MAX_ROWS = 100_000
HEX = re.compile(r"[0-9a-f]{64}\Z")
DECODER = re.compile(r"[a-z0-9][a-z0-9_-]{0,79}\.py\Z")
KINDS = ("assignment_draft", "call_list_draft", "roster_document")


def parts(relative):
    if (not isinstance(relative, str) or len(relative) > 1024 or "\\" in relative
            or any(ord(c) < 32 or ord(c) == 127 for c in relative)):
        raise ValueError("Invalid readback path")
    result = relative.split("/")
    if any(part in ("", ".", "..") for part in result):
        raise ValueError("Readback path must be relative and confined")
    return result


def read_beneath(root, relative, limit, *, installed=False):
    names = parts(relative)
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for name in names[:-1]:
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            if installed and (info.st_uid != 0 or info.st_mode & 0o022):
                raise ValueError("Unqualified installed directory")
        with os.fdopen(os.open(names[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as stream:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= limit
                    or installed and (info.st_uid != 0 or info.st_mode & 0o022)):
                raise ValueError("Unsupported readback input")
            data = stream.read(limit + 1)
            observed = os.fstat(stream.fileno())
            if len(data) != info.st_size or observed.st_size != info.st_size or observed.st_ctime_ns != info.st_ctime_ns:
                raise ValueError("Readback input changed during capture")
            return data
    finally:
        os.close(fd)


def installed_asset(relative, limit):
    return read_beneath(Path("/"), relative, limit, installed=True)


def checked_asset(reader, relative, digest, limit):
    raw = reader(relative, limit)
    if sha256(raw).hexdigest() != digest:
        raise ValueError("Installed readback tool changed")
    return raw


def office_archive(raw, document):
    component = "word/document.xml" if document else "xl/workbook.xml"
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        members = archive.infolist()
        if len(members) > 2048 or sum(entry.file_size for entry in members) > 128 * MIB:
            raise ValueError("Office package exceeds readback limits")
        names = set()
        for entry in members:
            name = entry.filename
            parts(name.rstrip("/"))
            lowered = name.lower()
            if (name in names or entry.flag_bits & 1 or "vbaproject" in lowered
                    or "/embeddings/" in lowered or "/activex/" in lowered
                    or "/externallinks/" in lowered):
                raise ValueError("Office package contains unsupported content")
            names.add(name)
        if not {"[Content_Types].xml", component} <= names:
            raise ValueError("File does not contain the requested Office format")


def job_status(directory):
    value = subprocess.run(
        ["/opt/rost/bin/rost", "job", "status", "--out", str(directory)],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=10, check=True,
    )
    if len(value.stdout) > 65536:
        raise ValueError("Job status exceeds readback limit")
    return json.loads(value.stdout)


def request_path(request):
    kind, out, file = (request[field] for field in ("kind", "out", "filePath"))
    if (request.get("profile") != "ordinary_native"
            or kind not in KINDS
            or not re.fullmatch(r"rost-reviewed-jobs/[0-9a-f]{64}", out)
            or not file.startswith(out + "/exports/")
            or not file.endswith(".docx" if kind == "roster_document" else ".xlsx")
            or any(not HEX.fullmatch(request[field]) for field in (
                "binding", "reviewDigest", "solutionSha256", "engineSha256", "verifierSha256"))):
        raise ValueError("Unsupported roster readback request")
    parts(file)
    return kind, out, file


def capture_solution(request, observer, workspace, status):
    _, out, _ = request_path(request)
    intent = json.loads(read_beneath(workspace, out + "/intent.json", 256 * 1024))
    if (intent.get("schema") != "rost/solve-intent/v1"
            or intent.get("rost_sha256") != request["engineSha256"]
            or intent.get("review_expectation", {}).get("schema") != "rost/native-reviewed-job-expectation/v1"
            or observer["binding_for_intent"](intent) != request["binding"]):
        raise ValueError("Job does not match the owned native request")
    observer["verify_current_inputs"](intent, workspace)
    directory = workspace / out
    observed = status(directory)
    candidate = observed.get("checked_candidate")
    if (observed.get("schema") != "rost/solve-job/v1"
            or observed.get("status") not in ("completed", "stopped")
            or observer["outcome"](observed) != "candidate_needs_validation"
            or not isinstance(candidate, dict)
            or candidate.get("solution_sha256") != request["solutionSha256"]):
        raise ValueError("The checkable saved candidate changed")
    path = observer["saved_candidate"](directory, candidate).relative_to(workspace).as_posix()
    solution = read_beneath(workspace, path, MAX_DRAFT)
    if sha256(solution).hexdigest() != request["solutionSha256"]:
        raise ValueError("Candidate bytes changed")
    return intent, solution


def installed_comparison(asset, digest, solution):
    verifier = checked_asset(asset, "opt/rost/skills/rost/scripts/verify_export.py",
                             digest, MIB)
    compare = {"__name__": "installed_roster_verifier"}
    exec(compile(verifier, "installed-roster-verifier", "exec"), compare)
    value = compare["bounded_json"](solution, "RESULT", MAX_ROWS)
    if not isinstance(value, dict) or value.get("schema") != "rost/result/v1" or value.get("domain_delivery") is not None:
        raise ValueError("Only plain native roster drafts are qualified")
    return compare


def readback(request, observer, *, workspace=Path("/home/rakazo/workspace"),
             asset=installed_asset, status=job_status):
    kind, _, file = request_path(request)
    if not DECODER.fullmatch(request["decoderFile"]) or not HEX.fullmatch(request["decoderSha256"]):
        raise ValueError("Unsupported installed roster decoder")
    intent, solution = capture_solution(request, observer, workspace, status)
    raw = read_beneath(workspace, file, MAX_DRAFT)
    document = kind == "roster_document"
    office_archive(raw, document)
    compare = installed_comparison(asset, request["verifierSha256"], solution)
    decoder = checked_asset(asset, "opt/team/runtime/roster-decoders/" + request["decoderFile"],
                            request["decoderSha256"], MIB)
    with tempfile.TemporaryDirectory(prefix="rost-owned-draft-") as temp:
        root = Path(temp)
        captured = root / ("draft.docx" if document else "draft.xlsx")
        reader = root / "decoder.py"
        captured.write_bytes(raw)
        reader.write_bytes(decoder)
        if document:
            reported = compare["_bounded_process_stdout"](
                [sys.executable, "-I", str(reader), "--document", str(captured)], root, 20, MAX_DRAFT,
            )
            parsed = compare["bounded_json"](reported, "DOCUMENT", MAX_ROWS)
            if (not isinstance(parsed, dict) or set(parsed) != {"schema", "assignments"}
                    or parsed["schema"] != "rost/export-document-readback/v1"):
                raise ValueError("Installed decoder did not read the document")
            decoded, _ = compare["workbook_readback"](json.dumps({
                "schema": compare["WORKBOOK_READBACK_SCHEMA"],
                "assignments": parsed["assignments"], "sections": {},
            }, allow_nan=False).encode(), MAX_ROWS)
            report = compare["compare"](solution, decoded, MAX_ROWS)
        else:
            report = compare["compare_workbook"](solution, captured, reader, MAX_ROWS, MAX_DRAFT,
                                                decoder_timeout=20)
            if (report.get("workbook_inspected") is not True
                    or report.get("decoder_sha256") != request["decoderSha256"]
                    or report.get("workbook_sha256") != sha256(raw).hexdigest()):
                raise ValueError("The exact workbook was not read back")
    if report.get("status") != "matched" or report.get("solution_sha256") != request["solutionSha256"]:
        raise ValueError("Saved draft content does not match the candidate")
    observer["verify_current_inputs"](intent, workspace)
    return {"schema": "rakazo/roster-draft-readback/v1",
            **{field: request[field] for field in ("kind", "binding", "reviewDigest", "solutionSha256")},
            "sha256": sha256(raw).hexdigest()}


RENDER_CHILD = """import resource, runpy, sys
script = sys.argv.pop(1)
limit = int(sys.argv.pop(1))
resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
runpy.run_path(script, run_name="__main__")
"""


def publish_new_draft(workspace, out, name, raw):
    fd = os.open(workspace, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    temp = ".render-" + secrets.token_hex(12)
    created = False
    try:
        for component in parts(out):
            child = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        try:
            os.mkdir("exports", mode=0o755, dir_fd=fd)
        except FileExistsError:
            pass
        child = os.open("exports", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        os.close(fd)
        fd = child
        handle = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=fd)
        created = True
        with os.fdopen(handle, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.link(temp, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
        except FileExistsError:
            pass
    finally:
        try:
            if created:
                os.unlink(temp, dir_fd=fd)
        finally:
            os.close(fd)


def prepare_draft(request, observer, *, workspace=Path("/home/rakazo/workspace"),
                  asset=installed_asset, status=job_status):
    kind, out, file = request_path(request)
    name = kind + (".docx" if kind == "roster_document" else ".xlsx")
    if (file != out + "/exports/" + name or not DECODER.fullmatch(request["rendererFile"])
            or not HEX.fullmatch(request["rendererSha256"])):
        raise ValueError("Unsupported installed roster renderer")
    intent, solution = capture_solution(request, observer, workspace, status)
    compare = installed_comparison(asset, request["verifierSha256"], solution)
    renderer = checked_asset(asset, "opt/team/runtime/roster-renderers/" + request["rendererFile"],
                             request["rendererSha256"], MIB)
    try:
        raw = read_beneath(workspace, file, MAX_DRAFT)
    except FileNotFoundError:
        with tempfile.TemporaryDirectory(prefix="rost-owned-render-") as temp:
            root = Path(temp)
            script = root / "renderer.py"
            script.write_bytes(renderer)
            frozen = root / "solution.json"
            frozen.write_bytes(solution)
            draft = root / name
            compare["_bounded_process_stdout"](
                [sys.executable, "-I", "-c", RENDER_CHILD, str(script), str(MAX_DRAFT),
                 "--solution", str(frozen), "--output", str(draft)],
                root, 20, 8192,
            )
            raw = read_beneath(root, name, MAX_DRAFT)
        office_archive(raw, kind == "roster_document")
        # Recheck the exact owned candidate and live inputs before publishing even private bytes.
        _, latest = capture_solution(request, observer, workspace, status)
        if latest != solution:
            raise ValueError("The target candidate changed while preparing a draft")
        publish_new_draft(workspace, out, name, raw)
        raw = read_beneath(workspace, file, MAX_DRAFT)
    office_archive(raw, kind == "roster_document")
    observer["verify_current_inputs"](intent, workspace)
    # This receipt locates a file; only an independent decoder can authorize its attachment.
    return {"schema": "rakazo/roster-draft-prepared/v1",
            **{field: request[field] for field in ("kind", "binding", "reviewDigest", "solutionSha256", "filePath")}}


if __name__ == "__main__":
    try:
        observer = {"__name__": "rost_host_observer"}
        exec(compile(base64.b64decode(sys.argv[2], validate=True), "pinned-job-observer", "exec"), observer)
        request = json.loads(base64.b64decode(sys.argv[1], validate=True))
        operation = request.get("operation", "readback")
        fn = {"prepare": prepare_draft, "readback": readback}[operation]
        print(json.dumps(fn(request, observer), allow_nan=False))
    except Exception:
        print(json.dumps({"error": "The saved roster draft could not be verified."}))
        sys.exit(1)
