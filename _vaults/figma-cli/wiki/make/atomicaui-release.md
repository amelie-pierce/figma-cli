---
title: AtomicAUI kit-hosted releases
description: Immutable site payloads and the boundary with vendor exchange.
date: 2026-12-28
---

# AtomicAUI kit-hosted releases

Updated 2026-11-03: batched release pre-write reads and the provider guard; see the last two sections.
Updated 2026-11-04: the kit update before a release (guides, candidate VENDOR.json, token gate) and the release and upgrade skills are in [atomicaui-kit-update.md](atomicaui-kit-update.md).

`make atomicaui release` builds a versioned payload under
`public/atomicaui/<version>/` and moves `public/atomicaui/latest.json` after
writing the full payload, unless the version is older than the current latest
(a backport keeps its folder and leaves the pointer alone). New releases contain only bounded archive base64
parts, `manifest.json`, `manifest.sha256`, and the latest pointer. The manifest
records hashes and sizes for every source file and decoded archive
parts (`src/make-atomicaui.js:232`, `src/commands/make-atomicaui.js:37`). The
save requires the exact release path set, and `verify-release` replays the
client download chain over the saved Make files: the release's own sidecar,
manifest, parts and archive plus the exact folder path set; `latest.json` is
checked only when it names that version (`src/commands/make-atomicaui.js`). After saving, the manual site rebuild is
**Make settings → General → Unpublish → Publish** (skip Unpublish when the site
is not already published). Set **Who can view** to **Anyone on the web**, no
password, and keep the address. The address can return 404 for about a minute
during republishing. **Update kit** and **Publish kit** do not rebuild the site.
The first saved release contained 265 source files in 270 release paths. The
archive-only layout keeps those bytes in the verified archive with a handful
of Make writes; the downloader still accepts the first release's direct paths,
only for a manifest with exactly that older key set. New manifests carry
`dependencies` built from the kit `package.json` ranges of the packages the
library imports; add and upgrade merge them into the app `package.json`
without lowering a pin and refuse another major version before writing
(`src/make-atomicaui.js`, `mergeDependencies`).
Import discovery: `src/make-atomicaui.js:137`; regression: `tests/make-atomicaui.test.js:107`.

A release dependency range is one exact, caret or tilde version (`RELEASE_RANGE`),
and the manifest key set is exact (`validateManifest`), so a compound range or a
new manifest field is refused by every installed figma-cli. New release data
travels in the vendored `VENDOR.json`, whose unknown keys are ignored
(`vendorManifest`, `src/make-drift.js:22`). `compat` is the first such key
(Added 2026-12-28): `{ "react": "18.3.0" }` is the lowest version, on an older
major, that the release also runs on. Before releasing 7.1.5 or later, the kit's
`VENDOR.json` must carry `compat.react` with a React 18 floor no higher than
18.3.0, and the release's react range must be `^19.x.y`; releases through
7.1.4 keep their existing rules.
`releaseCompat` accepts only React and checks it at release and at install;
`mergeDependencies` then keeps an app pin on that major whose floor is at least
it, copies a peer-only pin into `dependencies`, and refuses a pin below the
stable floor with the version to pin. An older figma-cli ignores the key and
still refuses React 18.

An interrupted solo `add` or `upgrade` can resume with the exact `--file`,
version and `--resume`. `VENDOR.json` is written last. The saved version's
own files are read from the sandbox git objects (`MakeClient.readSaved`):
the change report uses the saved `VENDOR.json`, pending vendor files must
equal the release, and each pending app file must equal the fixes and wiring
applied to its saved text (and differ from it) before the single save
(`src/commands/make-atomicaui.js`).
Deep vendor paths may exceed the Make file-tree viewport, which prevents the
editor selector from proving their ancestry (`src/make-tree.js:403`); writes no
longer select, so they are not stopped by that refusal. A mounted editor that
reports no path is accepted, for any path, on agreement among the client VFS,
sandbox, and rendered tree; an editor showing the same path, and a failing
editor inspect, still stop the write. Solo installation and workspace sync
still pass `vendorTreeFallback` for paths under `src/vendor/atomic-aui/`; it is
kept for compatibility, is refused for other paths and no longer changes
acceptance (Updated 2026-11-25; `_durableAgreement` in `src/make-client.js`,
`tests/make-durable.test.js`).

`public/atomicaui/**` is kit-only data. Vendor drift, workspace-to-Make sync,
and Make-to-workspace export deltas work on `inventoryVendor('src/vendor/atomic-aui')`,
which lists only that folder, so release assets never reach them
(`tests/make-sync.test.js`, kit release files beside the vendored library). Older
kits without `tokens/generated.manifest.json` can verify an unchanged
generated tree against the supplied committed package manifest during a
read-only component sync plan (`src/make-sync.js:175`). Tests for the release
transport, interrupted resume, and sync boundary are in
`tests/make-atomicaui.test.js` and `tests/make-sync.test.js`.

## Release pre-write reads

`release` lists the kit file tree once, then reads `package.json` and
`latest.json` in one sandbox batch (`readRemoteFiles`, no further tree listing),
and an interrupted folder's files in batches of four
(`src/commands/make-atomicaui.js:50`, `src/commands/make-atomicaui.js:87`).
Earlier each `read --remote` listed the whole tree again. A release attempt
that timed out reported `completedWrites: []`, which is raised inside the
write loop, so the first write's own pre-write tree listings were also in the
budget; see "Uncertain writes" in [persistence.md](persistence.md). Any failed
read still stops before writing.

## Provider guard

`add`/`upgrade` wrap `<App />` in `src/main.tsx` only when no app script under
`src/` outside the vendor folder renders `<AuiIdentityProvider`
(`providerCandidates`, `findProvider`, `src/commands/make-atomicaui.js:177`).
Otherwise only the stylesheet import is added and the result carries a
`notes` line. Solo reads the scripts in batches of 16, from the saved version
when resuming; team reads `main` and then the working tree. Tests: the provider
tests at the end of `tests/make-atomicaui.test.js`.

