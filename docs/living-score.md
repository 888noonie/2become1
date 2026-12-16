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
  a bar-resolution Arrangement score (4096 bytes for timing only, 8192 when including words)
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
- **The tool route.** It gets words wherever `words_allowed` allows them, so
  `local` gives a local model the words here too (2E-2 follow-up, 2026-12-16).
  A tool could copy a lyric into a lane name, and every later turn reads lane
  names under whatever setting holds then (a cloud model after a switch to
  `off` included). So on every turn that has words (`namesLocked`),
  `lane_name` is not offered and is refused if called
  (`NAME_WRITING_CONTROLS`). A turn without words cannot write a lyric. It is the only control whose free text a later
  model reads back; saved arrangement names never reach a model. Earlier
  Producer replies follow the same decision and never go to a cloud model.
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


## Producer session controls (15 December 2026)

In Arrangement, open Producer and use Jam for a free-form model prompt.
The session controls reset on refresh. Full track production and automatic
application start off. The total memory limit starts removed.

- **Produce full track in Jam** requests a reviewed draft including your
  existing clips in the 32-clip allowance. The scratch measurement covers
  the opening. See [the composition contract](abracadabra-0-contract.md).

- **Apply new Producer compositions and edit ideas automatically** applies a
  validated composition, proposal or control idea through Hear it. Enable it
  before sending. Clearing it while waiting prevents automatic application.
  Hear mine compares with the previous arrangement. Keep and Reject stay
  available. This setting neither starts playback by itself nor grants access
  to confirmation or owner controls. Each prompt still runs a bounded turn.
- **Remove the total Arrangement memory limit** bypasses the combined decoded
  audio checks for loads, staged commits and snapshot restoration. Per-stem
  ceilings and the Performance desk stay unchanged. Save before large loads.
  A browser can run out of memory. Clearing the box restores checks on future
  loads without evicting existing buffers.
- With Thinking enabled, **What I checked** expands when tool steps arrive in
  the completed answer. These are tool reports. The Studio does not stream
  private reasoning.
- A long score can drop phrase text to fit the server allowance even when
  transcription is visible. A separate lyric tool can still supply words under
  the saved privacy setting. The reply reports both facts independently.

### Developing an existing vocal take

In Arrangement chat, use **Inspect 40 · 4 · 480** for a local timing
reading. The ruler counts 960 ticks per beat. This reports unmuted clips,
their source seconds and rates, and entrances within the next beat.
Clip presence alone cannot prove that a singer is audible.

In Jam, **Develop 40 · 4 · 480** selects the most recent vocal entrance
still covering the position. Equal starts from different sources require a
clearer position. The proposal keeps the backing and the selected vocal
stem set. It omits the other vocal clips from a separate version. It may
repeat whole clips in the freed windows, preserving rate, fades, pitch and
lane. Local choices favour variety and available transcript phrase timing.
No new library search, separation, model call or audio render is required.

**Develop 40 · 4 · 480 with model keep the returns sparse** gives Ollama
one structured choice over the available windows and up to four candidates
per window. The selected model receives your direction, the solo flag and
numeric timing, coverage, activity, gain, pitch and phrase counts. Missing phrase counts can reflect
a missing transcript. The model can leave space or select a return and
attenuate it by up to 12 dB. Studio checks every choice and dry-runs the
commands. **Save separate version** creates a new arrangement without
changing the live project, audio, Undo history or current save target.
A newer request or edit invalidates that button. A server predating the
model route falls back to the local proposal and reports that change.

Try `Develop 40 · 4 · 480 with model Keep it spacious. Delay one return by half a beat if it fits.`
Each opening reports the fraction covered by unmuted drums and bass clips.
Coverage describes placement only. A clip can contain silence. The model can
delay a return by half a beat or one beat if the whole clip still fits.
Check the proposed bars, delays and clip gains before saving. The model
interprets creative instructions such as how many returns to delay, while
Studio enforces the timing bounds. For DeepSeek Flash 1214 Cloud, Develop
sends Thinking Off explicitly even before model discovery finishes.

Develop with model sends early and late density estimates for each opening
and candidate vocal. These average the Living Score density digits (0–9)
over the bars touching each half, sharing the middle bar for odd counts.
Each backing bar uses the busiest overlapping unmuted backing lane.
Empty backing bars count as zero. A missing reading on a contributing
lane makes that half unknown. Vocal readings describe the original lane
and can include adjacent clips in boundary bars. These estimates guide
spacing without sending audio or transcript text.

### Developing a solo vocal

In Jam together, try `Develop 40 · 4 · 480 with model Recut two responses.
Delay one by half a beat.` Choose a marker inside the vocal you want to
protect. For a single vocal source, every clip at the marker stays intact.
Develop treats unmuted vocal clips of one beat to two bars and existing
octave-down clips of at least one beat as possible responses. These are
heuristics. Longer leads stay intact unless already pitched down an octave.

Each option keeps the opening or ending within the original clip window.
The split prefers a gap between timed words near the midpoint. Without
one it uses the midpoint unless that crosses a known word, in which case
the clip is skipped. No transcript means a midpoint can split a word.
Unshifted clips also offer a low octave. Unselected responses stay put.
The local version alternates cuts without calling a model. Save separate
version writes a new arrangement with the original clip count.

### First message after opening an arrangement

Inspect, Develop and new Producer model requests synchronise Lyric Lens
before reading the score. They wait for pending local transcript reads for
the current vocal sets, even with the Lens closed. Stop cancels the turn's
wait. The shared read can still populate the score. No transcription starts.
An absent or failed read leaves the clip without timings unless previously
saved words are available. Inspect reports mapped word counts per vocal clip.
The existing lyric sharing setting still governs ordinary chat. Develop
sends numeric choices and the musician's direction only.
