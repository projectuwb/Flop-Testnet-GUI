"""Build a portable Windows console from the locked web app and official Node zip."""

import argparse
import hashlib
from pathlib import Path
import os
import shutil
import subprocess
import tempfile
from urllib.request import urlopen
from zipfile import ZIP_DEFLATED, ZipFile

NODE_VERSION = "v22.23.5"
ROOT = Path(__file__).resolve().parents[1]
NODE_BASE = "https://nodejs.org/dist/" + NODE_VERSION
START_HERE = """FLOP Console for Windows

Extract this whole folder and double-click Open FLOP Console.cmd.
Leave its window running. You can minimize it and close the browser tab.
The bundle includes Node.js. Your system Node installation is untouched.

Try Simulation first. Turn on Keep Windows awake while automation runs
to prevent idle system sleep while a run is active. The screen can turn off.
Keep the laptop plugged in with the lid open.

For live testnet claims choose Use laptop burner once. The burner and
history stay in %USERPROFILE%\\.flop-dashboard when you update these files.
Use Wallet backup and restore to save an encrypted backup of the burner
and live recovery records. Keep the backup password separately.

For phone control install Tailscale on both devices, join the same
private network, click Create pairing QR and scan it on the phone.

See README.md for the independent miner requirements for inference.
"""


def wget(name, target):
    with urlopen(f"{NODE_BASE}/{name}", timeout=90) as response, target.open("wb") as stream:
        shutil.copyfileobj(response, stream)


def node_archive(architecture, cache):
    release = f"node-{NODE_VERSION}-win-{architecture}"
    cache.mkdir(parents=True, exist_ok=True)
    manifest = cache / "SHASUMS256.txt"
    if not manifest.exists():
        wget(manifest.name, manifest)
    archive = cache / f"{release}.zip"
    if not archive.exists():
        temporary = archive.with_suffix(".download")
        wget(archive.name, temporary)
        temporary.replace(archive)
    checksums = dict((name, digest) for digest, name in
                     (line.split() for line in manifest.read_text().splitlines()))
    with archive.open("rb") as binary:
        if hashlib.file_digest(binary, "sha256").hexdigest() != checksums[archive.name]:
            raise SystemExit(f"Official Node checksum mismatch for {archive.name}")
    return release, archive


def bundle(architecture, destination, cache):
    release, archive = node_archive(architecture, cache)
    with tempfile.TemporaryDirectory(prefix="flop-windows-build-") as temp:
        staging = Path(temp) / "FLOP Console"
        app = staging / "web"
        shutil.copytree(ROOT / "web", app, ignore=shutil.ignore_patterns("node_modules", "*.test.mjs"))
        npm = "npm.cmd" if os.name == "nt" else "npm"
        subprocess.run([npm, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
                       cwd=app, check=True)
        shutil.rmtree(app / "node_modules" / ".bin", ignore_errors=True)
        native = list((app / "node_modules").rglob("*.node"))
        if native:
            raise SystemExit("The dependency tree contains native binaries. Build it for Windows before packaging.")
        runtime = staging / "runtime"
        runtime.mkdir()
        with ZipFile(archive) as official:
            for file in ("node.exe", "LICENSE"):
                (runtime / file).write_bytes(official.read(f"{release}/{file}"))
        for file in ("README.md", "LICENSE", "Open FLOP Console.cmd"):
            shutil.copy2(ROOT / file, staging / file)
        (staging / "START HERE.txt").write_bytes(START_HERE.replace("\n", "\r\n").encode("utf-8"))
        launcher = staging / "Open FLOP Console.cmd"
        launcher.write_bytes(launcher.read_text().replace("\n", "\r\n").encode("ascii"))
        destination.parent.mkdir(parents=True, exist_ok=True)
        temp_zip = destination.with_suffix(".tmp.zip")
        with ZipFile(temp_zip, "w", compression=ZIP_DEFLATED, compresslevel=6) as package:
            for file in sorted(staging.rglob("*")):
                if file.is_file():
                    package.write(file, file.relative_to(staging.parent))
        temp_zip.replace(destination)
    print(destination)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--arch", choices=("x64", "arm64"), default="x64")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--cache", type=Path, default=Path(tempfile.gettempdir()) / "flop-win-node")
    args = parser.parse_args()
    bundle(args.arch, args.output, args.cache)
