"""Exercise the real Inno download/extraction code against an isolated loopback feed."""

from functools import partial
from hashlib import sha256
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import random
import subprocess
import sys
import tempfile
import threading
import zipfile


def archive(files):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as zipped:
        for name, data in files.items():
            zipped.writestr(name, data)
    return output.getvalue()


def test(root, work, compiler):
    feed = work / "hosted-core"
    feed.mkdir()
    previous = work / "1.0.0" / "hosted-core"
    previous.mkdir(parents=True)
    exe = "holodori-desktop.exe"
    old = random.Random(71).randbytes(2 * 1024 * 1024)
    files = {exe: old[:919] + b"update" + old[925:], "capture/holodori-account-reader.dll": b"companion"}
    prior = archive({exe: old})
    (previous / f"core-{sha256(prior).hexdigest()}-000.bin").write_bytes(prior)
    core = archive(files)
    core_hash = sha256(core).hexdigest()
    core_name = f"core-{core_hash}-000.bin"
    (feed / core_name).write_bytes(core)
    reissued = work / "1.0.1" / "hosted-core"
    reissued.mkdir(parents=True)
    first_issue = old[:-7] + b"first!!"
    first_zip = archive({exe: first_issue})
    (reissued / f"core-{sha256(first_zip).hexdigest()}-000.bin").write_bytes(first_zip)
    patches = json.loads(subprocess.check_output([
        sys.executable, str(root / "scripts/prepare-core-patch.py"), str(feed / core_name),
        str(work), "1.0.1", str(feed)
    ]))
    exercise(root, work, compiler, files, old, core, feed, core_name, patches, first_issue)


def exercise(root, work, compiler, files, old, core, feed, core_name, patches, first_issue):
    exe = "holodori-desktop.exe"
    reader = "capture/holodori-account-reader.dll"
    core_hash = sha256(core).hexdigest()
    by_base = {p['base']: f"patch-{p['patch']}.bin" for p in patches}
    patch_name = by_base[sha256(old).hexdigest()]
    requests = []

    class Feed(SimpleHTTPRequestHandler):
        def do_GET(self):
            requests.append(self.path.lstrip("/"))
            super().do_GET()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Feed, directory=feed))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        definitions = dict(CoreHash=core_hash, InstalledCoreIndex=work/"installed.txt",
                           HostedPayloadIndex=work/"index.txt", PatchedCoreHash=patches[0]["target"],
                           PayloadUrl=f"http://127.0.0.1:{server.server_port}", MediaManifest=work/"media-packs.json",
                           WebView2Hash="0"*64)
        for pack in ["Outfits", "Animations", "Music", "Charts"]:
            definitions[pack+"Hash"] = "0"*64
        (work/"installed.txt").write_text("".join(f"{k}|{sha256(v).hexdigest()}\n" for k,v in files.items()))
        (work/"index.txt").write_text(f"core.zip|{core_name}|{core_hash}\n" + "".join(
            f"core-{p['base']}.patch|{by_base[p['base']]}|{p['patch']}\n" for p in patches))
        (work/"media-packs.json").write_text('{"schema":1,"packs":[]}')
        metadata = work/"payload.iss"
        metadata.write_text("".join(f'#define {k} "{v}"\n' for k,v in definitions.items()) +
                            f"#define CoreBytes {len(core)}\n" +
                            "".join(f"#define {p}Bytes 1\n" for p in ["Outfits","Animations","Music","Charts"]))
        # Isolate OS integration. The production core selection, Downloads wizard,
        # hash checks, Windows patch application and archive extraction are exercised intact.
        script = (root/"scripts/holodori-setup.iss").read_text(encoding="utf-8")
        script = script.replace("[Setup]", "[Setup]\nCreateUninstallRegKey=no\nUsePreviousAppDir=no")
        start = script.index("[Icons]")
        script = script[:start] + script[script.index("[UninstallDelete]", start):]
        start = script.index("[Run]")
        script = script[:start] + script[script.index("[Code]", start):]
        script = script.replace("if NeedsWebView2 then QueuePayload", "if False then QueuePayload")
        iss = work/"test.iss"
        iss.write_text(script, encoding="utf-8-sig")
        subprocess.run([compiler, "/Q", f"/O{work}", f"/DProjectRoot={root}", "/DAppVersion=1.0.1",
                        f"/DPayloadMetadata={metadata}", "/DPlannerAppId=PlannerTransferTest", str(iss)], check=True)
        installer = next(work.glob("*Setup.exe"))
        installed = work/"app"

        def run(label, expected):
            requests.clear()
            subprocess.run([str(installer), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART",
                            f"/DIR={installed}", "/TYPE=core", f"/LOG={work / 'install.log'}"], check=True, timeout=90)
            assert requests == expected, (label, requests, expected)
            for name, data in files.items():
                assert (installed/name).read_bytes() == data, (label, name)
            print(f"PASS {label}: {len(requests)} payload requests")

        run("fresh installation", [core_name])
        run("identical installed core", [])
        (installed/exe).write_bytes(old)
        (installed/reader).unlink()
        run("previous executable plus missing companion", [patch_name])
        (installed/exe).write_bytes(first_issue)
        run("same-version reissue", [by_base[sha256(first_issue).hexdigest()]])
        (installed/exe).write_bytes(b"unrecognized version")
        run("unknown or damaged executable", [core_name])
        (installed/reader).write_bytes(b"damaged")
        run("repair of same-version companion", [core_name])
        (feed/patch_name).unlink()
        (installed/exe).write_bytes(old)
        run("unavailable patch falls back to full core", [patch_name, core_name])
        (work/"payload").mkdir()
        (work/"payload"/"core.zip").write_bytes(core)
        (installed/exe).write_bytes(old)
        run("offline core beside Setup", [])
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    project = Path(__file__).resolve().parents[1]
    with tempfile.TemporaryDirectory(dir=project/".test-tmp") as folder:
        test(project, Path(folder), sys.argv[1])
