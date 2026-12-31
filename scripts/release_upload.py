"""GitHub release transfers. Only the publishing commands call write operations."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import time
import urllib.request

APP = "totallynottuco/holodori-planner"
MEDIA = "totallynottuco/hololive-dreams-planner-media"
FEED = f"https://github.com/{MEDIA}/releases/download/packs"
FIELDS = "assets,body,isDraft,isPrerelease,tagName,targetCommitish,url"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def github(*args):
    # Use the signed-in CLI. Keep the transport workaround local to this child.
    env = os.environ.copy()
    env["GODEBUG"] = ",".join(filter(None, [env.get("GODEBUG"), "http2client=0"]))
    env["GH_PROMPT_DISABLED"] = "1"
    process = subprocess.run(["gh", *map(str, args)], capture_output=True,
                             encoding="utf-8", errors="replace", timeout=240, env=env)
    if process.returncode:
        message = process.stderr.strip()
        if re.search(r'HTTP (401|403|404)|not logged|authentication required|release not found', message, re.I):
            raise ValueError(message)
        raise OSError(message or "GitHub CLI transfer failed")
    return process.stdout


def retry(action, description, attempts=5):
    for attempt in range(attempts):
        try:
            return action()
        except (OSError, subprocess.TimeoutExpired, http.client.IncompleteRead) as problem:
            if attempt == attempts-1:
                raise
            delay = 2**attempt
            print(f"{description} interrupted. Retrying in {delay}s ({str(problem)[:180]})", flush=True)
            time.sleep(delay)


def release(repo, tag=None):
    args = ["release", "view", *([tag] if tag else []), "-R", repo, "--json", FIELDS]
    return retry(lambda: json.loads(github(*args)), "Release lookup")


def verify_asset(asset, name, size, sha):
    require(asset and asset.get("name") == name and asset.get("state") == "uploaded"
            and asset.get("size") == size and asset.get("digest") == "sha256:"+sha,
            f"Missing or mismatched GitHub asset {name}. No existing file was overwritten.")


def sync_assets(repo, tag, paths):
    """Serial, resumable at file boundaries, including a lost HTTP response."""
    expected = {p.name: (p, p.stat().st_size, digest(p)) for p in paths}
    require(expected and len(expected) == len(paths), "Empty or duplicate upload list")

    def inventory():
        data = release(repo, tag)
        assets = {a["name"]: a for a in data["assets"]}
        if repo == APP:
            require(data["isDraft"] and not (assets.keys()-expected.keys()),
                    "Expected a draft with only the versioned Windows Setup")
        return assets

    assets = inventory()
    # Stop before sending anything if a later file already conflicts.
    for name, (_, size, sha) in expected.items():
        if name in assets and assets[name].get("state")=="uploaded":
            verify_asset(assets[name], name, size, sha)
    for name, (path, size, sha) in expected.items():
        def send():
            nonlocal assets
            if assets is None:
                assets = inventory()
            existing = assets.get(name)
            if existing and existing.get("state") == "uploaded":
                verify_asset(existing, name, size, sha)
                return
            # After an interrupted write, rescan before every retry. A 502 can
            # leave an empty starter. Delete only that exact placeholder by ID.
            assets = None
            if existing:
                require(existing.get("state") == "starter" and existing.get("size") == 0
                        and not existing.get("digest"), f"Unexpected partial asset {name}")
                # gh's id is a GraphQL node ID. REST uses the numeric ID from apiUrl.
                match = re.fullmatch(r"https://api\.github\.com/repos/"+re.escape(repo)+
                                     r"/releases/assets/([0-9]+)", existing.get("apiUrl", ""))
                require(match, "Unexpected GitHub asset URL")
                endpoint = f"repos/{repo}/releases/assets/{match[1]}"
                current = json.loads(github("api", endpoint))
                if current["state"] != "starter":
                    raise OSError("Upload state changed")
                require(current["name"] == name and current["size"] == 0 and not current.get("digest"),
                        "Refusing to replace a nonempty release asset")
                github("api", "--method", "DELETE", endpoint)
            github("release", "upload", tag, "-R", repo, path)

        retry(send, name)
        print(f"Checked {name}", flush=True)
    assets = inventory()
    for name, (_, size, sha) in expected.items():
        verify_asset(assets.get(name), name, size, sha)


def verify_download(repo, tag, path, full=False):
    """Check download without credentials. Also verify the complete public Setup."""
    url = f"https://github.com/{repo}/releases/download/{tag}/{path.name}"
    def check():
        request = urllib.request.Request(url, headers={} if full else {"Range": "bytes=0-2047"})
        with urllib.request.urlopen(request, timeout=45) as response:
            size = int(response.headers.get("Content-Range", response.headers.get("Content-Length", "-1")).split("/")[-1])
            require(size == path.stat().st_size, f"Wrong public length for {path.name}")
            with path.open("rb") as f:
                limit = size if full else 2048
                block = response.read(limit)
                if len(block) != min(size,limit):
                    raise OSError("Incomplete public download")
                require(block == f.read(limit), f"Public download mismatch for {path.name}")
    retry(check, path.name)
    return url


def verify_media(payload):
    manifest = json.loads((payload/"media-packs.json").read_text())
    require(manifest["baseUrl"] == FEED, "Unexpected media feed")
    live = {a["name"]: a for a in release(MEDIA, "packs")["assets"]}
    count = 0
    require({p["id"] for p in manifest["packs"]} == {"animations","charts","outfits","music"},
            "Unexpected media manifest")
    for pack in manifest["packs"]:
        for part in pack["parts"]:
            name = f"{pack['id']}-{pack['sha256']}-{part['suffix']}.bin"
            verify_asset(live.get(name), name, part["size"], part["sha256"])
            count += 1
    # WebView2 is in the hosted index but is not an optional media choice.
    runtime, = payload.glob("WebView2RuntimeInstaller-*.exe")
    require(runtime.stem == "WebView2RuntimeInstaller-"+digest(runtime), "WebView2 archive changed")
    with runtime.open("rb") as stream:
        i = 0
        while block := stream.read(24*1024*1024):
            name = f"{runtime.stem}-{i:03d}.bin"
            verify_asset(live.get(name), name, len(block), hashlib.sha256(block).hexdigest())
            i += 1
    print(f"Verified {count} hosted media parts and {i} WebView2 parts")
