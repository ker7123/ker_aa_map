#!/usr/bin/env python3
"""Build the Korean ID7 package with the SDK supplied by MGU Store."""

import json
import os
from pathlib import Path
import re
import shutil
import sys
import tarfile
import tempfile


def main(app_id, version, directory):
    if not re.fullmatch(r"[a-z0-9_]+", app_id) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise SystemExit("Invalid Store app ID or version")
    root = Path(__file__).resolve().parent.parent
    app = root / directory
    manifest = json.loads((app / "app.json").read_text(encoding="utf-8"))
    if manifest["id"] != app_id or manifest["version"] != version:
        raise SystemExit("Store app ID/version differs from app.json")
    sdk = root / "oap-sdk"
    if not all((sdk / file).is_file() for file in ("index.js", "package.json")):
        raise SystemExit("Missing oap-sdk supplied by MGU Store from the head unit")
    output = Path(os.environ["MGU_OUT"]).resolve()
    output.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="ker-aa-center-") as temporary:
        stage = Path(temporary)
        with tarfile.open(root / "tools" / "mgu-center-kit.tar.gz", "r:gz") as kit:
            kit.extractall(stage, filter="data")
        app_stage = stage / "apps" / app_id
        shutil.copytree(app, app_stage)
        shutil.copyfile(root / "app" / "ker_aa_map_toggle" / "src" / "control.js", app_stage / "control.js")
        shutil.copytree(sdk, stage / "oap-sdk", ignore=shutil.ignore_patterns("source"))
        sys.path.insert(0, str(stage / "kit" / "tools"))
        import build
        import localize

        localize.package_version = lambda release, language: release
        build.build(app_id, language="ko")
        filename = f"{app_id}@{version}.tgz"
        shutil.copyfile(stage / "dist" / filename, output / filename)


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit("Usage: build_center.py APP_ID VERSION APP_DIR")
    main(*sys.argv[1:])
