#!/usr/bin/python3 -IB
"""Build the relocatable Linux archive from a trusted, verified package.py output."""

import argparse
import gzip
import hashlib
import os
from pathlib import Path
import sys
import tarfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import portable


def pack(source, destination, inventory):
    with destination.open("xb") as file, gzip.GzipFile(
            fileobj=file, filename="", mode="wb", mtime=0, compresslevel=6) as compressed, \
            tarfile.open(fileobj=compressed, mode="w|", format=tarfile.PAX_FORMAT) as archive:
        for name, (mode, expected) in sorted(inventory.items()):
            if name == portable.ENTRY:
                continue
            portable.check_asset(Path(name))
            info = tarfile.TarInfo(name)
            info.mode = mode
            with (source / name).open("rb") as data:
                if hashlib.file_digest(data, "sha256").hexdigest() != expected:
                    raise ValueError("Package changed after verification. Discard this output.")
                info.size = data.seek(0, os.SEEK_END)
                data.seek(0)
                archive.addfile(info, data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    source = args.source.resolve(strict=True)
    if args.output.resolve().is_relative_to(source):
        parser.error("Choose a new output outside the release.")
    pack(source, args.output, portable.verify(source)["files"])
    with args.output.open("rb") as stream:
        print(args.output.stat().st_size, hashlib.file_digest(stream, "sha256").hexdigest())


if __name__ == "__main__":
    main()
