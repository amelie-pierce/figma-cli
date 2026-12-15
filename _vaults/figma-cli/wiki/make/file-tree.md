---
title: Make file-tree row classification
description: How the DOM-only Make file tree tells file rows from folder rows, across the older and current Make layouts, and what still refuses.
date: 2026-12-15
---

# Make file-tree row classification

`make files`, the tree scans behind writes, deletes and `make deploy`, and editor selection all read Make's virtualized Files tree through `treeDOMAction` in `src/make-tree.js:88`, serialized into the page. Its `inspect()` (`src/make-tree.js:89`) turns every `[role="treeitem"]` row of the one visible `[data-testid="virtualized-file-tree-container"][role="tree"]` into `{ name, kind, level, top, height, expanded }`.

## Which control makes a row a file or a folder

Each row must carry exactly one kind of control (`src/make-tree.js:121`):

- Folder: `button[aria-label^="Folder "]`, the same in both layouts.
- File, older layout: `[data-testid="code-file-item"]`.
- File, current layout: `button[aria-label^="File "]`. Current Figma Desktop no longer sets `code-file-item`; the file row is a button labelled `File "<name>"`, built like the folder button (observed read-only on 2026-12-15).

The older selector is tried first, so the older layout reads as before. A row with both a file and a folder control, or with neither, still throws `Ambiguous Make file tree row type.` and the whole read fails before any click. The label check after it (`src/make-tree.js:128`) still requires the chosen control's `aria-label` to be exactly `File "<row aria-label>"` or `Folder "<row aria-label>"`.

The editor read path's ancestor check in `src/make-client.js:258` refuses an ancestor row that carries either file marker.

Tests: `tests/make-tree.test.js` runs the real page script against a fake DOM in both layouts (`layout: 'legacy' | 'current'`) and refuses rows with both or no controls in each (`rowControls`). The fake answers only the exact selectors the script uses, so a new selector must be added to the fixture deliberately.

## Not yet verified in the current layout

- UNVERIFIED: the selected-file marker. Selection success is read as `aria-current="page"` on the row's control (`src/make-tree.js:147`), and the editor read path looks for `[data-testid="code-file-item"][aria-current="page"]` (`src/make-client.js:190`). The 2026-12-15 capture had no row with `aria-current` or `aria-selected="true"`, although a file was open in the editor, and it did no clicks. Durable reads and writes use the filesystem bridge and never select a file (see [filesystem-bridge.md](filesystem-bridge.md)), so this affects only the editor fallback.
- A folder whose children are still loading shows a `lazy-folder-loading-spinner` where the caret was; it keeps its `Folder` button, so it is still a folder (expansion waits are in [size-and-timeouts.md](size-and-timeouts.md)).

## Capturing the row structure

A hidden Desktop tab does not render the tree. Read it inside the client's own operation wrapper (`MakeClient._operation`, which turns on focus emulation, `src/make-client.js:405`) and dump only tag names and `data-testid`, `role` and `aria-*` attributes. Never dump file contents.
