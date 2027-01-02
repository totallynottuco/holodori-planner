"""Local Windows release coordinator. No writes to GitHub without --publish VERSION."""
import argparse
import difflib
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

from release_upload import (APP, MEDIA, FEED, digest, github, release, require,
                            retry, sync_assets, verify_asset, verify_download, verify_media)

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT.parent / "holodori-planner"
OUT = ROOT / "release"
PACKAGE = OUT / "local-setup"
PENDING = OUT / ".pending-release.json"
TOOLS = ROOT / ".test-tmp/windows-release"
ISCC = Path(os.getenv("PLANNER_ISCC", TOOLS / "compiler/ISCC.exe"))
WEBVIEW = Path(os.getenv("PLANNER_WEBVIEW", TOOLS / "webview/MicrosoftEdgeWebview2SetupX64.exe"))
VERSIONS = ("build-info.json", "package.json", "package-lock.json", "src-tauri/Cargo.toml",
            "src-tauri/Cargo.lock", "src-tauri/tauri.conf.json")
NOTES = "RELEASE_NOTES.md"
# The development workspace contains private assets and game captures. Only
# previously published paths and reviewed, explicit additions can cross over.
PUBLIC_ONLY = {".gitignore", "README.md", "BUILD.md"}
TOOLS_TO_SHIP = {"scripts/release_pipeline.py", "scripts/release_upload.py",
                 "scripts/test-release-pipeline.py", "docs/windows-release.md"}


def run(*args, capture=False, cwd=ROOT):
    p = subprocess.run(list(map(str, args)), cwd=cwd, check=True, stdout=subprocess.PIPE if capture else None)
    if capture:
        return p.stdout.decode("utf-8").strip()


def git(*args, cwd=None):
    return run("git", *args, cwd=cwd or PUBLIC, capture=True)


def network_git(*args):
    try:
        return git("-c", "http.version=HTTP/1.1", "-c", "credential.interactive=false", *args)
    except subprocess.CalledProcessError as error:
        raise OSError(f"Git {args[0]} failed with exit code {error.returncode}") from error


def check_checkout():
    expected = f"https://github.com/{APP}.git"
    require(git("branch","--show-current")=="main" and git("rev-parse","--abbrev-ref","@{u}")=="origin/main",
            "Use main tracking origin/main")
    require(git("remote","get-url","origin")==expected and
            git("remote","get-url","--push","--all","origin")==expected, "Unexpected public repository")


def ps(script, *args):
    run("pwsh", "-NoProfile", "-NonInteractive", "-File", ROOT/"scripts"/(script+".ps1"), *args)


def semver(version):
    require(re.fullmatch(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)", version),
            "Use major.minor.patch")
    return tuple(map(int, version.split(".")))


def metadata(path, data, previous, version, build):
    """Replace only this app's version. Other crates can share the old number."""
    if path == "build-info.json":
        info = json.loads(data)
        require(info in (previous, {"version": version, "build": build}), "Build metadata changed")
        return json.dumps({"version":version, "build":build}, indent=2).encode()+b"\n"
    if path.startswith("src-tauri/Cargo"):
        prefix = rb'(^name = "holodori-desktop"\r?\nversion = ")'
    else:
        prefix = rb'(^\s*"name": "holodori-desktop",\r?\n\s*"version": ")'
        if path.endswith("tauri.conf.json"):
            prefix = rb'(^\s*"version": ")'
    updated, count = re.subn(prefix+rb'([0-9.]+)"', lambda m: m[1]+version.encode()+b'"'
        if m[2].decode() in (previous["version"], version) else m[0], data, flags=re.M)
    require(count == (2 if path == "package-lock.json" else 1), f"Unexpected version fields in {path}")
    for match in re.finditer(prefix+rb'([0-9.]+)"', updated, flags=re.M):
        require(match[2].decode() == version, f"Version mismatch in {path}")
    return updated


def atomic(path, data):
    if path.exists() and path.read_bytes() == data:
        return
    temp = path.with_name(path.name+".release-tmp")
    with temp.open("wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    temp.replace(path)


def source_paths(additions):
    tracked = set(git("ls-files").splitlines()) - PUBLIC_ONLY
    for name in additions:
        require(name == "source/hololive/vendor/shared/song-singers.ts" or
                re.fullmatch(r"(scripts|source/captured-holodori|src-tauri/src|docs)/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(js|mjs|ts|css|rs|md|py|ps1|iss)", name),
                f"Expected a public code file, got {name}")
    paths = sorted(tracked | TOOLS_TO_SHIP | set(additions))
    for name in paths:
        path = ROOT/name
        require(path.is_file() and path.resolve().is_relative_to(ROOT) and
                (PUBLIC/name).resolve().is_relative_to(PUBLIC), f"Review missing or linked path {name}")
    return paths


def source_files(job):
    files = {}
    for name in source_paths(job["include"]):
        data = (ROOT/name).read_bytes().replace(b"\r\n", b"\n")
        if name in VERSIONS:
            data = metadata(name, data, job["previous"], job["version"], job["build"])
        if name == NOTES:
            data = job["notes"].encode()
        require(b"\0" not in data and len(data)<2_000_000, f"Unexpected binary or large file {name}")
        files[name] = data
    return files


def checksums(files):
    return {name:hashlib.sha256(data).hexdigest() for name,data in files.items()}


def changed(files):
    return [name for name,data in files.items() if not (PUBLIC/name).exists()
            or data != (PUBLIC/name).read_bytes().replace(b"\r\n", b"\n")]


def sync_source(job, files):
    """Make one local release commit on main. Recover even after a partial copy."""
    before = job["base"]
    head = git("rev-parse", "HEAD")
    paths = job["changed"]
    dirty = set(git("diff", "--name-only", "HEAD").splitlines())
    dirty.update(git("ls-files", "--others", "--exclude-standard").splitlines())
    require(dirty <= set(paths), "Unexpected changes in the public checkout")
    if head == before:
        for name in paths:
            target = PUBLIC/name
            target.parent.mkdir(parents=True, exist_ok=True)
            data = files[name]
            previous = target.read_bytes() if target.exists() else b""
            require(hashlib.sha256(previous).hexdigest()==job["original"][name] or
                    previous.replace(b"\r\n", b"\n")==data, f"Unexpected public edits: {name}")
            # Preserve historical mixed line endings in the build script.
            if b"\r\n" in previous:
                old, new = previous.splitlines(True), data.splitlines(True)
                lines = [line.replace(b"\r\n", b"\n") for line in old]
                data = b"".join(b"".join(old[i:j] if op=="equal" else new[k:l])
                    for op,i,j,k,l in difflib.SequenceMatcher(None, lines, new, autojunk=False).get_opcodes())
            atomic(target, data)
        mixed = "scripts/build-captured-holodori.mjs"
        git("-c", "core.safecrlf=false", "add", "--", *[p for p in paths if p != mixed])
        if mixed in paths:
            git("-c", "core.autocrlf=false", "add", "--", mixed)
        git("-c", "core.whitespace=cr-at-eol", "diff", "--cached", "--check")
        require(set(git("diff", "--cached", "--name-only").splitlines()) == set(paths), "Unexpected staged paths")
        added = git("diff", "--cached", "-U0")
        require(not re.search(r"^\+.*(?:[A-Z]:[\\/]Users[\\/]|gh[pousr]_[A-Za-z0-9]{20}|"
                              r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----)", added, re.I|re.M),
                "Review added lines for private information")
        git("commit", "-m", "Release Hololive Dreams Planner v"+job["version"])
        head = git("rev-parse", "HEAD")
    require(git("rev-parse", "HEAD^") == before and not changed(files) and not git("status","--porcelain"),
            "Public checkout differs from the approved source snapshot")
    return head


def setup_name(version):
    return f"Hololive-Dreams-Planner-{version}-Windows-x64-Setup.exe"


def verify_base(version):
    folder = OUT/version/"hosted-core"
    parts = sorted(folder.glob("core-*.bin"))
    require(parts, f"Missing local patch base {version}")
    hasher = hashlib.sha256()
    for part in parts:
        hasher.update(part.read_bytes())
    for i,part in enumerate(parts):
        require(part.name==f"core-{hasher.hexdigest()}-{i:03d}.bin", "Invalid archived core")


def remote_ref(ref):
    value = network_git("ls-remote","origin",ref)
    return value.split()[0] if value else None


def remote_main():
    return remote_ref("refs/heads/main")


def push_main(job):
    # Check first, including on retry if the previous push lost its reply.
    head = remote_main()
    if head == job["base"]:
        require(git("rev-parse","HEAD")==job["commit"], "Local main moved during upload")
        network_git("push","origin","main:refs/heads/main")
        head = remote_main()
    require(head==job["commit"], "Unexpected remote changes. No force push attempted.")


def preflight(include, remote=False):
    check_checkout()
    require(not git("status","--porcelain"), "Public checkout must be clean")
    git("var","GIT_AUTHOR_IDENT")
    git("var","GIT_COMMITTER_IDENT")
    for command in ["git","gh","cargo","python","pwsh","npm.cmd","node"]:
        require(shutil.which(command), f"Missing {command}")
    require(ISCC.is_file() and WEBVIEW.is_file(), "Set PLANNER_ISCC and PLANNER_WEBVIEW to the local release tools")
    info = json.loads((ROOT/"build-info.json").read_text())
    version = info["version"]
    semver(version)
    require(json.loads((PUBLIC/"build-info.json").read_text()) == info, "Version or build differs from main")
    head = git("rev-parse","HEAD")
    require(head == git("rev-parse","origin/main"), "Local main and origin/main differ")
    files = source_files(dict(previous=info, **info, include=include, notes=(ROOT/NOTES).read_text(encoding="utf8")))
    verify_base(version)
    print(f"Current v{version} build {info['build']}. Public file changes: {', '.join(changed(files)) or 'none'}")
    if remote:
        require(head == retry(remote_main,"Remote main"), "Remote main has changed")
        for repo in (APP,MEDIA):
            permission = retry(lambda: github("repo","view",repo,"--json","viewerPermission",
                                              "--jq",".viewerPermission").strip(), "Check release access")
            require(permission in ("WRITE","MAINTAIN","ADMIN"), f"Missing GitHub write access to {repo}")
        live = release(APP)
        require(live["tagName"] == "v"+version and len(live["assets"]) == 1 and
                retry(lambda:remote_ref("refs/tags/v"+version),"Release tag")==head, "Unexpected live version")
        setup = OUT/version/setup_name(version)
        verify_asset(live["assets"][0], setup.name, setup.stat().st_size, digest(setup))
        verify_download(APP, live["tagName"], setup, full=True)
        verify_media(PACKAGE/"payload")
        feed = {a["name"]:a for a in release(MEDIA,"packs")["assets"]}
        for p in (OUT/version/"hosted-core").glob("core-*.bin"):
            verify_asset(feed.get(p.name),p.name,p.stat().st_size,digest(p))
    return info, head


def build_setup():
    run(sys.executable,"-B","scripts/test-release-pipeline.py")
    run("npm.cmd","run","typecheck")
    run("npm.cmd","test","--","--maxWorkers=4")
    run("npm.cmd","run","desktop:build","--","--no-bundle")
    run("node","scripts/verify-captured-base.mjs")
    run("node","scripts/smoke-native.mjs")
    run("cargo","test","--offline","--manifest-path","src-tauri/Cargo.toml","--jobs","3","--quiet")
    run(sys.executable,"-B","scripts/test-setup-transfers.py",ISCC)
    ps("build-windows-setup","-Compiler",ISCC,"-WebView2Installer",WEBVIEW,
       "-PayloadUrl",FEED,"-ReuseMediaPacks")
    ps("package-holodori")
    ps("verify-holodori-package","-PackageOnly")
    verify_media(PACKAGE/"payload")


def package_files(version):
    setup = PACKAGE / "download" / setup_name(version)
    parts = sorted((PACKAGE / "hosted-core").glob("*.bin"))
    require(setup.is_file() and 0 < setup.stat().st_size <= 32*1024*1024, "Missing or oversized Setup")
    require(any(p.name.startswith("core-") for p in parts) and any(p.name.startswith("patch-") for p in parts),
            "Expected both a verified full core and a differential patch")
    require(all(re.fullmatch(r"(core-[a-f0-9]{64}-\d{3}|patch-[a-f0-9]{64})\.bin", p.name)
                for p in parts), "Unexpected hosted file")
    return setup, parts


def archive(job, setup, parts):
    # Hard links retain a patch base when local-setup is rotated, without
    # duplicating the app or any optional media.
    folder = OUT/job["version"]
    (folder/"hosted-core").mkdir(parents=True, exist_ok=True)
    rows = []
    for p in [setup]+parts:
        name = p.name if p==setup else "hosted-core/"+p.name
        dest = folder/name
        if not dest.exists():
            os.link(p,dest)
        require(digest(dest)==job["assets"][p.name], f"Archive conflict at {name}")
        rows.append(job["assets"][p.name]+"  "+name)
    atomic(folder/"SHA256SUMS.txt", ("\n".join(rows)+"\n").encode())
    atomic(folder/NOTES, job["notes"].encode())
    verify_base(job["version"])


def check_release(info, job, setup, draft):
    tag = "v"+job["version"]
    require(info["tagName"]==tag and info["isDraft"]==draft and not info["isPrerelease"]
            and info["targetCommitish"]==job["commit"], "Unexpected GitHub release target")
    require(info["body"].replace("\r","").strip()==job["notes"].strip(), "Release notes mismatch")
    require(len(info["assets"])==1, "The app release must have exactly one download")
    verify_asset(info["assets"][0],setup.name,setup.stat().st_size,job["assets"][setup.name])


def publish_draft(job, setup):
    version = job["version"]
    tag = "v"+version
    def get_or_create():
        try:
            return release(APP,tag)
        except ValueError as err:
            if "release not found" not in str(err).lower():
                raise
        github("release","create",tag,"-R",APP,"--draft","--target",job["commit"],
               "--title","Hololive Dreams Planner "+tag,"--notes-file",ROOT/NOTES)
        return release(APP,tag)

    current = retry(get_or_create, "Draft release")
    if current["isDraft"]:
        require(current["tagName"]==tag and current["targetCommitish"]==job["commit"] and not current["isPrerelease"]
                and current["body"].replace("\r","").strip()==job["notes"].strip(), "Unexpected draft")
        sync_assets(APP,tag,[setup])

    def finalize():
        current = release(APP,tag)
        if current["isDraft"]:
            check_release(current,job,setup,True)
            github("release","edit",tag,"-R",APP,"--draft=false","--latest")
            current = release(APP,tag)
        check_release(current,job,setup,False)
    retry(finalize, "Release confirmation")


def verify_live(job,setup):
    tag = "v"+job["version"]
    check_release(release(APP),job,setup,False)
    require(retry(lambda:remote_ref("refs/tags/"+tag),"Tag lookup")==job["commit"], "Wrong public tag")
    retry(lambda:network_git("fetch","origin","refs/heads/main:refs/remotes/origin/main",
                             f"refs/tags/{tag}:refs/tags/{tag}"),"Synchronize local refs")
    verify_download(APP,tag,setup,full=True)
    run("cargo","test","--offline","--manifest-path","src-tauri/Cargo.toml","--quiet",
        "checks_and_verifies_the_live_setup_download","--","--ignored")


def save(job):
    atomic(PENDING,json.dumps(job,indent=2).encode())


def initiate(version, notes_path, include):
    previous, base = preflight(include, remote=True)
    require(semver(version) > semver(previous["version"]), "Choose a higher version")
    require(not (OUT/version).exists() and not retry(lambda:remote_ref("refs/tags/v"+version),"Tag lookup"),
            "Version already exists")
    notes = notes_path.read_text(encoding="utf-8-sig").strip()+"\n"
    require(notes.strip() and notes.strip()!=(PUBLIC/NOTES).read_text(encoding="utf8").strip(),
            "Supply new patch notes")
    job = dict(previous=previous,base=base,version=version,build=previous["build"]+1,
               notes=notes,include=include)
    files = source_files(job)
    job["source"] = checksums(files)
    job["changed"] = changed(files)
    job["original"] = {name:digest(PUBLIC/name) if (PUBLIC/name).exists() else hashlib.sha256(b"").hexdigest()
                       for name in job["changed"]}
    job["old_notes"] = digest(ROOT/NOTES)
    save(job)
    return job


def prepare_package(job, files, fresh):
    originals = {name:(ROOT/name).read_bytes() for name in (*VERSIONS,NOTES)}
    try:
        for name in originals:
            atomic(ROOT/name,files[name])
        build_setup()
        setup, parts = package_files(job["version"])
        require(checksums(source_files(job))==job["source"], "Source changed during build")
        job["assets"] = {p.name:digest(p) for p in [setup]+parts}
        save(job)
    except (Exception, KeyboardInterrupt):
        # No release commit or upload has occurred. A failed first build must
        # not leave a version bump blocking a code fix and a fresh preflight.
        if fresh and all((ROOT/name).read_bytes() in (data,files[name]) for name,data in originals.items()):
            for name,data in originals.items():
                atomic(ROOT/name,data)
            PENDING.unlink()
        raise


def publish(version, notes_path, include):
    fresh = not PENDING.exists()
    if not fresh:
        job = json.loads(PENDING.read_bytes())
        require(job["version"]==version, "A different release is pending")
        require(not include or job["include"]==include, "Pending release has different source files")
        if notes_path:
            require(notes_path.read_text(encoding="utf-8-sig").strip()==job["notes"].strip(), "Notes changed")
        print("Resuming v"+version)
    else:
        job = initiate(version, notes_path or ROOT/NOTES, include)
    check_checkout()
    files = source_files(job)
    require(checksums(files)==job["source"], "Source changed since this release started. Review the pending job.")
    require(digest(ROOT/NOTES) in (job["old_notes"],job["source"][NOTES]), "Local notes changed")
    if "assets" not in job:
        prepare_package(job, files, fresh)
    require(all((ROOT/name).read_bytes().replace(b"\r\n",b"\n")==files[name] for name in (*VERSIONS,NOTES)),
            "Build metadata or notes changed since packaging")
    setup, parts = package_files(version)
    require(job["assets"]=={p.name:digest(p) for p in [setup]+parts}, "Release files changed")
    require(checksums(source_files(job))==job["source"], "Source changed during build")
    if "commit" not in job:
        job["commit"] = sync_source(job, files)
        save(job)
    require(git("rev-parse","HEAD")==job["commit"] and not git("status","--porcelain"),
            "Release checkout changed")
    if not job.get("verified"):
        sync_assets(MEDIA,"packs",parts)
        for part in parts:
            verify_download(MEDIA,"packs",part)
        archive(job,setup,parts)
        retry(lambda:push_main(job),"Push main")
        publish_draft(job,setup)
        verify_live(job,setup)
        job["verified"] = True
        save(job)
    if not job.get("installed"):
        ps("deploy-installed")
        job["installed"] = True
        save(job)
    ps("clear-desktop-staging")
    PENDING.unlink()
    print(f"Verified https://github.com/{APP}/releases/tag/v{version} (build {job['build']})")


def main():
    parser = argparse.ArgumentParser(description=__doc__,allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="Local read-only preflight (default)")
    mode.add_argument("--remote", action="store_true", help="Also verify current public assets, read-only")
    mode.add_argument("--publish", metavar="VERSION", help="Start or resume an authorized live release")
    parser.add_argument("--notes", type=Path, help="Markdown for the new release")
    parser.add_argument("--include", action="append", default=[], help="Additional reviewed source file")
    args = parser.parse_args()
    if not args.publish:
        if PENDING.exists():
            job = json.loads(PENDING.read_bytes())
            print(f"Pending v{job['version']}, build {job['build']}. Resume with --publish {job['version']}")
            return
        preflight(args.include,args.remote)
        print("Preflight passed. No files or releases changed.")
        return
    import msvcrt
    semver(args.publish)
    with (OUT/".release.lock").open("a+b") as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        publish(args.publish,args.notes,args.include)


if __name__=="__main__":
    try:
        main()
    except (ValueError,OSError,subprocess.SubprocessError) as error:
        print(f"Stopped: {error}",file=sys.stderr)
        if PENDING.exists():
            print("Release checkpoint retained. Repeat the same command to resume.",file=sys.stderr)
        raise SystemExit(1)
