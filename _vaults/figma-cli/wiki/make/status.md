---
title: Make project status, tree SHAs and solo/team mode
description: How make status hashes a Make project as git does, detects solo/team mode, compares with GitHub main, and how the write gate uses the mode.
date: 2026-12-28
---

# Make project status and solo/team mode

`make status` is the read-only base for the GitHub-first collaboration flow: GitHub `main` is the source of truth and Make is a deploy target. The join key between Make and GitHub is the **git tree SHA**, because Make's saved commits and GitHub's mirror commits have different SHAs for the same tree. Since the checkpoint change observed between 2026-11-26 and 2026-12-02, a saved Make checkpoint may name a separate `sourceCommit` while sandbox HEAD stays there.

## Tree SHAs

- **Saved tree.** Read from the saved version's own commit in the sandbox `.git` (`src/make-client.js:839`, reader `src/sandbox-git.js:99`). Loose and packed objects (with deltas) are supported; every object is hash-checked. Without a saved baseline, the sandbox HEAD (loose ref or `packed-refs`) is used.
- **Why not re-hash bytes:** Make commits template files as `100755` and new files as `100644`, keeps an existing file's mode when it is edited (live saves, 2026-12-28; the earlier note that edited files become `100644` no longer holds), and Push mirrors the modes. Bytes hashed with default modes give a different tree (scratch test T6, 2026-10-14). The bridge listing exposes no mode: its `permissions` field was `4` on a `100755` file.
- **Working tree.** Every file under the project root is re-hashed. A blob equal to the saved tree keeps that mode; anything else takes `100644` (`src/make-project.js:137`). Live, both scratch and Hinge working trees equalled their saved/head trees. For an edited file that mode is a guess, so this SHA can differ from the saved one by mode alone. A non-deploy save check reconstructs the expected modes from the base tree (`treeWithBaseModes`, `src/make-client.js`); status, deploy and drift still use the working-tree estimate.
- **Hashing** matches `git hash-object` and `git write-tree`, including git's tree order where a folder sorts as `name/` (`src/git-tree.js:34`, tests `tests/make-git-tree.test.js`).

## A tab that lost its saved version (Added 2026-12-28)

A kit tab left open across a site Publish reported a saved version whose commit its sandbox did not hold, then no saving state at all, and a long unsaved list; reloading that tab fixed it (one live case, 2026-12-28; why Make does this is UNVERIFIED). `projectStatus` falls back to the sandbox HEAD's tree when the saved commit is missing (`savedMissing`) or the state is unavailable, where a content comparison could falsely call saved work unsaved. Status reports `savedVersionReadable: false` and `unsavedPaths: null`, omits the working-copy-versus-saved-tree attention line, sets the Make-to-main relation to `unknown` with no differing-path list, and asks the person to check for unsaved edits, reload that tab and run again (`RELOAD_TAB`, `src/make-project.js`, `src/make-marker-state.js`); a refused durable write without a saving state says the same. The text output says the unsaved paths are unknown until reload. Nothing reloads a tab automatically, because a reload drops unsaved edits.

## Project-root inventory

`inventoryProject` lists the `code` root through the bridge (`src/make-client.js:745`). The bridge allows `code` for `fs/dir/list` only (`src/make-rpc.js:113`).
- The root listing **omits `.git`** even with `includeHidden`, so `.git` is listed directly.
- **Make never answers a listing of a missing folder**; the request times out. The root listing omits `.git`, so its absence cannot be proven: `projectStatus` lists `.git` once and any failed listing fails the status ("Make sandbox git is unavailable", exit 1). Sandbox git folders are listed only after their parent shows them.
- The saved tree is read first; its paths count as tracked. Always excluded and never read: `.git` and `PROJECT_EXCLUDES` (`.npmrc`, `.figma/design-context/`; `src/make-project.js`). The runtime `.git/info/exclude` and each folder's `.gitignore` are applied as git does (`src/git-tree.js`), except that tracked paths are kept (a committed, ignored `dist/` is hashed). An untracked `node_modules/` is skipped. Symbolic links are refused.
- Version and pending state are compared around the git-object read and at every inventory batch boundary.
- LFS paths are left out of the working-vs-saved and Make-vs-main comparisons, not of the mirror check (Updated 2026-12-28). Submodule gitlinks (`160000`) hash as git does.

## Mode

The committed marker `.figma-cli/project.json` (`{fileKey, repo, trunk?}`) in Make's working copy decides the mode (`src/make-project.js:29`, `src/make-project.js:81`):

| Mode | When | Writes (all, session-only ones included) |
|---|---|---|
| team | marker names this file | refused, `MAKE_TEAM_MODE` |
| invalid | marker unreadable or names another file | refused, `MAKE_MARKER_INVALID` |
| ambiguous | no marker, a repo from `--repo` or a recorded link | refused unless `--solo` |
| solo | neither | allowed, with a stderr note |

Only `make mode team|solo` adds or removes the marker; every other write refuses that path (Updated 2026-10-14, see [mode.md](mode.md)).

The Make page exposes no readable GitHub link: a read-only prop scan of Hinge found only `enableConnections: true` (2026-10-14). So `make status --repo` records the file key → repo link locally in `~/.figma-cli/make-repos.json` once the repo reads (never in the repo or in Make), and the write gate reads that record when the write has no `--repo`. Without a record or a marker a write is solo and prints a note that team mode is detected only through the marker or a prior `make status --repo`. The gate reads the marker through the client VFS before any write, session-only writes included (`checkWriteMode` in `src/make-project.js`).

## Marker copies (Updated 2026-12-09)

Make keeps three copies of the marker: the open tab's own store (client VFS), the sandbox working copy and the saved version. The status command reads the tab's copy with one extra read (`projectMarker`, `src/make-client.js:2151`), the sandbox's from the inventory (`markerBytes`, `src/make-client.js:2113`) and the saved one from the saved tree's flat map, and reports `marker: { tab, sandbox, saved, agree }` (sizes and git hashes, never content) plus `make.unsavedPaths` by content when a comparison base is available (`addMarkerState`, `src/make-marker-state.js`; the unsaved computation is `unsavedEdits`, shared with deploy, `src/make-unsaved.js:17`). When a named saved tree is unreadable, `make.unsavedPaths` is `null` and a marker disagreement says those paths are unknown. Otherwise `make.unsavedPaths` leaves out an edit only the open tab holds so far; that one is in `make.pendingPaths`, and the attention line lists both (`unsavedPaths`, `src/make-unsaved.js:27`, drops listed entries proven saved: with the tab's content read, only stale ones, so a checkpoint addition the tab has edited stays listed). An attention line names the differing copy, as the deploy refusal does ([deploy.md](deploy.md), Guards and base). The mode in the result still comes from the sandbox copy (`src/commands/make.js:230`), while the write gate takes it from the tab's copy (`checkWriteMode`, `src/make-project.js:138`), so a stale tab can read as solo to the gate while status says team (inference from code, `UNVERIFIED` live). The tab read is best effort: if it fails, status still completes and says the copy could not be read. Tests: `tests/make-project.test.js` ("team marker copies").

## GitHub side

`readGithub` uses the caller's `gh` login with GET requests only (`src/make-project.js:189`):
- `main`'s commit and tree, and the latest `make-deploy/<n>` tag. The base is the tagged commit's tree; a tag receipt naming a different `mainTree` is reported as `receiptMismatch` (deploy refuses it).
- Commits since the base (all history without one, up to 100). Each is checked against `commits/<sha>/pulls` for a merged PR into the trunk. The [status contract](../../../../REFERENCE.md#make-project-status-and-soloteam-mode) owns the unreviewed entry fields.
- The caller's permission from `repos/<repo>` (`admin` may deploy).

`buildStatus` (`src/make-project.js:250`) derives:
- the relation from the saved tree;
- `mirror` from content (`buildStatus`, `src/make-project.js:350`): `differingPaths` compares the working and saved flats separately with `main`. A working copy equal to `main` is `safe` even when the commit list is truncated, because Push changes nothing; otherwise, a truncated list with no lost path is `unknown`. See the [status contract](../../../../REFERENCE.md#make-project-status-and-soloteam-mode) for the path exclusions and verdicts;
- LFS paths (root `.gitattributes`), compared outside the tree join, since Make stores the pointer and Push the raw bytes (T7).
- a team marker in Make that `main` lacks is left out of the relation and `differingPaths` (`markerOutsideMain`), as [deploy.md](deploy.md) does; the [status contract](../../../../REFERENCE.md#make-project-status-and-soloteam-mode) owns the mirror rule.

## Live proof (read-only, 2026-10-14)

- Scratch `2X8cYvemgPmUJSZ5GWaeRB`: saved and working tree `58710ecd…`, 27 files, 4 exclusions; `main` tree `9ef37411…`; `no-base`, 1 differing path, 5 unreviewed commits (4 from `figma[bot]`), mirror `unsafe`. Exit 2.
- Hinge `ydPjoL41RjmufNbv93gPnq`: no baseline, so the sandbox-head tree `57fdde2b…` (packed objects) equals `main`'s tree; `in-sync`, 2 unreviewed bot commits, mirror `safe`, mode `ambiguous`. Exit 2.

Tests: `tests/make-project.test.js`, `tests/make-project-client.test.js`, `tests/make-sandbox-git.test.js`, `tests/make-git-tree.test.js`.
