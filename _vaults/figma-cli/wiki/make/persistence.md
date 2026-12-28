---
title: Make saving modes and durable git writes
description: How git and snapshot Make files save source, how figma-cli verifies each path, and how it creates a first version.
date: 2026-12-28
---

# Make persistence and durable git writes

Updated 2026-12-28: both client save methods run through `saveWithEntry` (`src/make-client.js:1526`, `src/make-client.js:1659`). `messagesForVersionHistory` holds the typed chat entries; Make's version list is a React hook value (`src/make-comment-entry.js:55`, `src/make-comment-entry.js:66`). The user contract, entry states, file list sources and repair limits are in [the command reference](../../../../REFERENCE.md#make-saving-modes-and-write-commands); the fallback is implemented in `changedFiles` (`src/make-comment-entry.js`). `projectStatus` compares with the sandbox head when the saved commit is missing (`treeSource`, `savedMissing`), so a check for unsaved work before a reload must require `classifyPending(status).verified`; even then an edit that only the tab holds and Make does not list stays unseen.

Updated 2026-12-28: after a non-deploy `saveCheckedVersion` save, including a first save or `make mode team|solo`, the saved tree must equal the checked content with an existing file at its base mode and a new file at `100644`, and the working copy must equal the saved tree (`treeWithBaseModes`, `src/make-client.js`). Files whose mode the listing-based read had wrong are named under `modeOnly`. This proves the saved content is what was read just before the save; it does not prove who wrote it.

Updated 2026-12-07: Make can retain a listed pending path after saving identical content. Each listed path, expected or not, is proven on its own: it counts as stale only when a stable saved-version inventory shows that path's saved and working blob and mode, and its client-VFS blob, equal the saved version; unlisted working differences (the lockfile Make's install rewrites after a package.json write, `.figma/make/`, paths `inventoryProject` never reads) do not block it (`src/make-checkpoint.js:9`, `projectStatus({ pendingContent: true })` at `src/make-client.js:2037`). `make status` reports the effective pending set separately from the raw tracker (`src/make-project.js:295`). `make drift` (also the final drift of `make sync` apply), `make sync` plans, `make export-delta` and the AtomicAUI clean gates take the effective set from one shared helper, `contentPending` (`src/make-checkpoint.js:27`); `make drift` prints it with the raw count beside it. AtomicAUI clean gates, `--resume` included, return every listed path proven stale, even one a resume could count as its own, so no release, install or resume treats it as its own write (`src/commands/make-atomicaui.js:25`). `save-version` re-reads them from the client VFS inside its operation immediately before createVersion and sends createVersion Make's whole list; a content difference, or a client-VFS read that fails, at a listed path refuses before createVersion, each with its own message. After the save, a residue of saved paths that stays unchanged for 2 s is checked by the same content rule after the save operation ends (`src/make-client.js:1514`). The CLI never mutates Make's tracker. Sending createVersion a list that holds an already-saved path is not yet validated live; validate it on a scratch Make file before using it on the shared kit.

Updated 2026-12-04: saved versions observed since 2026-12-02 are server-side checkpoint commits. Their sandbox HEAD may remain at checkpoint `sourceCommit` and saved additions may remain listed as pending; the older live examples below describe the plain-commit model at their recorded dates. The current deploy baseline rule is in [deploy.md](deploy.md) (`src/make-checkpoint.js:38`, `src/make-client.js:2083`).

Updated 2026-10-13: git-mode client-VFS writes and version creation are implemented and proven in the scratch Make file. Snapshot mode remains separate.
Updated 2026-10-14: preview-only files (Markdown) and Make's unlisted root files; see the two sections below.
Updated 2026-10-14: first version of a never-saved git-mode file (`--first-version`); see "First version" below.
Updated 2026-10-16: durable read-back for unopened source files and deep tree paths.
Updated 2026-11-03: `make write` confirms an uncertain write by one read-back, exposes `--vendor-tree-fallback`, and a new file's absence check reuses the ancestor check's tree listing; see "Uncertain writes" below.
Updated 2026-10-24: current async client-VFS lookup and text-entry validation; see [durable-vfs-api.md](durable-vfs-api.md).

## Saving modes

Make reports `codeFileChanges.isGitSourceOfTruth` through direct React provider props. The bounded scan rejects absent or conflicting providers instead of traversing unrelated app graphs (`src/make-persistence.js:21`, `src/make-persistence.js:51`). A live read-only check reported AtomicAUI 6.0 as snapshot mode. Hinge reported git mode without a saved baseline; its earlier `unknown` result came from exhausting the old deep-object scan.

The original `replace`, `create`, `import`, and `remove` commands write only the open session's sandbox and require `--session-only` (`src/commands/make.js:42`, `src/make-client.js:845`, `src/make-client.js:945`, `src/make-client.js:979`). A bridge read-back does not save a version. In older snapshot-mode Make, bridge writes did not update the client tree/editor; git-mode Make may receive `fswatch` updates. Neither is persistence proof. See [filesystem-bridge.md](filesystem-bridge.md).

## Durable git-mode path

`make write` and `make delete` refuse snapshot mode or an unverified git baseline (`src/make-durable.js:105`). An existing file needs its prior SHA-256; a new file must omit one. Before a change, the CLI compares the client VFS, tree and session sandbox (and the editor buffer only when that file is already mounted; see "Files without an editor" below), and backs up replaced or deleted bytes (`src/make-client.js:479`, `src/make-client.js:542`, `src/make-client.js:580`). A page-side VFS recheck prevents a changed entry from being overwritten (`src/make-durable.js:90`). The result remains pending until a version is saved.

`make save-version` waits for missing expected listed paths before checking the complete pending set and calling Make's in-page `createVersion` (`src/make-client.js:1075`). See [tracker-latency.md](tracker-latency.md) for the settlement guard and [the command reference](../../../../REFERENCE.md#make-saving-modes-and-write-commands) for the save contract and recovery guidance.

The 2026-10-13 scratch test saved version 3. After the exact scratch tab reprovisioned into a different sandbox, `make drift` matched four `src` files and both edited paths read back with their saved hashes. A version response or warm read-back alone would not establish that persistence.

## Files without an editor

Make shows Markdown as a preview, with no source editor; it may also leave an unopened source file without one. `_durableAgreement` never selects (opens) a file to get an editor view: selecting collapses every unrelated folder, and the next tree scan re-expands them one by one (about 0.25 s per folder), which dominated the 5-10 s fixed cost of each write (Updated 2026-11-25). It inspects the editor without clicking (`_editor({type:'inspect'})`). Only when the Files workspace breadcrumb names exactly the target path (`editorPath`) does it read that buffer (`read-mounted` action) and require it to match (`editor-tree-vfs-sandbox-matched`, or `-lf-` for a CRLF file shown as LF); a mismatch keeps the pass failing until the deadline. Any other state (no editor, another path, a legacy layout whose editor names no path) accepts matching client VFS and sandbox bytes plus a rendered tree entry (`tree-vfs-sandbox-matched`). The editor buffer is therefore no longer a guaranteed fourth view. A mounted editor that disagreed in an earlier pass is never forgotten: later passes that find it unmounted still do not accept. The same shared check is called before and after durable writes, including deploy writes. At the deadline the error names the last state of each view instead of a bare timeout. `_read` (used by `make read` without `--remote`, diagnostics) still selects and uses the bounded editor wait (`MAKE_NO_EDITOR`); `MAKE_TREE_VIEWPORT` now only affects those reads.

New-file absence is proven by listing the nearest existing ancestor through the bridge, starting at the nearest folder the pre-write tree listing shows (no timed-out listing for new folders; a listing that fails or holds the next path segment falls back to walking up from the parent, Updated 2026-11-25). The bridge lets `code` itself only be listed, for [status.md](status.md) (`src/make-rpc.js:113`), and the write path never lists it. A new file directly under the root or in a new top-level folder is therefore refused before any change (`src/make-client.js:534`). A caller may name `baseFolders` it knows are in the saved base; a create there may proceed when the folder has left the tree and `fetchEntry` finds no file at the path (deploy only; see [deploy.md](deploy.md#emptied-top-level-folders), Updated 2026-10-24). Hidden top-level folders are not in the rendered tree and are still attempted. Make's client VFS itself showed no root restriction in read-only inspection; see [deploy.md](deploy.md#root-files-and-new-top-level-folders) (Updated 2026-10-24).

## Root files Make does not list as pending

Make's client hides some paths from its file lists and `codeFileChanges.changedFiles`: root dot-paths, root `package-lock.json` and `pnpm-lock.yaml`, and root `CLAUDE.md` and `AGENTS.md` unless a `showAgentInstructionFiles` option is set. Evidence: a hidden-file predicate in Make's public client bundle (minified, read 2026-10-14); that `changedFiles` is built through this exact predicate is `UNVERIFIED`. Make's rendered tree still showed root `AGENTS.md` and `CLAUDE.md` in the scratch file.

`createVersion` still commits these files. `UNLISTED_PERSISTED_PATHS` allowlists only the two proven paths, `AGENTS.md` and `CLAUDE.md` (`src/make-durable.js:163`). `requireExactPending` lets an expected allowlisted path be absent from pending, and still refuses any unexpected pending path or missing ordinary path (`src/make-durable.js:168`). `saveVersion` captures each unlisted path from both the client VFS and sandbox before the save and reads it back after the clean baseline (`src/make-client.js:612`, `src/make-client.js:629`). The result lists the paths under `unlistedFiles` with `verification: saved-version-clean-pending; unlisted-post-save-read-matched`. A mismatch after the save carries the version and says not to retry. Lockfiles and root dotfiles are not allowlisted, because their persistence has not been proven. Updated 2026-10-15: root `pnpm-lock.yaml` and `package-lock.json` are also absent from the rendered tree, so their write read-back uses client VFS and sandbox agreement (`TREE_HIDDEN_ROOT_FILES`, `src/make-durable.js`). A deploy saved a lockfile through the tree-checked save and it read back after a reload; see [deploy.md](deploy.md).

Live proof, scratch file `EtRNzbPHj8k07PiTgqnY7N`, 2026-10-14:
- New `src/probe.md` (sha256 `4e1e23b3…7f51`) wrote with `tree-vfs-sandbox-matched` in about 5 s. Root `AGENTS.md` (`b39f6ead…6b77` → `e62b7583…c0e`) and `CLAUDE.md` (`336cc4fb…ab49` → `ee6e887b…e09a`) wrote the same way. Pending listed only `src/probe.md`.
- Version 15 (`0119c5d1…def9`) saved with `changedFiles` = 1 path and `unlistedFiles` = 2 paths. After a `Page.reload` of only that tab, all three hashes read back and pending was 0 at `0119c5d1…`.
- Version 16 (`7a16a3c6…48fa`) saved with 0 listed paths and only `AGENTS.md` expected, restoring `b39f6ead…6b77`. That hash read back after another reload.
- `docs/probe.md` (new top-level folder) was refused before writing.

## First version

A git-mode file that was never saved has `hasBaseline: false`. Make computes `hasBaseline` and `changedFiles` from the git SHA of the newest server-side Make version (a `fileMakeVersions` query, first page of 1). With no version it sets `changedFiles` to `[]`, so Make lists no pending files at all. Its manual-edit Save card appears only when `hasBaseline` is true. Make's AI-turn commit calls `createMakeVersion` with no baseline check, which is how a file normally gets its first version. Evidence: Make's public client bundle (minified, read 2026-10-14).

In the 2026-10-14 plain-commit model, the sandbox committed every write to its git `main` ("fs write: …") and `origin/main` followed, so the sandbox HEAD was no base either. `requireGitMode(state, { firstVersion: true })` accepts only a clean no-baseline git state and refuses a baselined one (`src/make-durable.js:105`). `make write` and `make delete` take the same flag. `saveFirstVersion` requires `--since`, a sandbox commit the caller read from `make status` before writing. It checks that commit is in HEAD's history (`src/sandbox-git.js:234`, `src/make-client.js:693`). It requires the expected paths to equal exactly the difference between that commit's tree and the working copy (`src/make-durable.js:142`). It rechecks Make's state and HEAD, then calls `createVersion` through the page action's `firstVersion` branch (`src/make-durable.js:55`). Afterwards it waits for the clean baseline and checks that the saved tree equals the working tree it checked (`src/make-client.js:681`). The AGENTS.md/CLAUDE.md allowance does not apply, because the project inventory lists those files.

Live proof, scratch file `mhuFL1utXbtUonfO5uKA8e`, 2026-10-14:
- Before: git, no baseline, 0 pending, sandbox HEAD `af344d81…` (bootstrap → template "fs write"), tree `f937e7e1…`, 24 files.
- `make write src/first-version-probe.ts --first-version` (sha256 `3ba3ae47…1e20e`) matched in the editor, tree, VFS and sandbox. Make still listed 0 pending; HEAD moved to `fa94633b…`, tree `f4bf6828…`.
- A wrong expected set and a foreign `--since` were refused before `createVersion`.
- Version 1 (`fa94633b…`, the sandbox HEAD itself) saved with 1 changed path; its tree `f4bf6828…` equalled the checked working tree. After a `Page.reload` of only that tab, the sandbox provider changed, `hasBaseline` was true at `fa94633b…`, 0 were pending, the saved tree equalled the working tree, and the probe hash read back.
- With a baseline, `--first-version` was refused on both `write` and `save-version`. An ordinary write (sha256 `1ffc2c06…2127`) and `save-version` made version 2 (`ce12e79a…`), which read back after another reload.

Hinge (`ydPjoL41RjmufNbv93gPnq`), read-only on 2026-10-14: git mode, no baseline, 0 pending, one chat thread. Its sandbox stayed `REPROVISIONING` in a background tab, so its file list could not be read. Its GitHub mirror holds 24 files from its last Push.

## Boundary

The snapshot-mode Save card is not automated. `make drift` reads a complete hidden-file inventory and fails closed when snapshot persistence or a saved git baseline is unverified (`src/make-client.js:743`, `src/make-drift.js:72`). It does not itself prove a fresh sandbox. See [drift.md](drift.md).

Tests: `tests/make-session.test.js`, `tests/make-client.test.js`, `tests/make-drift.test.js`, and `tests/make-durable.test.js`.

## Uncertain writes

`writeDurable` marks an error `uncertainWrite` unless the page refused the
write. `writeDurableConfirmed`, used by `make write`, then runs one fresh
read-only operation (`readBackDurable`) over the client VFS and the session
sandbox, unless the last pass positively disagreed (a mounted editor showed
different bytes, or a new file was absent from the tree), which keeps the
error without a read-back. Both equal to the target return
`verification: "vfs-sandbox-matched-after-uncertain-write"` with the original
`uncertainCause`; anything else keeps the error and attaches `readBack`. Nothing
is written again (`src/make-client.js:733`, `src/make-client.js:757`). The
motivating case: modifying an existing deep vendor file can time out in the
post-write editor wait although the bytes landed (before 2026-11-25, which removed the select that wait followed).

`make write --vendor-tree-fallback` passes the same `vendorTreeFallback` that
sync and solo installs use, limited to `src/vendor/atomic-aui/`. Since
2026-11-25 it no longer changes acceptance (a path-less editor is accepted for
every path) and is kept for compatibility. A write there is refused
for release-installed apps by [vendor-lock.md](vendor-lock.md).

For a new file, `_requireListableAncestor` keeps its tree listing and the
pre-write absence check uses it as its first tree view, so each new-file write
lists the whole tree once before writing instead of twice
(`src/make-client.js:552`, `src/make-client.js:596`). Later passes and the
post-write check list again. Tests: `tests/make-durable.test.js` (uncertain
write, tree reuse, `readRemoteFiles`).

