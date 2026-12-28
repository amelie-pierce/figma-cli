---
title: Make file-tree row classification
description: How the DOM-only Make file tree tells file rows from folder rows, across the older and current Make layouts, and what still refuses.
date: 2026-12-28
---

# Make file-tree row classification

`make files`, the tree scans behind writes, deletes and `make deploy`, and editor selection all read Make's virtualized Files tree through `treeDOMAction` in `src/make-tree.js:88`, serialized into the page. Its `inspect()` (`src/make-tree.js:89`) classifies each visible tree row and records its name, kind, level, position, expansion state and selection state.

## Which control makes a row a file or a folder

Each row must carry exactly one kind of control (`src/make-tree.js:121`):

- Folder: a button labelled with the folder name, the same in both layouts.
- File, older layout: a control identified by its test ID.
- File, current layout: a button labelled with the file name, parallel to the folder button. The older file test ID is absent in the current Desktop layout (observed read-only on 2026-12-15).

The older file marker is tried first, so the older layout reads as before. A row with both a file and a folder control, or with neither, still refuses the whole read before any click. The label check after it (`src/make-tree.js:128`) still requires the chosen control's label to match both the row kind and name exactly.

The editor read path's ancestor check in `src/make-client.js:258` refuses an ancestor row that carries either file marker.

Tests: `tests/make-tree.test.js` runs the real page script against a fake DOM in both layouts (`layout: 'legacy' | 'current'`) and refuses rows with both or no controls in each (`rowControls`). The fake answers only the exact selectors the script uses, so a new selector must be added to the fixture deliberately.

## Rows that mount late (Added 2026-12-28)

"Make file tree is incomplete: missing or overlapping virtualized rows" can be a
reading fault, not a changed tree. After a folder click the list can grow before
React mounts all its rows. `scanTree` used to continue its pass from such a
half-mounted viewport; the next scroll step went past the missing rows and the
finished scan had a gap. The expand action now waits until the viewport is fully
mounted (`fullyMounted`), and a pass that still sees missing rows starts again
from the top. A tree check after a write also re-reads once on this error
(`TREE_UNSETTLED`), then fails closed. Reproduced only against the fake DOM
(`tests/make-tree.test.js`); that this is what stopped the live writes of
2026-12-28 is UNVERIFIED. Callers no longer depend on it: see
[write-cost.md](write-cost.md), "Confirmed batches".

## Not yet verified in the current layout

- UNVERIFIED: the selected-file marker. Tree selection checks the control's current-page attribute (`src/make-tree.js:147`), while the editor path still looks for the older file marker with that attribute (`src/make-client.js:190`). The 2026-12-15 capture showed no selected row although a file was open in the editor, and it did no clicks. Durable reads and writes use the filesystem bridge and never select a file (see [filesystem-bridge.md](filesystem-bridge.md)); selection uncertainty affects editor read fallback and diagnostics.
- A folder whose children are still loading shows a spinner where the caret was; it keeps its folder button, so it is still a folder (expansion waits are in [size-and-timeouts.md](size-and-timeouts.md)).

## Capturing the row structure

A hidden Desktop tab does not render the tree. Read it inside the client's own operation wrapper (`MakeClient._operation`, which turns on focus emulation, `src/make-client.js:405`) and dump only tag names and `data-testid`, `role` and `aria-*` attributes. Never dump file contents.
