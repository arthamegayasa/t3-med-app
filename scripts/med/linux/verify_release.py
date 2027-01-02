"""Check GitHub's Linux assets against the same installer and version as the Windows build."""

import hashlib
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import install


def verify(release, manifest, version, commit, tags=()):
    # A rerun of a publish job reuses its old build outputs, including the version.
    candidate = install.number(version)
    for tag in tags:
        if tag.startswith(("med-v", install.PREFIX)) and install.number(tag.split("-v", 1)[1]) > candidate:
            raise ValueError("A newer desktop tag exists. Refusing to move Latest backwards.")
    if (release["tag_name"] != install.PREFIX + version or release["prerelease"] is not False
            or release["target_commitish"] != commit):
        raise ValueError("Linux release must match the Windows version and source commit.")
    signed = install.authenticate(manifest, version)
    installer = Path(install.__file__).read_bytes()
    if hashlib.sha256(installer).hexdigest() != signed["installer"]:
        raise ValueError("The signed installer differs from this commit.")

    expected = {
        install.MANIFEST: (len(manifest), hashlib.sha256(manifest).hexdigest()),
        f"T3-Med-{version}-linux-x64.py": (len(installer), signed["installer"]),
        f"T3-Med-{version}-linux-x64.tar.gz": (signed["size"], signed["sha256"]),
    }
    for asset in release["assets"]:
        entry = expected.pop(asset["name"], None)
        if (entry is None or asset["state"] != "uploaded" or asset["size"] != entry[0]
                or asset["digest"] != "sha256:" + entry[1]):
            raise ValueError("Unexpected, incomplete or mismatched Linux release asset.")
    if expected:
        raise ValueError("Missing Linux release assets.")


if __name__ == "__main__":
    _, version, commit, metadata, manifest, tags = sys.argv
    verify(json.loads(Path(metadata).read_bytes()), Path(manifest).read_bytes(), version, commit,
           Path(tags).read_text().splitlines())
    print(f"Verified signed Linux x64 release {version} for {commit}.")
