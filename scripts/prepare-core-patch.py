"""Build and round-trip a Windows differential update against a verified previous core."""

import ctypes
from concurrent.futures import ThreadPoolExecutor
from ctypes import wintypes
import hashlib
import json
from pathlib import Path
import re
import shutil
import sys
import tempfile
import zipfile


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


class DeltaInput(ctypes.Structure):
    _fields_ = [("start", ctypes.c_void_p), ("size", ctypes.c_size_t), ("editable", wintypes.BOOL)]


def make_patch(old, target, patch, restored):
    delta = ctypes.WinDLL("msdelta", use_last_error=True)
    flags, name = ctypes.c_int64, ctypes.c_wchar_p
    delta.CreateDeltaW.argtypes = [flags, flags, flags, name, name, name, name, DeltaInput,
                                   ctypes.c_void_p, wintypes.DWORD, name]
    delta.ApplyDeltaW.argtypes = [flags, name, name, name]
    # RAW matching, with the documented 32 MiB input limit lifted for our executable.
    if not delta.CreateDeltaW(1, 0x20000, 0, str(old), str(target), None, None, DeltaInput(),
                              None, 0, str(patch)):
        raise ctypes.WinError(ctypes.get_last_error())
    if not delta.ApplyDeltaW(0, str(old), str(patch), str(restored)):
        raise ctypes.WinError(ctypes.get_last_error())
    if digest(restored) != digest(target):
        raise ValueError("Windows reconstructed a different core archive")


def previous_release(releases, version):
    number = lambda text: tuple(map(int, text.split(".")))
    candidates = [p for p in releases.iterdir() if re.fullmatch(r"\d+\.\d+\.\d+", p.name)
                  and number(p.name) < number(version) and (p / "hosted-core").is_dir()]
    return max(candidates, key=lambda p: number(p.name), default=None)


def prepare(core, release, destination):
    if release is None:
        return {}
    with tempfile.TemporaryDirectory(dir=destination.parent) as work:
        work = Path(work)
        parts = sorted((release / "hosted-core").glob("core-*.bin"))
        match = re.fullmatch(r"core-([a-f0-9]{64})-000\.bin", parts[0].name) if parts else None
        if not match:
            raise ValueError("Invalid preceding release core")
        previous_zip = work / "previous.zip"
        with previous_zip.open("wb") as output:
            for i, part in enumerate(parts):
                if part.name != f"core-{match[1]}-{i:03}.bin":
                    raise ValueError("Missing or mixed preceding release parts")
                with part.open("rb") as stream:
                    shutil.copyfileobj(stream, output)
        if digest(previous_zip) != match[1]:
            raise ValueError("Preceding release core hash mismatch")
        with zipfile.ZipFile(previous_zip) as archive:
            old = Path(archive.extract("holodori-desktop.exe", work))
        # A stored ZIP exposes unchanged executable bytes to Windows' matcher.
        # Fresh installs still use the smaller, compressed full core.
        target = work / "target.zip"
        with zipfile.ZipFile(core) as archive, zipfile.ZipFile(target, "w") as output:
            for entry in archive.infolist():
                info = zipfile.ZipInfo(entry.filename, entry.date_time)
                with archive.open(entry) as source, output.open(info, "w") as dest:
                    shutil.copyfileobj(source, dest)
        patch = work / "core.patch"
        make_patch(old, target, patch, work / "restored.zip")
        if patch.stat().st_size >= core.stat().st_size:
            return {}
        patch_hash = digest(patch)
        patch.replace(destination / f"patch-{patch_hash}.bin")
        return {"base": digest(old), "patch": patch_hash, "target": digest(target)}


if __name__ == "__main__":
    archive, releases, version, destination = sys.argv[1:]
    releases = Path(releases)
    bases = [previous_release(releases, version)]
    if (releases / version / "hosted-core").is_dir():
        bases.append(releases / version)
    with ThreadPoolExecutor(max_workers=len(bases)) as pool:
        patches = pool.map(lambda base: prepare(Path(archive), base, Path(destination)), bases)
        print(json.dumps([p for p in patches if p]))
