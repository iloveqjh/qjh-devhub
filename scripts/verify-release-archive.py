"""Verify and extract an explicitly selected DevHub release into a new QA directory."""

import hashlib
import json
from pathlib import Path, PureWindowsPath
import re
import stat
import sys
from zipfile import ZipFile


def require(condition, message):
    if not condition:
        raise ValueError(message)


def safe_entry(entry, root):
    path = entry.filename
    parts = path.split("/")
    windows_type = entry.external_attr & 0xFFFF
    unix_type = stat.S_IFMT(entry.external_attr >> 16)
    require(
        entry.orig_filename == path
        and len(parts) > 1
        and parts[0] == root
        and unix_type in (0, stat.S_IFREG)
        and not windows_type & 0x410
        and not entry.flag_bits & 1
        and all(
            piece not in ("", ".", "..")
            and not piece.endswith((".", " "))
            and not re.search(r'[<>:"\\|?*\x00-\x1f]', piece)
            and not PureWindowsPath(piece).is_reserved()
            for piece in parts
        ),
        f"Unsafe ZIP member: {path!r}",
    )
    return parts


def extract(manifest_path, archive_path, output, mode):
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    candidate = mode == "candidate"
    artifact = manifest["artifact" if candidate else "previous"]
    root = artifact["root"] if candidate else f"DevHub-{artifact['version']}"
    require(archive_path.name == artifact["filename"], "ZIP filename differs from manifest.")
    require(not output.exists() and not output.is_symlink(), "Extraction target already exists.")

    with archive_path.open("rb") as source:
        require(archive_path.stat().st_size == artifact["size"], "ZIP size differs from manifest.")
        require(hashlib.file_digest(source, "sha256").hexdigest() == artifact["sha256"], "ZIP SHA-256 differs from manifest.")
        source.seek(0)
        with ZipFile(source) as archive:
            entries = archive.infolist()
            require(0 < len(entries) <= 2000, "ZIP entry count out of bounds.")
            require(sum(entry.file_size for entry in entries) <= 50 * 1024 * 1024, "Expanded ZIP exceeds 50 MiB.")
            names = set()
            parts_by_name = {}
            for entry in entries:
                parts = safe_entry(entry, root)
                folded = "/".join(parts).casefold()
                require(folded not in names, f"Conflicting ZIP member: {entry.filename!r}")
                names.add(folded)
                parts_by_name[entry.filename] = parts
            for name in names:
                parts = name.split("/")
                require(not any("/".join(parts[:i]) in names for i in range(1, len(parts))), f"Conflicting ZIP path: {name!r}")

            expected = {entry["path"]: entry for entry in artifact["entries"]} if candidate else None
            if expected is not None:
                require(len(expected) == len(artifact["entries"]) and set(expected) == set(parts_by_name), "ZIP entries differ from manifest.")
            output.mkdir()
            for entry in entries:
                data = archive.read(entry)
                if expected is not None:
                    claimed = expected[entry.filename]
                    require(len(data) == claimed["size"] and hashlib.sha256(data).hexdigest() == claimed["sha256"],
                            f"ZIP member size or SHA-256 differs: {entry.filename!r}")
                target = output.joinpath(*parts_by_name[entry.filename])
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open("xb") as file:
                    file.write(data)

    print(json.dumps({"root": root, "entries": len(entries)}))


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 5 and sys.argv[4] in ("candidate", "previous"), "Invalid release verifier archive arguments.")
        extract(*(Path(arg) for arg in sys.argv[1:4]), sys.argv[4])
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
