# The Living Score (OPERATION THE LIVING SCORE)

Foundations merged 2026-12-13. The canvas (silhouettes, ghosts, playhead) is
described under "The canvas" below; the Producer's use of the score is the next
milestone.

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

## The canvas (ticket 2D)

- One column per lane that has clips (all 8 lanes, both banks), in lane order,
  with bank letter, role glyph, written role and role colour. Inside a bar row
  time runs left to right in quarter-beat cells. Everything drawn comes from
  `buildScore` (`score-model.js` calls it; `score-draw.js` only paints bytes).
  Nothing in the canvas computes timing, levels or peaks, and nothing calls
  `session.apply`.
- Mapping (also in the score's Legend): height = peak level digit (a hairline is
  a clip that is inaudible), opacity = density digit, nothing = no clip, hatch =
  a clip whose peaks have not loaded ("not loaded", never silence), dimmed =
  muted or not heard because another lane is soloed. A not-heard lane is read
  with one extra `buildScore` over an unmuted shallow copy of the project so
  what is written there can still be shown; the real state is never touched.
- Words (the matrix's words, over the silhouette), drum onset ticks (labelled
  estimate), a Words | Waves | Combined control (default Combined), ghost
  toggles (a lane drawn faintly, in its own colour, behind the other columns;
  default none; Arrangement only) and an Arrangement | Source switch (Source is
  each stem's own file from its start; no words, ghosts or cue there).
- The playhead runs on the HOST window's animation frame only while playing.
  It highlights the bar row and draws a line at the position within it, and
  follows only if the musician has not scrolled for 3 s. A bar number moves the
  play cue through the ruler's own `setCue`; it is not an edit.
- Rebuilds are debounced to one per host animation frame (session and lyric
  changes), never on scroll, pointer move, or during a column-edge drag. Only
  rows in or near the viewport are canvases, sized with the host window's
  devicePixelRatio.

## The Producer reads the score (ticket 2E-1)

- **Browser.** `producerScoreFor` (`js/arrangement/score-reasons.js`) builds
  `toProducerScore(buildScore(state, {mode: 'arrangement', resolution: 'bar'}), {includeWords: false})`
  at send time, with the canvas's own `peaksFor` and `wordsFor`. It sends it as
  `score` on `/api/producer/agent`, `/converse` and `/creative`. No clips or a
  builder error means no field, and the message is still sent.
- **Server.** `producer_score.py` enforces the payload, and the browser is not
  trusted:
  - A score over 8192 bytes is refused (`SCORE_TOO_LARGE`, 413).
  - `sanitize` rebuilds the score from an allow-list. Header fields are closed
    sets, and cell strings are digits and `.` only.
  - Phrase text survives only when `allow_words` is the resolved model's
    `heardWords`. Since 2E-2 that follows the owner's saved lyrics setting
    (see "Lyrics privacy (ticket 2E-2)" below).
  - A malformed score is dropped and the turn goes on.
  - A lane with no stem role is kept as `unknown`.
- **The model sees** `render()`: a SCORE block of at most 1500 characters,
  with 1-based bars, the lane ids the tools use, phrases, free vocal space and
  notes. The agent gets `read_score(from_bar, to_bar)`, at most 32 bars, from
  the sanitized score only.
- **The response** carries `context`, the exact SESSION text, and
  `scoreUsed: {bars, cellBars, reduced, words}` or null.
- **Disclosure.** `scoreUsedLine` builds the line under the reply only from
  `scoreUsed`: "Read the Living Score: N bars, timing only", "Living Score not
  used", or "No Living Score yet (no clips)". It names any reduction and any
  unmeasured stems.
- **`explainOpening(matrix, {lane, fromBar, toBar})`** returns `{facts, sentence}`.
  - `kind` is one of `vocal-opening`, `instrumental-opening`, `full-break` or
    `unknown`.
  - Other lanes are described only as busy (mean density 6 or more), sparse,
    silent (measured), not measured, or muted.
  - A missing transcript is never called silence.
  - The sentence is built from facts only, never from model text. Call &
    Response will use it.
- **Evidence.**
  - Python: 142 passed. The 4 `test_creative_move.py` failures predate this
    change.
  - Frontend: 976/976.
  - A payload built by the real `toProducerScore` survives `sanitize`, and
    words survive only when allowed.
  - Not yet seen: the disclosure line in a browser with a model answering.

## Lyrics privacy (ticket 2E-2)

- **The setting.** The owner chooses Timing only (`off`, the default), Local
  models only (`local`) or Local and cloud (`local-cloud`) under "Lyrics to the
  model" in the Producer chat.
  - It is saved by `PUT /api/producer/privacy` as `producer_privacy.json` in
    the data dir.
  - A corrupt file reads as `off`.
- **One decision.** `producer_privacy.words_allowed` runs against the model
  actually resolved. Converse, the SESSION heard words, score phrase text,
  `read_score` and `track_sections` all use it.
- **The tool route.** It gets words only under `local-cloud`. This
  restriction is temporary and conservative. A tool can copy a lyric into a
  lane name, and a later cloud turn reads lane names. The follow-up ticket is
  to stop lyric text reaching lane names, or to scrub them before a cloud
  turn, so that `local` gives a local model the full tool route. Until then,
  `local` keeps the tool route timing only.
- **Disclosure.**
  - Responses carry `privacy: {lyrics, wordsSent, reason}`, computed from the
    finished messages, and `scoreUsed.wordsReason`.
  - The line under a reply names the reason, and the model when lyrics were
    sent.
  - Until the saved setting has loaded, the control shows no choice and says
    timing only.
- **Never audio.** A test inspects the real outgoing model payload.
- **Evidence.**
  - Python: 174 passed and 7 skipped across the six producer files.
  - Frontend: 987/987.
  - `tests/browser/producer_privacy.js`: 71/71. It covers every setting with a
    local and a cloud model, using a fake daemon that records what it received
    (port 8814, throwaway data). Lyric text reached the daemon exactly when
    `wordsSent` was true, and never audio, URLs or paths.
  - Not yet run: a real model, end to end. That is for the owner's listening
    session.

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

- Canvas, 2026-12-13: Words view rows grow to fit the words; Combined and Waves
  rows are a fixed 72 px, so a bar with many words in a narrow column clips the
  overflow (the cell's label still lists every word). Chromium only.

- Space in the popup starts playback in the main window (proven with muted
  audio); whether it sounds right is the owner's listening check.
- Chromium only; Firefox and Safari are untested.
- An unknown `beat_sync` tempo throws for the whole matrix (the project
  already rejects that state).
- The matrix's lane `gaps` are word gaps; only the Producer payload's gaps
  also require silence.
