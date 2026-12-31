#!/usr/bin/python3 -I
"""Assemble a new private Linux directory from trusted local build outputs, offline."""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE))
import portable as fmt


def copy(source, target, *, executable=False):
    mode = source.lstat().st_mode
    if not stat.S_ISREG(mode):
        raise ValueError("Refusing a link or special file in the build.")
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with source.open("rb") as src, target.open("xb") as dst:
        shutil.copyfileobj(src, dst, 1024 * 1024)
    target.chmod(0o700 if executable or mode & 0o111 else 0o600)


def tree(source, target, *, vendor=False, skip=()):
    if source.is_symlink() or not source.is_dir():
        raise ValueError("Missing or linked production directory.")
    for item in source.iterdir():
        if item.name in skip or item.suffix == ".map":
            continue
        if vendor and item.name in {"node_modules", ".bin", ".git", "test", "tests", "__tests__",
                                    "fixtures", "__fixtures__", "obj.target", ".deps", "node_gyp_bins"}:
            continue
        fmt.check_asset(item)
        if item.is_symlink():
            raise ValueError("Unexpected link in source tree.")
        if item.is_dir():
            tree(item, target / item.name, vendor=vendor)
        else:
            copy(item, target / item.name)


def module_source(parent, name, repo):
    if not re.fullmatch(r"(?:@[\w.-]+/)?[\w-][\w.-]*", name):
        raise ValueError("Unexpected dependency name.")
    for folder in (parent, *parent.parents):
        if not folder.is_relative_to(repo):
            break
        candidate = folder / "node_modules" / name
        if candidate.exists():
            result = candidate.resolve(strict=True)
            if not result.is_relative_to(repo) or "node_modules" not in result.relative_to(repo).parts:
                raise ValueError("Dependency resolves outside local node_modules.")
            return result
    raise ValueError(f"Missing installed runtime dependency {name}.")


def modules(repo, app, roots):
    # Flatten only equal physical packages. Keep incompatible transitive versions local.
    locations = {}
    pending = []
    top = app / "node_modules"

    def add(parent, name, local, ancestors):
        source = module_source(parent, name, repo)
        if source in ancestors:
            return
        dest = top / name
        if dest in locations and locations[dest] != source:
            dest = local / name
        if dest in locations:
            if locations[dest] != source:
                raise ValueError(f"Conflicting dependency roots for {name}.")
            return
        locations[dest] = source
        pending.append((source, dest, ancestors | {source}))

    for surface in ("desktop", "server"):
        for name in roots[surface]:
            add(repo / "apps" / surface, name, top, set())
    for source, dest, ancestors in pending:
        manifest = json.loads((source / "package.json").read_bytes())
        tree(source, dest, vendor=True)
        optional = manifest.get("optionalDependencies", {})
        names = set(manifest.get("dependencies", {})) - optional.keys()
        names.update(name for name in optional if "linux-x64" in name and "musl" not in name)
        for name in sorted(names):
            add(source, name, dest / "node_modules", ancestors)


def inputs(repo, upstream):
    desktop = json.loads((repo / "apps/desktop/package.json").read_bytes())
    server = json.loads((repo / "apps/server/package.json").read_bytes())
    web = json.loads((repo / "apps/web/package.json").read_bytes())
    contracts = json.loads((repo / "packages/contracts/package.json").read_bytes())
    version = fmt.build_version([p["version"] for p in (desktop, server, web, contracts)],
                                upstream, os.environ.get("APP_VERSION"))
    if desktop["productName"] != "T3 Med":
        raise ValueError("Expected a T3 Med desktop build.")
    electron = module_source(repo / "apps/desktop", "electron", repo) / "dist"
    if electron.is_symlink() or (electron / "electron").is_symlink():
        raise ValueError("Refusing a linked Electron runtime.")
    with (electron / "electron").open("rb") as binary:
        fmt.check_runtime(binary.read(20), (electron / "version").read_text().strip(),
                          desktop["dependencies"]["electron"])
    fmt.check_client((repo / fmt.CLIENT).read_text(encoding="utf-8"))
    for name in (fmt.MAIN, "apps/server/dist/bin.mjs", *(
            f"apps/desktop/dist-electron/{stem}.cjs"
            for stem in ("compileCache", "main", "preload", "preview-pick-preload"))):
        if not (repo / name).is_file() or not (repo / name).stat().st_size:
            raise ValueError(f"Missing production asset {name}.")
    fmt.check_desktop(file.read_bytes() for file in (repo / fmt.MAIN).parent.glob("*.cjs"))
    return version, electron


def assemble(repo, root, profile, roots):
    entry = fmt.desktop_entry(str(root), str(profile))
    if root.is_relative_to(profile) or profile.is_relative_to(root):
        raise ValueError("Separate the application and profile directories.")
    if root.resolve() != root or root.parent.stat().st_mode & 0o022:
        raise ValueError("Use a direct destination under a trusted parent.")
    if any(root.is_relative_to(repo / path) for path in ("node_modules", "apps", "scripts", "assets")):
        raise ValueError("Keep the output separate from production inputs.")
    version, electron = inputs(repo, roots["upstream"])
    root.mkdir(mode=0o700)  # Never repair, replace or clean an existing release.
    runtime = root / "runtime"
    tree(electron, runtime, skip={"resources", "electron"})
    copy(electron / "electron", runtime / "t3med", executable=True)
    app = root / fmt.APP
    for relative in ("apps/desktop/dist-electron", "apps/server/dist"):
        tree(repo / relative, app / relative)
    modules(repo, app, roots)
    meta = dict(name="t3med", productName="T3 Med", version=version, main=fmt.MAIN, type="module")
    (app / "package.json").write_text(json.dumps(meta) + "\n")
    icon = repo / "assets/med/t3med-universal-1024.png"
    copy(icon, root / "icon.png")
    copy(icon, app / "apps/desktop/prod-resources/icon.png")
    for name, asset in (("apple-touch-icon.png", "apple-touch-180.png"), ("favicon.ico", "favicon.ico"),
                        ("favicon-16x16.png", "favicon-16x16.png"), ("favicon-32x32.png", "favicon-32x32.png"),
                        ("icon-192x192.png", "icon-192x192.png"), ("icon-512x512.png", "icon-512x512.png")):
        target = (app / fmt.CLIENT).parent / name
        with (repo / "assets/med" / ("t3med-web-" + asset)).open("rb") as src, target.open("wb") as dst:
            shutil.copyfileobj(src, dst)
    copy(HERE / "portable.py", root / "portable.py")
    copy(HERE.parent / "recovery/recovery.py", root / "recovery.py")
    copy(HERE / "launch.py", root / "t3-med", executable=True)
    copy(repo / "LICENSE", root / "LICENSE-T3")
    (root / fmt.ENTRY).write_text(entry)
    release = dict(id=fmt.APP_ID, version=version, profile=str(profile), files=fmt.inventory(root))
    (root / fmt.PACKAGE).write_text(json.dumps(release, sort_keys=True) + "\n")
    fmt.verify(root)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--profile", type=Path, required=True, help="Default path only. Never opened.")
    args = parser.parse_args()
    if sys.platform != "linux" or os.getuid() == 0:
        parser.error("Run under the target Linux desktop account.")
    os.umask(0o077)
    if os.environ.get("VITE_T3MED_ALPHA"):
        parser.error("Use a clean production build.")
    env = {k: os.environ[k] for k in ("PATH", "TEMP", "TMP", "TMPDIR") if k in os.environ}
    expected = json.loads((ROOT / "package.json").read_bytes())["engines"]["node"]
    if subprocess.check_output(["node", "--version"], cwd=ROOT, env=env).decode().strip() != "v" + expected:
        parser.error(f"Use the pinned project Node {expected}.")
    roots = subprocess.check_output(["node", HERE / "externals.ts"], cwd=ROOT, env=env)
    assemble(ROOT, args.destination, args.profile, json.loads(roots))
    print("Private package verified. No profile, desktop registration or autostart was changed.")


if __name__ == "__main__":
    main()
