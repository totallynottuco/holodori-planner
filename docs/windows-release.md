# Windows release workflow

Run from the private Windows build workspace. Its sibling checkout named
`holodori-planner` tracks the public repository on main. Keep it clean. Use GitHub
tags to identify releases. The Git author is configured locally for this checkout.

## Check without releasing

```powershell
npm run release
npm run release -- --remote
npm run test:release
```

The first check reads local configuration and archives. The second also checks
GitHub permissions, the release tag, the public Setup download and hosted hashes.
Neither changes versions,
creates commits, uploads files or publishes. Tests use disposable fixtures.

For a full packaging rehearsal, run `npm run test:release -- --rehearse`.
This stages the source twice in a temporary local clone, stops before committing,
rebuilds the current installer from archived binaries and verifies the package.
It uses hard links to reuse existing media and removes the temporary tree on exit.

Run the silent installer checks with the Inno compiler used for the build.

```powershell
python -B scripts/test-setup-transfers.py .test-tmp/windows-release/compiler/ISCC.exe
python -B scripts/test-setup-transfers.py .test-tmp/windows-release/compiler/ISCC.exe --benchmark 1.5.0 1.6.0
```

The benchmark builds a patch between two archived releases, runs a local
HTTP server and checks every restored file. It never launches the installed app.

## Publish only when authorized

Prepare a Markdown file with the biggest changes first under **New and improved**
and a separate **Fixes** heading. Check that the preflight lists the intended
files. Add a reviewed new source path with `--include` on both commands if needed.

```powershell
npm run release -- --publish <version> --notes <notes.md>
```

Use a higher three-part version without the v prefix. Close Planner normally
before local deployment. The pipeline advances the build once, verifies the
Windows app, generates Setup and a patch, and publishes the public source
and a single Setup. It checks the live updater before updating the local install.
It reuses the current verified optional packs. Media changes require a separate
review of those packs and their feed before a core release.

Repeat the same command to resume a failed release. The checkpoint is in
`release/.pending-release.json`. Completed uploads are matched by name, size
and SHA-256. Each missing file gets up to five attempts with increasing delays.
The pipeline rechecks the remote after lost responses, including pushes and
draft publication. A partial file starts
again at its beginning. Conflicting completed files stop the release.
Keep the source, notes, release checkout and packaged files unchanged during
retries. A failed first build restores the original version files and notes
when they are unchanged by other tools. No GitHub writes occur until packaging
and source checks pass.

The defaults use the local Inno Setup compiler and signed WebView2 installer
under .test-tmp/windows-release. Set PLANNER_ISCC and PLANNER_WEBVIEW to
absolute paths if those tools move. GitHub CLI handles authentication.
There is no background job or scheduled publishing.
