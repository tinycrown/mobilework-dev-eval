"""Repackage a verified Linux dataset with this checkout's committed tools.

python scripts/build-linux-bundle.py ../previous.tar.gz [--overlay src/file.mjs ...]
Only the listed working files override HEAD. No runs, node_modules or local
configuration are recursively copied from the working tree.
"""
import argparse
from datetime import date
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path, PurePosixPath
import subprocess
import tarfile

ROOT = Path(__file__).resolve().parents[1]
TOP = "mobilework-eval-linux-bundle"
CLIENT = "/home/huawei/Desktop/mw/client"
WEB = "mobilework/09-ops-efficiency/inputs/扩展素材/web"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def package_sources(overlay):
    commit = git("rev-parse", "HEAD").decode().strip()
    with tarfile.open(fileobj=BytesIO(git("archive", "--format=tar", commit))) as tree:
        files = {entry.name: tree.extractfile(entry).read() for entry in tree if entry.isfile()}
    for name in overlay:
        file = (ROOT / name).resolve()
        rel = file.relative_to(ROOT).as_posix()
        if rel not in files and not (rel.startswith(("test/", "scripts/", "src/")) and
                                     file.suffix in (".mjs", ".py")):
            raise ValueError("Unexpected overlay " + rel)
        files[rel] = file.read_bytes().replace(b"\r\n", b"\n")
    for name in ("config.json", "config.joint-22.json", "config.coverage-100.json"):
        cfg = json.loads(files[name])
        cfg["clientRoot"] = CLIENT
        if name == "config.coverage-100.json":
            cfg["webFixtureDir"] = WEB
        files[name] = (json.dumps(cfg, ensure_ascii=False, indent=2) + "\n").encode()
    return commit, files


def read_assets(source):
    expected = Path(str(source) + ".sha256").read_text(encoding="utf-8-sig").split()[0]
    if sha256(source.read_bytes()).hexdigest() != expected.lower():
        raise ValueError("Dataset archive SHA-256 mismatch")
    assets = {}
    with tarfile.open(source, "r:gz") as archive:
        for entry in archive:
            if not entry.name.startswith(TOP + "/test_data/") or entry.isdir():
                continue
            parts = PurePosixPath(entry.name).parts
            if not entry.isfile() or ".." in parts or "\\" in entry.name or ":" in entry.name:
                raise ValueError("Unexpected dataset entry " + entry.name)
            assets[entry.name] = archive.extractfile(entry).read()
    return assets


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("--overlay", nargs="+", default=[])
    parser.add_argument("--output", type=Path, default=ROOT.parent)
    args = parser.parse_args()
    commit, files = package_sources(args.overlay)
    assets = read_assets(args.source)
    for name in ("config.json", "config.joint-22.json", "config.coverage-100.json"):
        cfg = json.loads(files[name])
        root = TOP + "/" + cfg["datasetRoot"].removeprefix("../")
        if root + "/catalog.jsonl" not in assets:
            raise ValueError("Missing catalog for " + name)
        if name == "config.coverage-100.json":
            if len(cfg["caseIds"]) != 100 or len(set(cfg["caseIds"])) != 100:
                raise ValueError("Expected 100 distinct case IDs")
            for page in ("payment", "refund", "release", "guide"):
                if not assets.get(root + "/" + WEB + "/" + page + ".html"):
                    raise ValueError("Missing web fixture " + page)
    digest = sha256()
    for name, data in sorted(files.items()):
        digest.update(name.encode() + b"\0" + sha256(data).digest())
    label = commit[:7] + ("-fix-" + digest.hexdigest()[:8] if args.overlay else "")
    filename = f"{TOP}-{date.today():%Y%m%d}-{label}.tar.gz"
    note = f"基础提交 {commit}，包版本 {label}。"
    if args.overlay:
        note += " 包含未提交的修复，文件清单见 BUILD.json。"
    note += f"\n\n在空目录校验并解压 `{filename}`，保留旧包及历史运行记录。\n\n"
    note += f"```bash\nsha256sum -c {filename}.sha256\ntar -xzf {filename}\n```\n\n"
    entries = {TOP + "/mobilework-dev-eval/" + k: v for k, v in files.items()}
    entries.update(assets)
    entries[TOP + "/LINUX_QUICKSTART.md"] = note.encode() + files["docs/linux-start.md"]
    entries[TOP + "/BUILD.json"] = json.dumps({
        "baseCommit": commit, "version": label, "overlay": sorted(args.overlay),
        "assetsSha256": sha256(args.source.read_bytes()).hexdigest(),
    }, ensure_ascii=False, indent=2).encode()
    dest = args.output / filename
    with tarfile.open(dest, "x:gz") as output:
        for name, data in sorted(entries.items()):
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            entry.mode = 0o755 if name.endswith(".sh") else 0o644
            output.addfile(entry, BytesIO(data))
    checksum = sha256(dest.read_bytes()).hexdigest()
    Path(str(dest) + ".sha256").write_bytes(f"{checksum}  {filename}\n".encode())
    print(dest, checksum, len(entries), "files")


if __name__ == "__main__":
    main()
