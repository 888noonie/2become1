# The Living Score (OPERATION THE LIVING SCORE)

Foundations merged 2026-12-13. The canvas (waveforms, ghosts, playhead) and the
Producer's use of the score are the next milestone.

## What exists

- **One lyric truth.** `listening.for_track` prefers the Lyric Lens words for
  the track's vocal stem set: the owner's override, then the cached computed
  Lens transcription. `stem_lyrics.stored_words` is read-only; it never
  transcribes. `analysis["wordsSource"]` is `lens-owner`, `lens-computed` or
  `listening`. Owner words are available at any length; a machine transcript
  keeps the six-word floor, and a short machine Lens transcript never replaces
  a longer listening transcript. One `env` governs the whole read. Who may see
  words is unchanged (see AGENTS.md, The conversational Producer).
- **score-matrix/v1** (`js/arrangement/score-matrix.js`). A pure module:
  `buildScore`, `scoreDetail`, `toProducerScore`. Per lane and cell it keeps a
  peak digit and an activity density digit, reading every peak bucket in the
  window. Peaks are looked up as `peaksFor(asset.bufferReference)`, the
  Studio's own cache; a section cut is indexed from its own first sample, and
  words keep absolute file seconds. A missing reading is `.` with `NO_PEAKS`,
  never silence; a muted lane says `MUTED` (`m: 1` in the payload). Gaps are a
  vocal-lane reading and need level 0 and density 0. `toProducerScore` is
  words-free unless `includeWords: true`, refuses a seconds grid
  (`GRID_NOT_BARS`), and reduces in labelled steps (phrase text, merged
  phrases, 2-bar, 4-bar cells) before it gives up. Everything is labelled
  "estimated from peaks and project state". Nothing consumes it yet.
- **The pop-out window** (`js/living-score/score-window.js`,
  `score-columns.js`, `styles/living-score.css`). Opened from the Lyric Lens
  section. One JS realm: the node built by the main page moves into a
  same-origin popup (name suffixed per page load), or docks in the page when
  the popup is blocked. Never two instances. The popup forwards only Space and
  undo/redo to the Arrangement's own functions and never creates audio. Word
  columns per vocal stem set on one bar axis; empty bars stay ("no words",
  never "silent"); columns resize from either edge; widths are view state in
  localStorage, never ProjectState. The score shows at most 512 bars and says
  so.

## Evidence

- Integration branch `integration/living-score-foundations`: frontend suite
  1617 pass / 0 fail (with the untracked `tests/fixtures/*.wav` present;
  without them the four `bounce-artifact` tests fail on ENOENT); targeted
  Python 183 pass, 7 skipped; the 4 `test_creative_move.py` failures are
  pre-existing on `main` (`9d3a36a`) and unchanged.
- Browser: `tests/browser/living_score.js` (popup, dock, blocked fallback,
  undo/redo and Space from the popup, navigation, reload) and
  `tests/browser/lyric_lens.js`, both on a scratch port with a copied data dir.
- Reviews: `docs/living-score-research.md` (contract and risks),
  `docs/living-score-phase1-qa.md`, `docs/living-score-foundations-qa.md`
  (adversarial audit; its BLOCKER and follow-ups are fixed).

## Static assets

`studio_static` 120 files / 2,051,360 B -> 124 files / 2,133,067 B
(+4 files, +81,707 B). New: `score-matrix.js` 52,857, `score-columns.js`
11,581, `score-window.js` 9,593, `living-score.css` 5,000; the rest is small
edits to `arrangement-panel.js`, `lyric-source.js` and `index.html`. The
score matrix is large because it carries its contract as comments; it is not
loaded by any page yet.

## Known limits

- Space in the popup starts playback in the main window (proven with muted
  audio); whether it sounds right is the owner's listening check.
- Chromium only; Firefox and Safari are untested.
- An unknown `beat_sync` tempo throws for the whole matrix (the project
  already rejects that state).
- The matrix's lane `gaps` are word gaps; only the Producer payload's gaps
  also require silence.
