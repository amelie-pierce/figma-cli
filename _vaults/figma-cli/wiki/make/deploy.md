---
title: Deploying GitHub main into Make (make deploy)
description: The repo-admin deploy of main into a team-mode Make file; guards, plan, content comparison, write order, receipt and tag, recovery stages, and the live proof.
date: 2026-10-15
---

Updated 2026-10-15: dependency changes (write order, waiting out Make's own install, lockfiles written through the client) and the CDP timeout for large files.
Updated 2026-10-15: `_vaults/` is repo-only and never deployed.
Updated 2026-10-16: abort ordering, idle rechecks, cumulative receipt bookkeeping, exact saved-tree proof and scratch live validation.
Updated 2026-10-16: guarded tree refresh after a new file creates folders or a delete empties them.
Updated 2026-10-24: the committed deploy ignore list `.figma-cli/deploy-ignore`, read-only evidence on Make's root writes, and the LMA dry run.
Updated 2026-12-04: in a normal deploy, Make-managed `.figma/make/` differences do not block readiness, resume, abort, the save or the drift check (`unsavedEdits`, `src/make-deploy.js:437`; `src/make-client.js:1605`); the created version carries Make’s working copy, and deploy never writes, creates or deletes it. Other unsaved paths still refuse, and `--override-make` still refuses a `.figma/make/` difference as `pendingExcluded`.
Updated 2026-10-24: `.figma/make/` is always excluded, and the built-in exclusions match files below their folders.
Updated 2026-10-24: deletes run after the other writes, and a create may re-enter a planned top-level folder an earlier delete emptied (the LMA apply stop).
Updated 2026-10-29: current-main override is documented in the command reference; live save behavior remains unverified.
Updated 2026-10-29: saved-inventory fallback implementation and fake coverage.
Updated 2026-10-29: status marks a missing saved commit even when Make claims a baseline; verify waits for the reloaded code panel and sandbox filesystem before reading.
Updated 2026-11-04: tracked `.npmrc`, mode-only and reloaded Make-only override follow-ups; warn-only deploy reminders.
Updated 2026-11-06: deploy progress and local status are documented in the command reference.
Updated 2026-11-06: detached deploy details live in the command reference and runner modules.
Updated 2026-11-08: resume and save pending settlement include planned nested dot files.
Updated 2026-11-10: a normal deploy's save hands the client every planned path's hash (`plannedHashes` in `src/make-deploy.js`). `settleCheckedStatus` then accepts a planned path Make lists but the blob comparison did not expect (`landedContent`) and a planned path Make omits (`verifiedContent`) only at the plan hash, and `saveCheckedVersion` refuses before createVersion unless every planned path holds its plan hash (`_requirePlannedContent` in `src/make-client.js`): paths the inventory never reads (dot files, root lockfiles) are read from the client VFS, an unreadable one is named and refuses. Foreign pending paths and version changes still refuse; the post-save drift check against main is unchanged. A receipt left at stage `saving` resumes like `written`, and a lockfile this deploy already wrote after package.json is not written again.
Updated 2026-11-09: a planned file Make never lists as pending (tsconfig.json in the PFD deploy) counts as written on resume and save only when the working copy's sha256 equals the plan's `afterSha256` (`verifiedContent` of `settleCheckedStatus`, `contentVerifiedAbsent` in `src/make-client.js`); every other pending path still must match exactly. It is not added to `UNLISTED_PERSISTED_PATHS`: earlier deploys saved tsconfig.json as an ordinary listed change.
Updated 2026-11-08: a line-ending-only (CRLF to LF) rewrite by Make's code editor is the deploy's own write.
Updated 2026-11-25: the deploy write loop writes each run of consecutive batchable files as one batched operation (`writeBatch`, `client.writeDurableBatch`, at most 25 files and 8 MiB; see [write-cost.md](write-cost.md)), in plan order, so a deploy scans Make's tree twice per batch instead of 2-3 times per file. Dependency files (`package.json`, lockfiles), any `VENDOR.json` (`batchBarred`, the client refuses both in a batch), an unwired entry placeholder and every `--override-make` write keep one operation per file at their own position (`writeDurableConfirmed`, as below). Receipt: before a batch starts every file of it is recorded `uncertain` with a shared `batch` stamp; on success those marks are replaced by one confirmed entry per file (identical to the per-file receipt); on a failure of its write loop or of the read-back after it (the error carries `batchTracker`), one fresh read-only `confirmDurableBatch` operation (new deadline) reads every file the batch wrote by content and settles the tracker, as the per-file confirmation of an uncertain write below does, whether the failed operation had already read them back (a tree-changed reply with time left: all in `completedWrites`) or not (a timeout: all uncertain): when every one holds main's bytes the deploy records them confirmed (`afterUncertain: true` on the ones that were uncertain) and continues, writing any file the batch never reached in a new batch. It does not confirm when the timed-out read-back last saw the editor differ or the tree not show the change (`error.observed`), as for one file. Then, and for a page refusal, a tracker-settle or cleanup failure after the writes, a file not at its target or a failed read, the deploy stops with `DEPLOY_WRITE_FAILED`, the unconfirmed files stay uncertain, and `--resume` finds a landed file by its content hash. Nothing is written again inside a batch. A batch refused before its first write (a changed file, an unprovable absence) leaves no mark. If the process dies mid-batch the marks stay: resume and abort work from what Make holds, and resume counts the landed files of that one batch (`landedContent`, `src/make-deploy.js` `resumable`) as it counts a single uncertain write, judging each still-uncertain path by its latest uncertain entry. Tests: `tests/make-deploy.test.js` "make deploy batched writes".

Updated 2026-11-26: every whole-project read a deploy makes (`client.projectStatus`: the plan, the re-plan, the settle after dependency files, `reconcile`, the save's own reads, the drift check and `--verify`/`--resume`) now overlaps its sandbox requests eight at a time and is taken again once if Make's filesystem socket closes under it; see [filesystem-bridge.md](filesystem-bridge.md). The reads, their number, their order and every check on their results are unchanged, so plans, receipts, recovery and the written bytes are identical; only the time of each read falls.
Updated 2026-11-10: the deploy write loop calls `writeDurableConfirmed` (`src/make-deploy.js` `writeFiles`, defined at `src/make-client.js:989`), so a write whose reply is uncertain (for example `Make file tree changed before the requested action`) counts as written when one fresh read of Make's client VFS and sandbox both equal main's bytes; the receipt entry carries `afterUncertain: true`. Any other outcome (different bytes, unreadable) stops with the same receipt and recovery message. Only the exact-hash case is accepted: no evidence shows Make rewriting these files, so no "equivalent rewrite" relation exists. The RWS pass-1 stop history (327, 339, 340, 341, 342) is diagnosed in PR amelie-pierce/figma-cli `fm/fig-cli-write-uncertain-generated`.
Updated 2026-11-10: entry files last, import-ordered writes, two-batch first deploy and unwired entry files for an existing app (below, "Entry files last").

# make deploy
Updated 2026-11-03: plan and apply refuse edited release-installed AtomicAUI files first (`DEPLOY_VENDOR_EDITED`); see [vendor-lock.md](vendor-lock.md).

## Progress and local status

Resume and the final save pass planned paths into the pending-set comparison.
A planned nested dot file that Make lists is expected when its checked content
differs from the saved copy. Paths inside dot folders and root dot files remain
excluded from this comparison; Make is known to omit `.figma-cli/` paths from
its pending list. Root instruction files remain optional
(`src/make-deploy.js:1181`, `src/make-client.js:64`, `src/make-client.js:684`,
`src/make-client.js:1145`, `src/make-durable.js:157`). Offline coverage exercises
saved-version and override comparisons, the final save, and receipt resume
(`tests/make-durable.test.js:952`, `tests/make-deploy.test.js:502`). Live Make
recovery with this build is **UNVERIFIED**.

## Line endings rewritten by Make's editor

Make's code editor shows text with LF line endings. An editor already mounted on the
written path and showing a CRLF file as LF agrees with the write when the client VFS and sandbox hold the
exact bytes (`matched-lf`, `src/make-client.js:898`); any other editor
difference still leaves the write uncertain. If the editor writes its LF buffer
back over a deployed CRLF file, `classify` marks that path `after-eol` when its
working sha256 equals main's UTF-8 bytes with CRLF turned into LF
(`lineEndingsOnly`, `src/make-deploy.js:1157`). Before the save, `reconcile`
(`src/make-deploy.js:964`) writes main's bytes once more and refuses to save if
Make turns the path into LF again. Resume writes main's bytes again; abort
restores it, reading main's bytes from `--dir` (default the current
folder) and refusing without them. A trailing-newline or character difference
is still `other` and refuses. Trigger: an AGPD deploy stalled on Illustrator
CRLF SVGs. Fake coverage: `tests/make-durable.test.js:462`,
`tests/make-deploy.test.js:1509`, `:1555` (pre-save). Live Make with this
build is **UNVERIFIED**.

See [Deploying main to Make](../../../../REFERENCE.md#deploying-main-to-make-make-deploy) for progress output and receipt status commands. The implementation is in `src/make-deploy.js` and `src/make-deploy-status.js`; fake receipt coverage is in `tests/make-deploy-status.test.js`.

Detached startup, per-run records and terminal results are implemented in
`src/make-deploy-runner.js`; lease publication and renewal are in
`src/make-deploy-lock.js` and `src/make-deploy-heartbeat.js`. The offline coverage
is in `tests/make-deploy-runner.test.js`. Windows execution and live Figma
delivery are **UNVERIFIED**.

Updated 2026-11-25: the 2026-11-06 editor-selection reuse is gone. Writes and deletes no longer select a file at all (see [persistence.md](persistence.md#files-without-an-editor)); regression coverage is in `tests/make-tree.test.js` ("never selects a file or opens an editor") and `tests/make-durable.test.js`.

## Current-main override

For commands, guards and recovery, see the
[current-main override contract](../../../../REFERENCE.md#deploying-main-to-make-make-deploy).
The live `createVersion` behavior with a broken tracker is **UNVERIFIED**;
coverage uses fake Make (`tests/make-deploy.test.js`, `tests/make-durable.test.js`).
The saved-inventory fallback is implemented by `inventoryFromCommit`, `savedInventoryFromRecord` and `recoverMissingSaved` (`src/make-deploy.js:172`, `src/make-deploy.js:217`, `src/make-deploy.js:248`); it has fake coverage only (`tests/make-deploy.test.js:479`).
`projectStatus` reports `savedMissing` and uses the sandbox head if the claimed saved commit is absent (`src/make-client.js:1165`); override planning, apply and verify then use the recorded inventory fallback (`src/make-deploy.js:248`, `src/make-deploy.js:597`, `src/make-deploy.js:1260`). After reload, verify probes the code panel and a small sandbox file with bounded backoff before its status read (`src/make-client.js:947`, `src/make-deploy.js:559`). These paths have fake coverage only (`tests/make-deploy.test.js`, `tests/make-project-client.test.js`).

`make deploy` (`src/make-deploy.js`, wired at `src/commands/make.js`) is the one Make write team mode allows. A repo admin runs it in a local clone of `main`. It skips the team-mode write gate and runs its own guards instead (`prepare`, `src/make-deploy.js:568`). Command details are in REFERENCE.md, "Deploying main to Make".

## Override follow-ups (2026-11-04)

- The project inventory never reads `PROJECT_EXCLUDES` paths (`inventoryProject`, `src/make-client.js:1134`), so a tracked `.npmrc` is absent from `workingFlat` while the saved and head trees hold it. `notInventoried` (`src/make-unread.js:12`) skips such a path in the override pending set and expected diff (`src/make-deploy.js:452`, `src/make-deploy.js:520`), the normal unsaved check and post-write planned-state check (`plannedState`, `src/make-deploy.js:790`), verify's `driftProblems`, and the client's deploy-save checks (`src/make-client.js:962`). The saved-versus-head blob check for protected paths still runs.
- Deploy saves (`listed` or override) compare the working copy with the base by content only (`requireFirstVersionPending(..., { contentOnly })`, `src/make-durable.js`), as the plan does; a pure executable-bit difference no longer refuses.
- Override apply backs up each unplanned served path whose content differs from the saved inventory (`reloadable`, `src/make-deploy.js:888`) into `receipt.reloadBackups`; abort restores those a reload put back to the saved copy (`reverted`, `src/make-deploy.js:917`). A non-text one is not backed up and abort reports the remaining difference. A saved-only path a reload brings back is not deleted by abort (unchanged).
- Tests: `tests/make-deploy.test.js:976`, `tests/make-deploy.test.js:998`, `tests/make-deploy.test.js:1011`, `tests/make-durable.test.js:816`. FakeMake's `uninventoried` option mirrors the inventory skip.
- The verify reload-readiness wait (`waitForReloadFilesystem`) still has fake coverage only; a live supervised `--verify` is the proof. **UNVERIFIED** live.

## Deploy reminders (warn only)

`src/make-deploy-notices.js` prints through `deps.warn` and never changes results or exit codes: a reload reminder after a saved version (`src/make-deploy.js:1040`); a stale-tab notice when the tracker reports an error (not for `savedMissing`, which override recovers from), and after a refused save when a fresh `idleState` shows the tracker in error when the deploy did not start in error, or the saved pointer moved; the receipt is saved at `written` before that probe (`src/make-deploy.js:1036`); and an untagged-deploy warning when a local receipt names Make's saved version and `ls-remote` shows no `make-deploy` tag on its commit (`src/make-deploy.js:650`). Make's version history holds AI turns only, so a deploy version's name is known only from local receipts; otherwise nothing is printed. Tests: `tests/make-deploy.test.js:443`.

## Guards and base

- Team mode only (`requireTeamMode`, `src/make-deploy.js:552`). The marker is read through the client VFS and must agree with the sandbox copy. Solo files say they have nothing to deploy from.
- Deployers are the repo admins, read through `gh` GET requests (`requireAdmin`, `src/make-deploy.js:312`). There is no deployers list. `main` is unprotected, so the deployed commit must come from a merged pull request (`requireMergedPr`, `src/make-deploy.js:324`).
- The clone must be on a clean `main` equal to `origin/main` after a fetch (`localMain`, `src/make-deploy.js:355`). Install uses `make install` (frozen lockfile, `--ignore-scripts`, kit refusal). The `build` script must pass and leave no file that git sees.
- A normal deploy requires Make to be idle, in git mode with a baseline, with nothing pending and no unsaved content (`requireMakeReady`, `src/make-deploy.js:382`).
- The base is the tree of the newest `make-deploy/<n>` tag's commit, read with local git (`ls-remote`, then fetching the tag; `tagBase`, `src/make-deploy.js:293`). Anyone who can push tags can write the tag message, so a receipt `mainTree` that differs from the commit's tree is refused, never trusted; `make status` reports it as `receiptMismatch`. The first deploy's base is Make's saved tree. A normal deploy refuses Make differing from the base as make-ahead (`requireBase`, `src/make-deploy.js:399`).
- An unfinished local receipt for the file blocks a new plan. For a normal deploy, when Make's saved version is a version that an unfinished receipt saved (`saved-drift`, `tag-clash`), the next plan uses it as the base.

## Plan

- For a normal deploy, `buildPlan` (`src/make-deploy.js:424`) compares `main`'s tree with Make's saved tree **by blob, ignoring mode**. Listing exposes no file mode, and Make keeps or sets modes its own way. Mode-only differences are listed as `modeOnly`.
- `.npmrc`, `.figma/design-context/`, Make's own config `.figma/make/` and the repo-only `_vaults/` are never deployed (`alwaysExcluded`, `src/make-deploy.js:79`; `MAKE_MANAGED` and `isRepoOnly`, `src/make-project.js`). Like the ignore list, these rules match a path or any of its folders, so files under `.figma/design-context/` and `.figma/make/` are excluded, not only the folders. `.figma/make/` is not part of `PROJECT_EXCLUDES`: Make's saved tree tracks it, so it stays in the inventory and the tree hashes, and `make status` is unchanged. Before, a vault in `main` was refused with `DEPLOY_UNSUPPORTED_PATH` as a new top-level folder (the Hinge deploy). `make status` adds `_vaults/` paths to its out-of-relation set the same way (`src/make-project.js:330`). The marker is excluded when `main` has none, so Make keeps its own. `make status` uses the same exclusion (`markerOutsideMain`, `src/make-project.js`).
- `main` may commit `.figma-cli/deploy-ignore` (`DEPLOY_IGNORE`, `src/make-deploy.js:93`): gitignore lines parsed by the shared `parseIgnore`, matched against a path and each of its folders, so `/docs/` covers everything below it (`ignoreMatcher`, `src/make-deploy.js:100`). The list itself is always ignored. An ignored path is listed under `excluded` with a side-specific reason (`ignoredReason`, `src/make-deploy.js:408`) before any other check, so it is never written, created or deleted: repo-only files stay in GitHub, Make-only files (Make's root `AGENTS.md`, `CLAUDE.md`, `.gitattributes`, `.mise.toml`) stay in Make. The plan records `ignore{path,blob,patterns}` (`src/make-deploy.js:523`), so the digest covers the list, and `excludedCount` appears in the dry run, receipt, tag JSON and results. The normal make-ahead check skips paths named by `main`'s or the base tag's list (`src/make-deploy.js:633`): a path the last deploy never wrote is not Make's edit. The post-save and `--verify` drift checks skip the plan's excluded paths plus its patterns, so a Make-only file the list names that appears later does not fail verify (`skipOf`, `src/make-deploy.js:533`). Everything else meets the unchanged guards: dropping a pattern after a deploy turns that path back into a refused root delete, not make-ahead (`tests/make-deploy.test.js:1735`). A list that is not UTF-8 refuses with `DEPLOY_IGNORE`. Tests: `tests/make-deploy.test.js:1627`.
- Refused: binary content or files over 2 MiB; LFS paths that differ; new or deleted root files; new top-level folders (the bridge cannot prove absence there; see [persistence.md](persistence.md)); submodules and symbolic links.
- Write order: new and changed files (import order, entry files last, see [Entry files last](#entry-files-last)), then deletes, then the root `package.json`, then the root lockfiles last (`writeRank`, `src/make-deploy.js:56`). The plan lists files in that order. Abort undoes adds with deletes, so it restores changed and deleted files first (`byRestoreOrder`, `src/make-deploy.js:60`). See [Dependency changes](#dependency-changes) and [Emptied top-level folders](#emptied-top-level-folders).
- The digest covers everything except the plan path. Apply re-plans, and the digest, the commit and the free tag number must all still match.

## Entry files last

Captain's strategy, 2026-11-09, for deploys to come: it is much faster when `src/App.tsx` and `src/main.tsx` are added after the rest, so Make never compiles a half-written app. RWS also stopped twice on `src/legacy/src/utils/apis/index.jsx` (write 86), which imports `src/mocks/recordedApi.ts` (write 109): Make's build hung and dropped the file channel while an importer existed without its module.

- Order (`orderPlan`, `src/make-deploy.js`; `importOrder`, `src/make-deploy-order.js`): non-entry new/changed files in import order (Tarjan components, then smallest path first among ready ones; a cycle is one unit in path order), then deletes, `package.json`, lockfiles, then the entry files in list order. Imports are read by regex from decoded text: static, dynamic, `require`, `import.meta.glob`; relative, `/x` and `@/x` (= `src/x`) resolve like Vite; packages are ignored. An unresolvable specifier is no edge.
- The plan records `entry` `{ list, files, mode, unwire }` (`entryPlan`); the list comes from `--entry` (dry run only, default `DEFAULT_ENTRIES`); apply re-plans with the reviewed plan's list. There is no committed deploy config for it: `.figma-cli/deploy-ignore` is a path ignore list and cannot carry it.
- Mode `two-batch` (every entry file is an `add`, not an override): `writePlan` writes batch 1, reconciles that scope, saves it with `finish(..., { batch: true })` (title `deploy <sha7> (batch 1)`, receipt `batchSaved`), then writes the entries and saves the final version over only the entry paths. `startVersion` is the saved version the remaining writes start from (`batchSaved` or `makeBefore`). `--abort` refuses after `batchSaved` (a saved version cannot be undone here; restoring a Make version mid-deploy is out of scope). A batch save of unknown outcome is settled by `deployVerify` (`phase: 'batch1-save'`), which records `batchSaved` when Make holds main minus the entries, saved and clean.
- Mode `unwire` (an entry file is a `modify`): `entryPlaceholder(path)` (nothing imported from the app tree: a mounting `main`/`index`/`entry` calls `createRoot(...).render(null)`, any other is `App` returning `null`, exported by name and default), then updates, then the real entries, then one save. Placeholders are not planned writes: they are never in `completedWrites`; `classify` reports an entry holding exactly its placeholder as `unwired`, which resume rewrites and abort restores from the backup the placeholder write made. Mode `last` (only entries changed, or an override with new entries) only orders.
- Receipts: `phase` tells the phases apart (`unwire`, `updates`, `wire`, `batch1`, `batch1-save`, `batch2`); resume decides from Make's actual content, not from `phase`. `writeFiles` sorts by position in `receipt.plan.files`, so a receipt from before this change (no `plan.entry`, rank-then-path order) resumes in its recorded order and takes the plain path. PR 48's exact-hash write confirmation is untouched.
- UNVERIFIED live: the placeholder keeps Make buildable (react-dom is assumed present; no JSX so no runtime assumption) and a first deploy's batch-1 build with no entry files. Tests are offline fake Make only (`tests/make-deploy.test.js` "entry files last", `tests/make-deploy-order.test.js`).

## Root files and new top-level folders

The root refusal is figma-cli's own rule, not a proven Make limit. A new file's absence is proven by listing its nearest existing ancestor, never the project root (`_requireListableAncestor`, `src/make-client.js:542`). Read-only inspection of Lab Management Application (`YBej9OBlqmwTX236XolhZj`, Desktop port 9333, 2026-10-24): the single client VFS exposes `writeFile`, `deleteFile`, `createDirectory`, `deleteDirectory` and `fetchEntry`; `writeFile` and `deleteFile` only forward `{ type, path }` to the storage adapter's `writeBatch`, with no root check; `fileProtectionPolicy` was `none`; `fetchEntry` returned files for root `AGENTS.md`, `CLAUDE.md`, `.gitattributes`, `.mise.toml` and `package.json`, and null for `/README.md`, `/playwright.config.ts`, `/docs`, `/scripts` and `/tests`. So the client VFS could prove root absence. Whether a root create or delete persists through `createVersion` is `UNVERIFIED`: proving it needs a write. The guard is unchanged; repo-only and Make-only root paths go in the ignore list instead.

## Emptied top-level folders

The first LMA apply (figma-cli `8c9f907`, plan digest `1bb64dbf`, 79 add, 7 modify, 4 delete) stopped after 4 of 90 writes with `DEPLOY_WRITE_FAILED`: "Make cannot prove public/fonts/OFL.txt absent". The old order put `delete public/favicon.svg`, Make's only file in `public/`, before the adds. Make then dropped `public/` from its rendered tree, and the guard refuses a create whose top-level folder is not in the tree. Receipt `20261024T091126Z-YBej9OBlqmwTX236XolhZj-80c627d` holds those 4 writes (`.github/workflows/build.yml`, `.gitignore`, `index.html`, the favicon delete) with no version saved.

Two changes fix it:
- Deletes run after the new and changed files (see the write order above), so an apply never empties a folder that later writes need.
- `writeDurable(..., { baseFolders })` (`src/make-client.js:542`, `src/make-client.js:653`). A create below a top-level folder named in `baseFolders` may go ahead when that folder is missing from the tree, nothing at all is rendered at its name, and Make's `fetchEntry` finds no file at the path. The usual pre-write VFS, sandbox and tree absence check and the guarded tree refresh still run. The deploy passes the top-level folders of its planned paths (`baseFolders`, `src/make-deploy.js:64`). Each of those folders held Make files when the plan was built, because a new top-level folder is refused. So `--resume` of that receipt can create the `public/` files, and `--abort` can restore `public/favicon.svg`. Deletes keep the original guard. Root files and folders outside the plan refuse as before. The receipt format is unchanged.

Read-only live check on Lab Management Application (Desktop port 9333, 2026-10-24), after the stop: saved version `fac6269a…` still equals the receipt's `makeBefore`; the rendered tree's top level is `src` plus root files, with no `public`; `fetchEntry` is null for `public/favicon.svg` and `public/fonts/OFL.txt`. The guard refused `public/fonts/OFL.txt` with no base folders, allowed it with `.github`, `public` and `src`, and still refused `docs/x.md`. `classify` of the receipt read 4 paths at `after`, 86 at `before`, none `other`, and nothing unsaved outside the plan. The real `--resume` is the live proof, and no write was made for this check.

Tests: `tests/make-deploy.test.js:1781` replays the sequence through a fake Make that runs the real guard (apply, the 8c9f907 receipt resumed and aborted, new folders and root files still refused); `tests/make-tree.test.js:420` runs the real `writeDurable` with a top-level folder that appears again.

## LMA dry run (2026-10-24)

Read-only, against Lab Management Application at saved version `fac6269a…`, tree `9d2bb48a…`, with a scratch copy of `amelie-pierce/lma-design-prototype` main `8f70978` plus one local commit adding the ignore list. The origin URL and the merged-PR lookup for that local commit were stubbed; the Make read, install, build and admin check were real. Without the list the same main refused with 57 unsupported paths. With `/docs/ /scripts/ /tests/ /README.md /playwright*.config.ts /.gitattributes /.mise.toml /AGENTS.md /CLAUDE.md`: 0 unsupported, 68 new, 7 changed, 13 deleted, 63 excluded, base `first-deploy`, tag `make-deploy/0`. Nine of the deletes were Make's own `.figma/make/*` files (`dev.json`, `site.json`, `deploy` and others), so `.figma/make/` is now always excluded; adding `/.figma/make/` to the list (the same result as the built-in rule now gives) left 68 new, 7 changed, 4 deleted (`public/favicon.svg`, `src/App.tsx`, `src/index.css`, `src/vite-env.d.ts`) and 72 excluded. Make's saved version and pending count were unchanged afterwards.

## Folder changes during writes and deletes

For a new durable file, the client retains the complete rendered tree from its pre-write absence check. After Make accepts the VFS write, the shared tree traversal may reread once if a guarded row action sees a changed tree. It compares the fresh complete tree with that snapshot: only the written file and its missing ancestor folders may appear; existing paths, kinds, levels and row heights must remain. A durable delete (deploy deletes, abort removals, library replacement) retains its pre-delete tree the same way: only the deleted file and ancestor folders left with no rows beneath them may disappear, and nothing may appear. Other changes keep the original refusal. The VFS and sandbox byte checks still run, with the editor's when that file is already mounted (`src/make-client.js:568`, `src/make-client.js:635`, `src/make-client.js:673`, `src/make-tree.js:303`, `src/make-tree.js:341`). Fake-Make coverage runs the real `writeDurable` and `deleteDurable` through the guarded refresh: a new folder and an emptied folder continue, while an unrelated insertion or removal refuses (`tests/make-tree.test.js:375`). Tree-level tests cover the same cases (`tests/make-tree.test.js:165`, `tests/make-tree.test.js:210`). The deploy test at `tests/make-deploy.test.js:809` runs only the tree check from its hooks, beside a fake client, for twelve new folders.

## Dependency changes

Observed live on the scratch file (2026-10-15):
- Make runs its own install in the sandbox 1 to 2.5 s after a client write of `pnpm-lock.yaml` or `package.json`, and rewrites the lockfile to match `package.json`. It never reports busy and never lists the lockfile as pending. Writing the lockfile before `package.json` (the Hinge order) just makes Make put the old one back.
- `createVersion` commits a lockfile only when Make's client wrote it. When the last writer was Make's install, version 31 kept the old lockfile while the working copy held main's; the post-save content check caught it (`DEPLOY_SAVE_UNCERTAIN`, then `saved-drift` at `--verify`). A client write of identical content is enough for the version to keep it (version 32).

So the deploy (`src/make-deploy.js`):
- backs up each planned lockfile's start content before any write (`backupLockfiles`), because Make rewrites it as soon as `package.json` lands; `--abort` needs that backup. A lockfile that already equalled main's at the start has no original (`noOriginal`): it is not backed up, and abort leaves it as Make holds it;
- writes `package.json` after the other files and the lockfiles last, always through the client (`writeDurable(..., { rewrite: true })`, `src/make-client.js`), even when Make already holds main's content;
- waits until Make is idle after each dependency write (`waitIdle`: no busy editor or loading state, and the persistence state and dependency hashes unchanged for 10 s). Updated 2026-11-26: `waitIdle` returns the probe it settled on, and a lockfile written right after such a wait starts from the client-VFS hash in that probe instead of the plan's `beforeSha256` (`writeFiles`, `src/make-deploy.js`), because Make's own install has already regenerated the lockfile by then. Before this the first lockfile attempt always carried the plan's hash, was refused ("Make source changed; SHA-256 does not match.", 74 ms on scratch), and cost an idle wait plus a whole-project re-read before the real 2 s write (199 s on HS, 215 s on FD, 345 s on ACE, 386 s on ADM; scout report, 2026-11-26). The write keeps its hash precondition (the current hash), `rewrite: true`, the page-side expected-content guard and the pre-write agreement; only a file with no explicit `expectedSha256` takes the probe (resume and reconcile already pass Make's current hash). If the hash moves again between probe and write, the refuse, wait, re-read path below still runs. The whole-plan check the old retry did is made by `reconcile` and the save's planned-content check. One wait after the last dependency write: when nothing is written after it and the caller's next step waits for Make itself (`settles`: `reconcile`, or its own next write round), that last wait is skipped (about 11 s);
- when Make's state moves before a write (`MAKE_PENDING_CHANGED` from the client, nothing written) or a dependency write fails, waits and re-checks every unsaved path against the plan (`plannedState`). A confirmed dependency mutation whose tracker settlement timed out is recorded without replaying it when its planned content is present; other eligible failures can retry that path, at most three times (see [tracker-latency.md](tracker-latency.md));
- before the save, writes a planned dependency file Make regenerated again (`reconcile`), and stops without saving when Make keeps changing it after three rounds.

Paths outside the plan and unplanned content in other files still refuse. `--resume` and `--abort` accept a planned dependency file Make regenerated; abort restores it from its backup. After checking the plan and content, both wait for the exact listed pending set before further mutations. Abort restores other files first, then `package.json`, then lockfiles, using the existing idle wait and whole-plan check after each dependency write or delete and after a pending-state race (`src/make-deploy.js:1161`). It persists the restored list after each path and carries it across retry runs, including recovery of paths an older retry omitted from that list (`src/make-deploy.js:1094`). Abort marks the receipt `aborted` only when, for a normal deploy, the working copy has no unsaved content against the original saved version by the readiness rule (`unsavedEdits`: paths the inventory never reads and `.figma/make/` are skipped), or, for an override, the working tree equals the original served working tree; otherwise it reports the mismatch and leaves recovery open (`src/make-deploy.js:1238`). For a normal deploy, when only a lockfile Make's install changed before the deploy (no original backup) still differs, it names the path with its working sha256 and saved blob and stops without a rerun: let Make finish its install from `package.json`, check `make status`, and if the lockfile still differs restore the saved version from Make's version history (no hand edit); once it matches, one more `--abort` closes the receipt. Cross-run recovery does not count a path whose only apply write was uncertain as restored; when it is back at saved content it is listed apart as `restoredUncertain` in the receipt and the abort result. `--resume` can still write a lockfile that already holds main's content through the client so the version keeps it; a confirmed write is not replayed just because tracker settlement timed out. A normal dry run accepts a lockfile that Make's install rewrote to exactly main's content (`requireMakeReady`).

For durable CDP wait and timeout behavior during deploy writes, see [the command reference](../../../../REFERENCE.md#make-saving-modes-and-write-commands).

## Save and tag

- The save is `saveCheckedVersion(..., { listed: true })` (`src/make-client.js`). Make may list pending paths only from the plan. `createVersion` gets exactly Make's listed set. The saved tree must equal the checked working copy **by content**: in the live run, Make kept `100755` on the `pnpm-lock.yaml` it had rewritten, while the working-tree hash had guessed `100644`.
- Root `pnpm-lock.yaml` and `package-lock.json` are missing from Make's rendered tree, the same as dotfiles. Their durable read-back therefore uses client-VFS plus sandbox agreement (`TREE_HIDDEN_ROOT_FILES`, `src/make-durable.js`).
- After the save, a drift check runs over the whole root. Then comes the annotated tag `make-deploy/<n>` on the deployed commit (`pushTag`, `src/make-deploy.js:861`). Its message ends with the receipt's public JSON, which has no local paths. A remote tag under that number counts as this deploy's own, so as pushed, only when it tags the receipt's commit with the receipt's `deployId`; any other holder is a clash. This covers a push that reported failure after GitHub took the ref, and a `--verify` retry. `readGithub` parses that JSON for `make status`.

## Receipts and recovery

Receipts are `figma-cli/make-deploy-receipt@1` files in `~/.figma-cli/deploys/`, mode 0600. They are rewritten at every stage and embed the full plan. Backups are under `deploys/backups/<deployId>/`.

| stage | meaning | next |
|---|---|---|
| `writing`, `written` | no version saved | `--resume`, which needs every planned path at its before or after content and nothing else unsaved; or `--abort`, which restores from backups |
| `saving`, `save-uncertain`, `saved-unverified`, `saved`, `tag-pending` | createVersion may have run | `--verify` only; never save again |
| `saved-drift`, `tag-clash` | the version exists but is not the deploy | the next dry run plans from it |

`--verify` reloads the tab (`reloadPage`). It adopts a version that an unconfirmed save created only when that version's saved content equals `main`; any other version may hold Make edits, so verify fails and leaves the receipt's stage unchanged (never `saved-drift`). It checks the saved content against `main`, pushes a missing tag and appends `fresh-sandbox-verified`. When a version this deploy recorded no longer holds `main`, verify records `saved-drift`, so the receipt stops blocking; the next dry run plans from that version, or meets the make-ahead guard once Make has moved past it. A `tag-pending` receipt already passed the drift check at save time, so verify may push its tag when Make has changed since, provided head still equals the saved pointer.

## Live proof (2026-10-15)

Run on scratch Make `2X8cYvemgPmUJSZ5GWaeRB` and repo `amelie-pierce/figma-testing-workflow` only.
- First, `make mode team`: version 12 (`2c7ec87e…`). A dry run on the bot-commit `main` refused with `DEPLOY_UNREVIEWED`.
- A test pull request dropped the Make-only `@make-kits` dependency (`make install` refuses it) and changed one line. It was squash-merged as `fd6daad`.
- The dry run planned 3 modified paths, with the marker excluded.
- Apply wrote `package.json`, then stopped on `pnpm-lock.yaml` (`DEPLOY_WRITE_FAILED`). This led to the write-order and hidden-root-file fixes.
- `--resume` wrote the remaining path. Make saved version 13 (`9f09f649…`), but the old tree-SHA check failed on the lockfile mode (`DEPLOY_SAVE_UNCERTAIN`), which led to the content check.
- `--verify` passed after a reload, with `fresh-sandbox-verified`, and pushed `make-deploy/0`. `make status` then read `in-sync` against that tag, and a new dry run found nothing to deploy.
- `make mode solo` restored solo mode: version 14 (`2c27a9b9…`), whose tree `325a77ff…` equals `main`'s tree exactly.
- Dependency change, scratch PR 10 (`tiny-invariant`): the first apply wrote all 5 paths but version 31 kept the old lockfile (see [Dependency changes](#dependency-changes)). After the fix, a dry run planned only `pnpm-lock.yaml` from that version; apply saved version 32 (`make-deploy/4`) and `--verify` passed.
- Dependency change, scratch PR 12 (`dequal`), one uninterrupted apply: lockfile backup, 2 source files, `package.json`, `pnpm-lock.yaml`; version 33, `make-deploy/5`; `--verify` passed with `fresh-sandbox-verified`.
- Abort was proven live on the same scratch file with main `dd6d947`: an interrupted 12-path apply wrote `package.json` and `pnpm-lock.yaml`, then `--abort` restored all 12 paths without saving. Receipt `20261016T023848Z-2X8cYvemgPmUJSZ5GWaeRB-dd6d947` ended `aborted`; saved version `ce5d426` was unchanged, pending was 0, and working and saved trees both equalled `f366521` (`src/make-deploy.js:1080`, `tests/make-deploy.test.js:1345`).
- A second interrupted apply and abort on the same scratch file proved retry bookkeeping: receipt `20261016T024442Z-2X8cYvemgPmUJSZ5GWaeRB-dd6d947` held six restored paths after the first abort was interrupted and 12 after `--abort` was rerun. It again ended with pending 0 and working tree `f366521`, equal to the unchanged saved tree (`src/make-deploy.js:1094`, `tests/make-deploy.test.js:942`).
- Not proven live: a tag clash. Integration tests cover it.

Tests: `tests/make-deploy.test.js` uses a stateful fake Make, fake `gh` and `pnpm`, and local bare repos. Also see `tests/make-durable.test.js` and `tests/make-project.test.js`.

## Guarded re-save (Updated 2026-12-04)

A `saved-drift` verify may re-save exactly the pending planned additions when the saved pointer and tree match the receipt, working and saved trees agree, deployed content matches, and each pending hash matches the plan (`src/make-deploy.js:1717`, `src/make-client.js:1562`). The receipt records the attempt before the save to prevent replay; the new version is adopted only after the unchanged tree, empty pending set and head/pointer equality are checked. Verify checks head equality for every deploy (`src/make-deploy.js:1334`). This recovery remains UNVERIFIED live; tests use fake Make only.
