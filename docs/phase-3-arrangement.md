# Phase 3 · Arrangement and snapshots

12 December 2026. The open Studio tab keeps the code it loaded. **Save any unsaved work before restarting the server or refreshing.** A restart is needed for the new API routes. Reopen the saved arrangement afterwards. Undo history starts fresh.

## Try it

- In Arrangement, project controls and Bring in stems sit above the transport. Undo one and Redo one move a single edit or batch. The separate counts show how far you can step. Hover the buttons for the next operation.
- In Producer & Crate, choose Producer and Expand. Escape collapses the overlay. On a phone use the top-bar button. Switching to Performance brings its Producer back. Crate loads still target Performance.
- Each clip shows its source title and live stem label or role. Select a short clip for its details. The lane badges identify the bank and the role independently. B means Bass, V Vocals, O Other, P Percussion and D Drums. A mixed lane has no single role.
- In Performance, choose a Library recording and open Import My Stems. Choose a single role and a WAV, then import one stem. In Library, open Stems on that recording and use the individual file in Arrangement. A four-file import still needs all four ordinary roles. A single import never starts separation. The owner supplies the role and alignment.
- Save the arrangement once. Open Snapshots, name slot 1 and save it. Edit the mix and save slot 2 under another name. The main save stays unchanged. Replacement and deletion ask for confirmation. Slots belong to that saved project ID and survive reopening.
- Select up to 30 seconds on the ruler, then use Compare selected bars. Eclipse offers a downloadable HTML page containing audio. Both versions need the same tempo and meter as the current project. Lane scope follows the edit selection. The render from frame zero through the selection plus limiter lookahead must fit 90 seconds.
- Recall applies one validated edit through the existing history. Missing media, a changed project or insufficient space for both the new buffers and Undo prevents recall. A recall that changes nothing adds no step. Audio stays out of snapshot JSON and chat.

## Checks

The isolated copy used a synthetic two-recording fixture on loopback. The live session was left running. Browser tests used muted Chromium.

- Frontend suite passed 1,522 tests with one optional saved bounce fixture absent. The final targeted run passed 103 tests.
- Arrangement storage passed six Python tests. Single and four-stem import passed 31.
- Full House passed 54 checks including editing, transport, export, Producer and accessibility. The desktop and mobile Studio journeys passed 39 checks each. Stem Desk passed eight offline signal checks.
- Run tests/browser/snapshot_journey.js with the scratch URL and output directory after full_house_daw.js. It exercises a populated project at 1280 × 800, 2048 × 1280 and 390 × 844, draft continuity, expansion, the mobile sheet, two saved versions, reopening, comparison, single-step recall and a missing-media control.
- Run tests/browser/single_stem_journey.js with the scratch URL. It attaches Other and Percussion beside an existing quad, reads the audition route, places, undoes, redoes, saves, reopens and exports both. Both exports were finite and non-silent. These measurements do not establish musical quality.

## Static assets

117 uncompressed files total 2,012,580 bytes, up 23,996 bytes and two files from Phase 2. The additional code covers snapshot controls and staged recall, live lane and clip identity, single-file imports, history labels and the shared sidebar.

| Largest files | Bytes |
| --- | ---: |
| arrangement-producer.js | 228,604 |
| arrangement-panel.js | 131,127 |
| SignalsmithStretch.mjs | 113,867 |
| stem-desk-panel.js | 88,126 |
| realtime-engine.js | 69,356 |
