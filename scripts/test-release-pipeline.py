"""Offline tests. Only loopback requests and temporary release fixtures."""
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.request
import zipfile

import release_pipeline as pipeline
import release_upload as transfer


def asset(name, data):
    return dict(name=name, size=len(data), digest="sha256:"+hashlib.sha256(data).hexdigest(), state="uploaded")


class UploadTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.files = [Path(directory.name)/f"part-{i}.bin" for i in range(3)]
        for i,path in enumerate(self.files):
            path.write_bytes(bytes([i])*2048)
        self.posts, self.remote = [], {}
        self.interrupt = True
        state = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                name = self.path[1:]
                body = self.rfile.read(int(self.headers["Content-Length"]))
                state.posts.append(name)
                if name in state.remote:
                    self.send_error(409)
                    return
                if name==state.files[1].name and state.interrupt:
                    self.send_error(502)
                    return
                state.remote[name] = asset(name,body)
                if name==state.files[-1].name:
                    self.connection.close()  # transfer succeeded but the client lost its reply
                    return
                self.send_response(201)
                self.end_headers()

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1",0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever,daemon=True).start()
        self.url = f"http://127.0.0.1:{server.server_port}/"

    def cli(self,*args):
        if args[:2]==("release","view"):
            return json.dumps(dict(assets=list(self.remote.values()), isDraft=True))
        if args[:2]==("release","upload"):
            self.assertEqual(len(args),6)
            path = args[-1]
            with urllib.request.urlopen(self.url+path.name,data=path.read_bytes(),timeout=3):
                return ""
        self.fail(f"Unexpected operation {args}")

    def test_retry_resume_and_lost_reply(self):
        with patch.object(transfer,"github",self.cli),patch.object(transfer.time,"sleep") as delay:
            with self.assertRaises(OSError):
                transfer.sync_assets(transfer.MEDIA,"packs",self.files)
            self.assertEqual([call.args[0] for call in delay.call_args_list],[1,2,4,8])
            self.interrupt = False
            transfer.sync_assets(transfer.MEDIA,"packs",self.files)
            self.assertEqual(self.posts,[self.files[0].name]+[self.files[1].name]*6+[self.files[2].name])
            self.assertEqual(len(self.remote),3)

    def test_conflict_and_extra_download_fail_closed(self):
        path = self.files[-1]
        self.remote[path.name] = asset(path.name,b"x"*2048)
        with patch.object(transfer,"github",self.cli):
            with self.assertRaisesRegex(ValueError,"mismatched"):
                transfer.sync_assets(transfer.MEDIA,"packs",self.files)
            with self.assertRaisesRegex(ValueError,"draft"):
                transfer.sync_assets(transfer.APP,"v0",[self.files[1]])
        self.assertEqual(self.posts,[])

    def test_only_an_empty_starter_can_be_cleared(self):
        path = self.files[0]
        endpoint = f"repos/{transfer.MEDIA}/releases/assets/42"
        self.remote[path.name] = dict(name=path.name,state="starter",size=0,digest=None,
                                      apiUrl="https://api.github.com/"+endpoint)

        def mock(*args):
            if args==("api",endpoint):
                return json.dumps(self.remote[path.name])
            if args==("api","--method","DELETE",endpoint):
                self.remote.pop(path.name)
                return ""
            return self.cli(*args)
        with patch.object(transfer,"github",mock):
            transfer.sync_assets(transfer.MEDIA,"packs",[path])
        self.assertEqual(self.posts,[path.name])

    def test_cli_options_are_scoped(self):
        with patch.object(transfer.subprocess,"run") as run:
            run.return_value = subprocess.CompletedProcess([],0,"","")
            transfer.github("release","view")
            self.assertTrue(run.call_args.kwargs["env"]["GODEBUG"].endswith("http2client=0"))


class PipelineTests(unittest.TestCase):
    def test_metadata_in_memory(self):
        info = json.loads((pipeline.ROOT/"build-info.json").read_bytes())
        for name in pipeline.VERSIONS:
            data = (pipeline.ROOT/name).read_bytes()
            self.assertEqual(data.replace(b"\r\n",b"\n"),
                pipeline.metadata(name,data,info,info["version"],info["build"]).replace(b"\r\n",b"\n"))
        old = {"version":"0.0.1","build":1}
        lock = b'name = "dependency"\nversion = "0.0.1"\nname = "holodori-desktop"\nversion = "0.0.1"\n'
        changed = pipeline.metadata("src-tauri/Cargo.lock",lock,old,"0.0.2",2)
        self.assertEqual(changed, lock.replace(b'"holodori-desktop"\nversion = "0.0.1"',b'"holodori-desktop"\nversion = "0.0.2"'))
        self.assertEqual(changed,pipeline.metadata("src-tauri/Cargo.lock",changed,old,"0.0.2",2))

    def test_default_cannot_publish(self):
        with patch.object(pipeline,"publish") as publish, patch.object(pipeline,"preflight") as check, \
                patch.object(pipeline,"PENDING") as pending:
            pending.exists.return_value = False
            for args in [[],["--check"],["--remote"]]:
                with patch.object(pipeline.sys,"argv",["release"]+args):
                    pipeline.main()
            publish.assert_not_called()
            self.assertEqual(check.call_count,3)

    def test_lost_push_reply_and_divergent_remote(self):
        job = dict(base="before",commit="after")
        with patch.object(pipeline,"remote_main",side_effect=["before","after","other"]), \
                patch.object(pipeline,"git",return_value="after"), \
                patch.object(pipeline,"network_git",side_effect=OSError("lost reply")) as request, \
                patch.object(transfer.time,"sleep"):
            pipeline.retry(lambda:pipeline.push_main(job),"Mock push")
            with self.assertRaisesRegex(ValueError,"Unexpected remote"):
                pipeline.push_main(job)
            request.assert_called_once_with("push","origin","main:refs/heads/main")

    def test_draft_and_publication_recover_lost_replies(self):
        with tempfile.TemporaryDirectory() as folder:
            setup = Path(folder)/pipeline.setup_name("0.0.2")
            setup.write_bytes(b"test Setup")
            job = dict(version="0.0.2",commit="abc",notes="release\n",assets={setup.name:transfer.digest(setup)})
            current = {}
            calls = []
            def mock(*args):
                operation = args[1]
                if operation=="view":
                    if not current:
                        raise ValueError("release not found")
                    return json.dumps(current)
                calls.append(operation)
                if operation=="create":
                    self.assertIn("--draft",args)
                    current.update(isDraft=True,isPrerelease=False,tagName="v0.0.2",
                                   targetCommitish="abc",body="release\r\n",assets=[])
                elif operation=="upload":
                    self.assertTrue(current["isDraft"])
                    current["assets"].append(asset(setup.name,setup.read_bytes()))
                elif operation=="edit":
                    self.assertIn("--draft=false",args)
                    self.assertEqual(len(current["assets"]),1)
                    current["isDraft"]=False
                else:
                    self.fail(f"Unexpected operation {args}")
                raise OSError("lost reply")
            with patch.object(pipeline,"github",mock),patch.object(transfer,"github",mock), \
                    patch.object(transfer.time,"sleep"):
                pipeline.publish_draft(job,setup)
                pipeline.publish_draft(job,setup)
                self.assertEqual(calls,["create","upload","edit"])
                current["targetCommitish"]="wrong"
                with self.assertRaisesRegex(ValueError,"release target"):
                    pipeline.publish_draft(job,setup)

    def test_reject_unreviewed_paths(self):
        with patch.object(pipeline,"git",return_value=""):
            for name in ["../secrets.env","profiles/main.json","scripts/../keys.py","source/game.bin",
                         "source/hololive/vendor/shared/unreviewed.ts","source/hololive/vendor/shared/song-singers.json"]:
                with self.assertRaisesRegex(ValueError,"public code file"):
                    pipeline.source_paths([name])

    def test_explicit_singer_rules(self):
        name = "source/hololive/vendor/shared/song-singers.ts"
        with patch.object(pipeline,"git",return_value=""):
            self.assertNotIn(name,pipeline.source_paths([]))
            self.assertIn(name,pipeline.source_paths([name]))

    def test_first_build_failure_restores_version_files_and_notes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.multiple(pipeline,ROOT=root,PENDING=root/"job"), \
                    patch.object(pipeline,"build_setup",side_effect=OSError("failed build")):
                files = {name:b"staged" for name in (*pipeline.VERSIONS,pipeline.NOTES)}
                for name in files:
                    (root/name).parent.mkdir(exist_ok=True,parents=True)
                    (root/name).write_bytes(b"original\r\n")
                pipeline.save({})
                with self.assertRaisesRegex(OSError,"failed build"):
                    pipeline.prepare_package({},files,True)
                self.assertFalse(pipeline.PENDING.exists())
                for name in files:
                    self.assertEqual((root/name).read_bytes(),b"original\r\n")

    def test_release_checkpoint_survives_interruption(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            out = root/"release"
            out.mkdir()
            package = out/"local-setup"
            setup = package/"download"/pipeline.setup_name("0.0.2")
            setup.parent.mkdir(parents=True)
            setup.write_bytes(b"test Setup")
            parts = package/"hosted-core"
            parts.mkdir()
            for name in ["core-"+"a"*64+"-000.bin","patch-"+"b"*64+".bin"]:
                (parts/name).write_bytes(name.encode())
            files = {name:b"fixture" for name in (*pipeline.VERSIONS,pipeline.NOTES)}
            for name,data in files.items():
                (root/name).parent.mkdir(exist_ok=True,parents=True)
                (root/name).write_bytes(data)
            job = dict(version="0.0.2",build=2,source=pipeline.checksums(files),old_notes=transfer.digest(root/pipeline.NOTES),
                       base="old",notes="fixture",include=[])
            calls = []
            def git(*args):
                if args[0]=="branch": return "main"
                if args[-1]=="@{u}": return "origin/main"
                if args[0]=="remote": return f"https://github.com/{transfer.APP}.git"
                if args[0]=="status": return ""
                if args[0]=="rev-parse": return "new"
                self.fail(f"Unexpected Git call {args}")
            def stage(name):
                def mock(*args,**kwargs):
                    calls.append(name)
                    if name=="upload" and calls.count(name)==1:
                        raise OSError("simulated interruption")
                    return "new"
                return mock
            replacements = dict(ROOT=root, OUT=out, PACKAGE=package, PENDING=out/"job",git=git,
                source_files=lambda job:files, build_setup=stage("build"),sync_source=stage("commit"),
                sync_assets=stage("upload"),verify_download=stage("download"),archive=stage("archive"),
                publish_draft=stage("publish"),verify_live=stage("verify"),remote_main=lambda:"new",
                ps=lambda name:calls.append(name))
            with patch.multiple(pipeline,**replacements):
                pipeline.save(job)
                with self.assertRaises(OSError):
                    pipeline.publish("0.0.2",None,[])
                self.assertNotIn("publish",calls)
                with self.assertRaisesRegex(ValueError,"different release"):
                    pipeline.publish("0.0.3",None,[])
                pipeline.publish("0.0.2",None,[])
                self.assertFalse(pipeline.PENDING.exists())
                self.assertEqual(calls,["build","commit","upload","upload","download","download",
                    "archive","publish","verify","deploy-installed","clear-desktop-staging"])


def rehearse_staging(mirror):
    """Prove the sync is safe to retry, stopping at the commit boundary."""
    info = json.loads((pipeline.ROOT/"build-info.json").read_bytes())
    job = dict(previous=info,**info,include=[],notes=(pipeline.ROOT/pipeline.NOTES).read_text(encoding="utf8"))
    subprocess.run(["git","clone","-q","--no-hardlinks",str(pipeline.PUBLIC),str(mirror)],check=True)
    git = pipeline.git
    class ReadyToCommit(Exception):
        pass
    def stage_only(*args):
        if args[0]=="commit":
            raise ReadyToCommit()
        if args[0] in ("push","pull","fetch"):
            raise AssertionError("Unexpected remote operation")
        return git(*args,cwd=mirror)
    with patch.multiple(pipeline,PUBLIC=mirror,git=stage_only):
        job["base"] = stage_only("rev-parse","HEAD")
        files = pipeline.source_files(job)
        job["changed"] = pipeline.changed(files)
        if not job["changed"]:
            print("Public source already current.")
            return
        job["original"] = {k:transfer.digest(mirror/k) if (mirror/k).exists() else hashlib.sha256(b"").hexdigest()
                           for k in job["changed"]}
        for _ in range(2):
            try:
                pipeline.sync_source(job,files)
            except ReadyToCommit:
                transfer.require(not pipeline.changed(files) and stage_only("rev-parse","HEAD")==job["base"],
                                 "Staged source differs from preview")
            else:
                raise AssertionError("Did not reach commit boundary")
        print(f"Passed public staging and retry for {len(job['changed'])} files without committing.")


def rehearse_package():
    """Replay the latest release with the real compiler in a disposable tree."""
    root = pipeline.ROOT
    version = json.loads((root/"build-info.json").read_bytes())["version"]
    previous = max((p.name for p in pipeline.OUT.glob("*.*.*") if p.name.count(".")==2 and
                    all(n.isdigit() for n in p.name.split(".")) and
                    pipeline.semver(p.name)<pipeline.semver(version) and (p/"hosted-core").is_dir()),
                   key=pipeline.semver)
    pipeline.verify_base(previous)
    pipeline.verify_base(version)
    with tempfile.TemporaryDirectory(dir=root/".test-tmp",prefix="release-rehearsal-") as folder:
        work = Path(folder)
        rehearse_staging(work/"mirror")
        def stage(path, link=False):
            dest = work/path.relative_to(root)
            dest.parent.mkdir(parents=True, exist_ok=True)
            if link:
                os.link(path, dest)
            else:
                shutil.copyfile(path, dest)

        for name in ["build-info.json","src-tauri/icons/icon.ico","README.md","THIRD_PARTY.md",
                     "source/hololive/vendor/data/progression.json","release/local-setup/SHA256SUMS.txt",
                     "release/local-setup/payload/media-packs.json"]:
            stage(root/name)
        for name in ["build-windows-setup.ps1","package-holodori.ps1","verify-holodori-package.ps1",
                     "prepare-core-patch.py","chunk-media-feed.mjs","media-feed-partitions.json","holodori-setup.iss"]:
            stage(root/"scripts"/name)
        for path in (root/"licenses").glob("*.txt"):
            stage(path)
        # Only hard-link immutable inputs. Manifest and all outputs are private copies.
        for path in (pipeline.PACKAGE/"payload").glob("*.zip"):
            stage(path,True)
        for path in (pipeline.OUT/previous/"hosted-core").glob("core-*.bin"):
            stage(path,True)
        for name in ["hololive-dist/assets/outfits","hololive-dist/assets/chart-artwork",
                     "hololive-dist/assets/team-optimizer/soundtracks","hololive-assets/animations"]:
            for path in (root/name).rglob("*"):
                if path.is_file():
                    stage(path,True)
        core = work/"core.zip"
        with core.open("wb") as output:
            for part in sorted((pipeline.OUT/version/"hosted-core").glob("core-*.bin")):
                with part.open("rb") as stream:
                    shutil.copyfileobj(stream,output)
        with zipfile.ZipFile(core) as archive:
            archive.extract("holodori-desktop.exe",work/"src-tauri/target/release")
            archive.extract("capture/holodori-account-reader.dll",work/"src-tauri/resources")
        with patch.multiple(pipeline, ROOT=work, OUT=work/"release", PACKAGE=work/"release/local-setup"):
            pipeline.ps("build-windows-setup","-Compiler",pipeline.ISCC,"-WebView2Installer",pipeline.WEBVIEW,
                        "-PayloadUrl",transfer.FEED,"-ReuseMediaPacks")
            pipeline.ps("package-holodori")
            pipeline.ps("verify-holodori-package","-PackageOnly")
            setup, parts = pipeline.package_files(version)
            print(f"Rehearsal {previous} to {version}: {setup.stat().st_size:,}-byte Setup, "
                  f"{len(parts)} hosted files. Temporary outputs will be removed.")


if __name__ == "__main__" and sys.argv[1:]==["--rehearse"]:
    rehearse_package()
elif __name__ == "__main__":
    unittest.main(verbosity=2,buffer=True)
