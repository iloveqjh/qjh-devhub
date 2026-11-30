"""Build and recheck an immutable DevHub Windows source package from Git objects."""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import zipfile
import zlib


ROOT_FILES = {
    ".gitattributes", ".gitignore", "AGENTS.md", "CHANGELOG.md", "LICENSE", "NOTICE",
    "README.md", "验收记录.md", "package.json", "package-lock.json",
    "安装或修复.cmd", "检查安装.cmd", "启动工作台.cmd", "启动演示.cmd",
}
PAYLOADS = {
    "src": {".json", ".mjs"},
    "web": {".css", ".html", ".js", ".mjs", ".svg", ".vue"},
    "scripts": {".cmd", ".mjs", ".py"},
    "docs": {".json", ".md", ".txt"},
    "examples": {".json", ".md"},
    "tests": {".mjs"},
}
SKILLS = {"devhub-workflow", "devhub-plan-review-deliver", "devhub-project-automation-standard"}
REQUIRED = ROOT_FILES | {
    "scripts/setup.mjs", "scripts/windows.cmd", "src/server.mjs", "src/store.mjs", "src/restore.mjs",
    "web/index.html", "web/src/brand-mark.svg", "web/src/main.js", "web/vite.config.mjs",
} | {f".agents/skills/{name}/SKILL.md" for name in SKILLS}
DATA_NAMES = {
    ".git", ".devhub", ".npmrc", "auth.json", "backup", "backups", "credentials", "credentials.json", "data",
    "dist", "node_modules", "private", "secret", "secrets", "test-results", "tokens", "tokens.json",
}
WINDOWS_DEVICE = re.compile(r"(?i)(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)")
VERSION = re.compile(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)")
BACKUP_SCHEMA = re.compile(rb"return\s*\{\s*schemaVersion:\s*(\d+)\s*,\s*exportedAt:")
PRIVATE_KEY = re.compile(rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----")
COMPRESS_LEVEL = 6


class ReleaseError(Exception):
    """An invalid source, previous package, or existing release."""


def require(condition, message):
    if not condition:
        raise ReleaseError(message)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def git(repo, *args):
    env = {key: value for key, value in os.environ.items() if not key.upper().startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_NO_LAZY_FETCH="1")
    command = ["git", "--no-replace-objects", "-C", os.fspath(repo), *args]
    result = subprocess.run(command, capture_output=True, env=env, check=False)
    require(result.returncode == 0, f"Git {args[0]} failed for the supplied release source.")
    return result.stdout


def parse_version(value):
    require(VERSION.fullmatch(value), "Use a three-part release version such as 0.5.1.")
    return value


def identity(repo, candidate, base):
    root = Path(os.fsdecode(git(repo, "rev-parse", "--show-toplevel").strip())).resolve()
    common = Path(os.fsdecode(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").strip())).resolve()
    require(root == repo and common == repo / ".git", "Select the root of an independent Git repository.")
    object_format = git(repo, "rev-parse", "--show-object-format").decode("ascii").strip()
    length = {"sha1": 40, "sha256": 64}.get(object_format)
    require(length and re.fullmatch(r"[0-9a-fA-F]+", candidate) and len(candidate) == length,
            "The candidate must be a full Git commit ID.")
    commit = git(repo, "rev-parse", "--verify", f"{candidate}^{{commit}}").decode("ascii").strip()
    require(commit == candidate.lower(), "The candidate ID must refer directly to a commit.")
    tree = git(repo, "rev-parse", "--verify", f"{commit}^{{tree}}").decode("ascii").strip()
    result = {"commit": commit, "tree": tree, "objectFormat": object_format}
    if base:
        require(re.fullmatch(r"(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})", base) and any(char != "0" for char in base),
                "The original workspace reference must be a non-null full Git ID.")
        result["originalWorkspace"] = {"head": base.lower(), "provenance": "operator-supplied", "verifiedInCandidate": False}
    return result


def is_link(path):
    return path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction())


def safe_path(path):
    parts = path.split("/")
    require(all(part and part not in {".", ".."} and not part.endswith((".", " ")) and
                not re.search(r'[<>:"\\|?*\x00-\x1f]', part) and not WINDOWS_DEVICE.match(part) for part in parts),
            f"Unsafe Windows package path: {path!r}")
    return parts


def included(path, parts):
    if path in ROOT_FILES:
        return True
    lower = [part.casefold() for part in parts]
    if lower[:2] == ["docs", "evidence"]:
        return False
    name = lower[-1]
    if any(part in DATA_NAMES or part.startswith(".env") for part in lower) or name.endswith(
        (".backup.json", ".db", ".sqlite", ".sqlite3", ".pem", ".key", ".pfx", ".p12", ".log", ".zip")
    ):
        return False
    suffix = Path(name).suffix
    if parts[0] == ".agents":
        return len(parts) >= 4 and parts[1] == "skills" and parts[2] in SKILLS and suffix in {".json", ".md", ".py", ".yaml"}
    if parts[:2] == ["docs", "screenshots"] and len(parts) == 3 and suffix == ".jpg":
        return True
    return len(parts) >= 2 and suffix in PAYLOADS.get(parts[0], set())


def tracked_payload(repo, commit):
    payload = {}
    case_paths = {}
    for row in git(repo, "ls-tree", "-r", "-z", "--full-tree", commit).split(b"\0"):
        if not row:
            continue
        metadata, name = row.split(b"\t", 1)
        mode, kind, blob = metadata.decode("ascii").split()
        path = name.decode("utf-8")
        parts = path.split("/")
        if not included(path, parts):
            continue
        safe_path(path)
        require(kind == "blob" and mode in {"100644", "100755"}, f"Package file must be regular: {path}")
        for index in range(1, len(parts) + 1):
            spelling = "/".join(parts[:index])
            require(case_paths.setdefault(spelling.casefold(), spelling) == spelling,
                    f"Case collision in Windows package paths: {spelling}")
        content = git(repo, "cat-file", "blob", blob)
        require(not PRIVATE_KEY.search(content), f"Private key material found in package file: {path}")
        payload[path] = content
    missing = sorted(REQUIRED - payload.keys())
    require(not missing, f"Required files missing from candidate commit: {', '.join(missing)}")
    return payload


def json_object(data, name):
    result = json.loads(data)
    require(isinstance(result, dict), f"Invalid JSON object in {name}.")
    return result


def check_version(package, version):
    require(package.get("name") == "devhub-local" and package.get("version") == version,
            f"DevHub package.json must declare version {version}.")


def check_backup_schema(store, expected):
    matches = BACKUP_SCHEMA.findall(store)
    require(matches == [str(expected).encode("ascii")], f"Expected the package to export backup schema v{expected}.")


def package_name(version):
    return f"DevHub-{version}-Windows-源码安装包.zip"


def previous_package(path, version, expected_hash, backup_schema):
    require(re.fullmatch(r"[0-9a-fA-F]{64}", expected_hash), "Provide the full SHA-256 of the previous package.")
    require(path.is_file() and not is_link(path), "The previous ZIP must be a regular file.")
    require(path.name == package_name(version), "The previous ZIP filename must match its version.")
    data = path.read_bytes()
    actual_hash = sha256(data)
    require(actual_hash == expected_hash.lower(), "The previous ZIP SHA-256 does not match the expected value.")
    root = f"DevHub-{version}"
    with zipfile.ZipFile(io.BytesIO(data)) as previous:
        check_version(json_object(previous.read(f"{root}/package.json"), "previous package.json"), version)
        check_backup_schema(previous.read(f"{root}/src/store.mjs"), backup_schema)
    return {"version": version, "filename": path.name, "size": len(data), "sha256": actual_hash,
            "backupSchemaVersion": backup_schema}


def build_zip(path, root, payload):
    entries = []
    with zipfile.ZipFile(path, "x", allowZip64=False) as archive:
        for relative, content in sorted(payload.items()):
            entry = zipfile.ZipInfo(f"{root}/{relative}", date_time=(1980, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, content, compress_type=zipfile.ZIP_DEFLATED, compresslevel=COMPRESS_LEVEL)
            entries.append({"path": entry.filename, "size": len(content), "sha256": sha256(content)})
    with zipfile.ZipFile(path) as archive:
        require(archive.namelist() == [entry["path"] for entry in entries], "ZIP member list differs from the source inventory.")
        for entry in entries:
            content = archive.read(entry["path"])
            require(len(content) == entry["size"] and sha256(content) == entry["sha256"],
                    f"ZIP entry failed verification: {entry['path']}")
    data = path.read_bytes()
    return {"filename": path.name, "root": root, "size": len(data), "sha256": sha256(data), "entries": entries}


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode("utf-8")


def verify_existing(directory, staged, names):
    require(directory.is_dir() and not is_link(directory), "Existing release path must be an independent directory.")
    require({item.name for item in directory.iterdir()} == set(names),
            "Existing release has a different file inventory. Use a new version; existing files were preserved.")
    for name in names:
        existing = directory / name
        require(existing.is_file() and not is_link(existing) and existing.read_bytes() == (staged / name).read_bytes(),
                f"Existing release differs: {name}. Use a new version; existing files were preserved.")


def package(args):
    repo = args.repo.resolve(strict=True)
    version = parse_version(args.version)
    previous_version = parse_version(args.previous_version)
    require(version != previous_version, "The release and its rollback package must have distinct versions.")
    root = f"DevHub-{version}"
    output = args.output_dir.absolute()
    require(output.name == root and not is_link(output), f"The final directory must be named {root}.")
    output = output.parent.resolve() / output.name
    require(not output.is_relative_to(repo), "Put the release directory outside the source repository.")
    require(not args.previous_zip.resolve().is_relative_to(output), "Keep the previous package outside the new release directory.")
    require(args.backup_schema > 0 and args.previous_backup_schema > 0, "Backup schema versions must be positive.")

    source = identity(repo, args.commit, args.base_commit)
    preserve = previous_package(args.previous_zip, previous_version, args.previous_sha256, args.previous_backup_schema)
    payload = tracked_payload(repo, source["commit"])
    check_version(json_object(payload["package.json"], "package.json"), version)
    lockfile = json_object(payload["package-lock.json"], "package-lock.json")
    require(lockfile.get("version") == version and lockfile.get("packages", {}).get("", {}).get("version") == version,
            "package-lock.json must match the release version at both levels.")
    check_backup_schema(payload["src/store.mjs"], args.backup_schema)
    toolchain = {"git": git(repo, "--version").decode("utf-8").strip(), "python": sys.version.split()[0],
                 "zlib": zlib.ZLIB_RUNTIME_VERSION}
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=f".{root}-", dir=output.parent) as scratch:
        staging = Path(scratch)
        artifact = build_zip(staging / package_name(version), root, payload)
        manifest = {"schemaVersion": 1, "product": "DevHub", "displayName": "QJH DevHub", "version": version, "source": source, "artifact": artifact,
                    "backupSchemaVersion": args.backup_schema, "lockfileSha256": sha256(payload["package-lock.json"]),
                    "toolchain": toolchain, "previous": preserve}
        data = json_bytes(manifest)
        (staging / "manifest.json").write_bytes(data)
        names = (artifact["filename"], "manifest.json", "SHA256SUMS.txt")
        sums = f"{artifact['sha256']}  {artifact['filename']}\n{sha256(data)}  manifest.json\n"
        (staging / names[2]).write_bytes(sums.encode("utf-8"))
        if output.exists():
            verify_existing(output, staging, names)
            stage = "rechecked"
        else:
            # On Windows, rename fails when the target already exists.
            staging.rename(output)
            stage = "packaged"
    return {"status": stage, "version": version, "directory": os.fspath(output), "artifactSha256": artifact["sha256"],
            "manifestSha256": sha256(data), "entries": len(artifact["entries"])}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, type=Path)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--base-commit", help="Optional external workspace HEAD for context; this is not verified in the candidate repository.")
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--previous-zip", required=True, type=Path)
    parser.add_argument("--previous-version", required=True)
    parser.add_argument("--previous-sha256", required=True)
    parser.add_argument("--backup-schema", required=True, type=int)
    parser.add_argument("--previous-backup-schema", required=True, type=int)
    args = parser.parse_args()
    try:
        print(json.dumps(package(args), sort_keys=True))
    except (ReleaseError, OSError, ValueError, KeyError, TypeError, AttributeError, zipfile.BadZipFile) as error:
        print(json.dumps({"status": "blocked", "reason": str(error)}, sort_keys=True), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
