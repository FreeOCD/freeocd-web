#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
python3 - "$1" "$repo_root/scripts/check-static.js" <<'PY'
import subprocess
import sys
from pathlib import PurePosixPath
from tempfile import TemporaryDirectory
from zipfile import ZipFile

required = {
    "index.html", "favicon.svg", "css/style.css", "js/main.js",
    "targets/index.json", "targets/probe-filters.json",
    "lib/dap.umd.js", "lib/dapjs-LICENSE.txt",
}
with ZipFile(sys.argv[1]) as archive, TemporaryDirectory(prefix="freeocd-release-") as public_dir:
    entries = [entry.filename for entry in archive.infolist() if not entry.is_dir()]
    files = {PurePosixPath(name) for name in entries}
    missing = required - {str(path) for path in files}
    forbidden = sorted(name for name in entries if (
        PurePosixPath(name).is_absolute() or PurePosixPath(name).as_posix() != name
        or ".." in PurePosixPath(name).parts
        or {"node_modules", "tests"}.intersection(PurePosixPath(name).parts[:-1])
        or PurePosixPath(name).name.endswith(".map") or "\\" in name
    ))
    for name in sorted(missing):
        print(f"Missing release file: {name}", file=sys.stderr)
    for name in forbidden:
        print(f"Unexpected release file: {name}", file=sys.stderr)
    if len(entries) != len(files):
        print("Duplicate release file paths", file=sys.stderr)
        sys.exit(1)
    if missing or forbidden:
        sys.exit(1)
    archive.extractall(public_dir, entries)
    result = subprocess.run(["node", sys.argv[2], "--public-dir", public_dir, "--with-lib"], check=False)
    if result.returncode:
        sys.exit(result.returncode)
print(f"Release archive contents verified ({len(files)} files).")
PY
