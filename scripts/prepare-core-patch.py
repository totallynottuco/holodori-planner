"""Build and round-trip a Windows differential update against a verified previous core."""

import argparse
import ctypes
from concurrent.futures import ThreadPoolExecutor
from ctypes import wintypes
import hashlib
import json
from pathlib import Path
import re
import shutil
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


def anchors(data):
    """Sample exact windows at content-defined positions, independent of alignment."""
    pos = 0
    while True:
        pos = data.find(b"\xa5", pos)
        if pos < 0:
            return
        yield pos, data[pos:pos + 48]
        pos += 128


def matches(old, new):
    # The executable contains thousands of unchanged, already compressed
    # assets. Their order and offsets can change on every Rust build.
    lookup = {key: pos for pos, key in anchors(old)}
    end = 0
    for j, key in anchors(new):
        if j < end or key not in lookup:
            continue
        i = lookup[key]
        left = right = 0
        step = 65536
        while step:
            while (i-left >= step and j-left-end >= step and
                   old[i-left-step:i-left] == new[j-left-step:j-left]):
                left += step
            while (i+right+step <= len(old) and j+right+step <= len(new) and
                   old[i+right:i+right+step] == new[j+right:j+right+step]):
                right += step
            step //= 2
        if left + right >= 1024:
            yield i-left, j-left, left+right
            end = j+right


def range_plan(old, new):
    spans = list(matches(old, new))
    # Subtract the union of reused ranges from the source. A source range
    # can be referenced several times, in any order, by the destination.
    source, target = [], []
    pos = 0
    for offset, _, size in sorted(spans):
        if pos < offset:
            source.append((pos, offset-pos))
        pos = max(pos, offset+size)
    if pos < len(old):
        source.append((pos, len(old)-pos))
    pos = 0
    for offset, start, size in spans:
        if pos < start:
            target.append((-1, start-pos))
        target.append((offset, size))
        pos = start+size
    if pos < len(new):
        target.append((-1, len(new)-pos))
    return source, target


def compact_patch(old_path, target_path, patch, map_path):
    old, new = old_path.read_bytes(), target_path.read_bytes()
    source, target = range_plan(old, new)
    work = patch.parent
    with (work / "base").open("wb") as base, (work / "changes").open("wb") as changes:
        for offset, size in source:
            base.write(old[offset:offset+size])
        pos = 0
        for offset, size in target:
            if offset == -1:
                changes.write(new[pos:pos+size])
            pos += size
    make_patch(work / "base", work / "changes", patch, work / "restored")
    with (work / "restored").open("rb") as recovered:
        pos = 0
        for offset, size in target:
            block = recovered.read(size) if offset == -1 else old[offset:offset+size]
            if block != new[pos:pos+size]:
                raise ValueError("Differential range reconstruction failed")
            pos += size
        if pos != len(new) or recovered.read(1):
            raise ValueError("Differential range length mismatch")
    # Trusted recipe embedded in this particular Setup. No extra downloads.
    with map_path.open("w", encoding="ascii", newline="\r\n") as stream:
        for ranges in (source, target):
            for offset, size in ranges:
                stream.write(f"{offset},{size}\n")
            if ranges is source:
                stream.write("target\n")


def prepare(core, release, destination, maps=None):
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
        if maps:
            compact_patch(old, target, patch, work / "recipe")
        else:
            make_patch(old, target, patch, work / "restored.zip")
        if patch.stat().st_size >= core.stat().st_size:
            return {}
        patch_hash = digest(patch)
        base_hash = digest(old)
        if maps:
            (work / "recipe").replace(maps / f"core-{base_hash}.patch.map")
        patch.replace(destination / f"patch-{patch_hash}.bin")
        return {"base": base_hash, "patch": patch_hash, "target": digest(target)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("releases", type=Path)
    parser.add_argument("version")
    parser.add_argument("destination", type=Path)
    parser.add_argument("--maps", type=Path)
    args = parser.parse_args()
    if args.maps:
        args.maps.mkdir(exist_ok=True)
    releases, version = args.releases, args.version
    bases = [previous_release(releases, version)]
    if (releases / version / "hosted-core").is_dir():
        bases.append(releases / version)
    with ThreadPoolExecutor(max_workers=len(bases)) as pool:
        patches = pool.map(lambda base: prepare(args.archive, base, args.destination, args.maps), bases)
        print(json.dumps([p for p in patches if p]))
