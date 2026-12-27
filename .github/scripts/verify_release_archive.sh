#!/usr/bin/env bash
set -euo pipefail

python3 - "$1" <<'PY'
import sys
from pathlib import PurePosixPath
from zipfile import ZipFile

required = {
    "index.html", "favicon.svg", "targets/probe-filters.json",
    "lib/dap.umd.js", "lib/dapjs-LICENSE.txt",
}
with ZipFile(sys.argv[1]) as archive:
    files = {PurePosixPath(entry.filename) for entry in archive.infolist() if not entry.is_dir()}
missing = required - {str(path) for path in files}
forbidden = sorted(str(path) for path in files
                   if {"node_modules", "tests"}.intersection(path.parts[:-1]) or path.name.endswith(".map"))
for name in sorted(missing):
    print(f"Missing release file: {name}", file=sys.stderr)
for name in forbidden:
    print(f"Unexpected release file: {name}", file=sys.stderr)
if missing or forbidden:
    sys.exit(1)
print(f"Release archive contents verified ({len(files)} files).")
PY
