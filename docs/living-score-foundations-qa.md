# Junior 3 — adversarial QA, Living Score round 1

READ-ONLY review. No file in any of the three worktrees was edited, created or deleted
(`git status` of each worktree at the end of this review is identical to the start; my
tests live under `/tmp/claude-1000/s/653797215754/scratchpad/qa2/` and import the worktree
modules by absolute path). No server was started, port 8765 was not used, and
`~/.local/share/2become1` was not touched. Targeted suites only (never the full pytest suite).

Evidence scripts (re-runnable):

| file | what it proves |
|---|---|
| `qa2/adv-score-matrix.test.js` | 7 tests: section offset (level/density, NO_PEAKS, false gap), detail window, muted lane, beat_sync, determinism/size |
| `qa2/adv-score-matrix-2.test.js` | 2 tests: seconds-grid payload labelled as bars, onset cap |
| `qa2/adv-lyric-truth.py` | 7 tests: clear/fallback, no stems, section summaries, corrections + Lens, env mismatch, describe gating |
| `qa2/adv-lyric-truth-2.py` | 1 test: short machine Lens transcript hides words the analysis had |
| `qa2/adv-score-window.test.js` | 6 tests: interval leak, no AudioContext, mid-drag close, forwarded keys, "silent" label, 512-bar cut |

Baselines I ran unchanged: score-matrix worker suite 39 pass; lyric-truth `test_lyric_truth.py`
12 pass, `test_stem_lyrics.py`+`test_listening_room.py` 33 pass/6 skip, `test_producer_models.py`
34 pass, `test_producer_agent.py` 57 pass/1 skip; window `living-score.test.js` 20 pass,
`arrangement-panel`/`lyric-source`/`lyric-lens`/`vocal-map` 45 pass. So nothing here is a broken test.

---

# 1. `/home/richardn/2b1-score-matrix` — VERDICT: **REJECT**

## BLOCKER — a clip cut from a section is read at the wrong source position (level, density, onsets, and false gaps)

**Where:** `src/twobecomeone/studio_static/js/arrangement/score-matrix.js:131`
(`this.sourceStartSec = this.sectionStartSec + clip.sourceOffsetSec`), consumed at
`:366-369` (arrangement cells), `:483-484` and `:501` (onsets), and therefore `:594` (gaps).

**The mistake.** `peaksFor(asset.bufferReference)` does not return the peaks of the whole stem.
`bufferReference` is the *cut* URL (`.../audio?name=vocals&start=58.5&duration=60`), and the DAW
computes its peaks over the decoded buffer:

- `daw-session.js:351` decodes `asset.bufferReference`;
- `daw-session.js:557-563` `#publish` → `computePeaks(record.channels)` — the record is the
  decoded *cut*;
- `render-plan.js:105-106` indexes the decoded buffer with `clip.sourceOffsetSec * sampleRate`;
- `arrangement-panel.js` `drawWaveform` reads `peaks` at `clip.sourceOffsetSec * SAMPLE_RATE`.

So in the peaks array, 0 s is the **cut's first sample**, and `sourceOffsetSec` is **already
cut-relative** (`producer-intent.js:622`: `inPoint = passage.startSec - cutStart`).
`vocal-map.js:75` is right to add `section.startSec` — it is comparing against transcript words in
*absolute* file seconds. `score-matrix.js` copies that addition into the *bucket index*, so it
reads `section.startSec` seconds too late.

**Scenario and evidence.** Same 20 s cut, loud only in its first 4 s; three lanes: a full-length
asset, a cut at 0, a cut at 9 s (`adv-score-matrix.test.js`):

```
full level: 88 density: 99
section@0 level: 88 density: 99
section@9 level: 00 density: 00 notes: []      <-- -1 dBFS audio read as silence
```

and with a cut at 60 s of a 20 s window the whole lane becomes `NO_PEAKS`:

```
level: .. notes: [ 'NO_PEAKS@0' ]
```

and the worst outcome — the Producer is offered space that is really sounding
(`adv-score-matrix.test.js`, cut at 4 s, words on beats 0-4, beats 4-8 loud):

```
level: 80 density: 90 gaps: [{"startBeat":1.6,"endBeat":8}]
payload gaps: [[0,1,2]]          <-- "no words" on a bar at -1 dBFS
```

**How reachable:** *Bring in* with a start offset (`arrangement-panel.js:2141-2142`, the UI has a
"from" field and the worker's own browser test brings in at 30 s) and **every Producer passage**
(`producer-intent.js:626,733` `section: {startSec: cutStart}`). The full-length path
(`section: 'full'`) and `startSec = 0` are the only safe ones — which is exactly why the worker's
tests pass.

**Why the tests missed it.** `tests/frontend/score-matrix.test.js:202-219` feeds *one* peaks array
(standing for the whole file) to all three cases including `section: {startSec: 10}` and asserts
"the section origin is part of the source window". That test encodes the wrong model of
`peaksFor`, so it must change with the fix.

**Suggested fix:** keep two origins. For bucket indexing use cut-relative seconds
(`clip.sourceOffsetSec + beatsToSourceSeconds(...)`); for words/`sourceStartSec` keep
`section.startSec + sourceOffsetSec`; in `detectOnsets` convert a bucket time to absolute
seconds by adding `sectionStartSec` before `toBeat`, otherwise the bucket index and the beat map
disagree by the same amount. Add the invariant test: the same audio read through a full asset and
through a cut at N s must give identical level/density strings (my test 1 is that shape).

---

## Normal-use defects

### N1 — `scoreDetail` returns the whole lane, and its gaps are clamped to the wrong origin
**Where:** `score-matrix.js:594` (`gapsOf(gapSpans, phrases, extentBeats)`), `:974-975`
(`extentBeats: windowBeats`, `fromBeat: start`).
`scoreDetail(lane, from=8, to=12)` builds 16 quarter cells for the window (correct) but:

- `words` and `phrases` are **not** filtered to the window — every word in the song comes back;
- `gapsOf` clamps spans to `[0, windowBeats]` — the window's *length*, not its start — so a gap at
  beats 1.2-4 is returned for a read of bars 3-4.

Evidence (`adv-score-matrix.test.js`):

```
detail cells: 16
words: [{"w":"early","startBeat":0.4,...}]          <-- outside 8..12
gaps: [{"startBeat":0,"endBeat":0.4},{"startBeat":1.2,"endBeat":4}]   <-- outside 8..12
```

**Fix:** clamp/clip gaps and onsets to `[start, start + windowBeats]` and filter words/phrases by
`startBeat`/`endBeat` against the same window; pass `fromBeat: start, extentBeats: start + windowBeats`.

### N2 — a muted lane is indistinguishable from an empty lane in the producer payload
**Where:** `score-matrix.js:332-334` (a non-audible lane returns `NO_CELL` = `'.'`, the documented
meaning of which is "no clip covers this cell"), and `:1051-1057`/`:1115-1135` (`toProducerScore`
drops `track.audible`/`mute`/`solo`).

Evidence:

```
matrix cells: .. audible: false notes: [] payload lane: {"i":0,"r":"drums","src":null,"c":"..","density":".."}
```

A Producer reading `c: "........"` cannot tell "you never placed drums" from "drums are muted".
(The gap filter is still safe — `NO_CELL !== 0` — so this is a *reporting* defect, not a false gap.)
**Fix:** either emit a `MUTE@laneN` note / a `m: 1` flag in the payload, or give a muted lane a
distinct byte that is neither `'.'` nor 0.

### N3 — a seconds-grid "source" matrix is sent to the Producer labelled as bars
**Where:** `score-matrix.js:1040-1057`, `:1115-1135`. `toProducerScore` refuses
`resolution !== 'bar'` but not `grid !== 'project-bars'`, so a `mode:'source'` matrix with no
measured tempo (2 s cells, `bpm: null`) becomes `{bpm:null, bpb:4, res:"bar", cellBars:1}` —
each 2 s cell is announced as a bar.

Evidence (`adv-score-matrix-2.test.js`):

```
source grid: seconds cells: 888888888888888 stepBeats: 3.333333
-> payload: {"bpm":null,"bpb":4,"res":"bar","cellBars":1,"c":"888888888888888"}
```

**Fix:** refuse `matrix.grid === 'seconds'` in `toProducerScore` (or carry `gridSec` and `cellSec`
and never say `res:"bar"`).

## Nits

- **N4 — onsets are silently capped.** `score-matrix.js:510` `out.slice(0, MAX_ONSETS_PER_LANE)`:
  2399 hits over 400 beats → 512 markers, the last at beat 85, and no note
  (`adv-score-matrix-2.test.js`). Say `ONSETS_CAPPED` in `notes` when the cap bites.
- **N5 — `rate: … , rateKnown: true`** (`:634`) is dead: an unknown `beat_sync` rate throws in
  `LaneContext` (`:120`) before this line. The throw itself aborts *every* lane rather than reporting
  `RATE_UNKNOWN` per lane as the binding research contract (§"Determinism and identity") asks; the
  worker brief said "is an error", so this is a documented deviation, and it is unreachable from a
  valid project (`project-state.js:387` already rejects `beat_sync` without `nativeBpm`). Either drop
  `rateKnown` or make it honest.
- **N6 — `gaps` are computed for every lane.** `:593-594`: a drums lane has no phrases, so its whole
  clip span is a "gap" in the matrix. Harmless after the producer filter, but the canvas would have
  to know that; restrict gaps to vocal clips or document the meaning in the payload.

## Verified working (no finding)
Determinism (`buildScore` twice → identical JSON), the 90-bar/8-lane payload (2094 B, reductions
`['phrase-text','phrases-per-bar']`, all 8 lanes, 90 cells), NO_PEAKS as `'.'` + note, overlap
upper-bound note, `levelDigit`/`densityDigit` band arithmetic, and the "read every bucket" fix from
the previous rounds (my dense-lane test reads 88/99 where the old point sampler would miss).

**Verdict: REJECT** until the BLOCKER is fixed (no UI consumes this module yet, so it is not a live
regression — but the whole module is wrong for the app's two commonest ways of placing a stem, and
the false-gap case is the one the contract calls out as the worst outcome). N1-N3 should go in the
same pass.

---

# 2. `/home/richardn/2b1-lyric-truth` — VERDICT: **ACCEPT WITH FOLLOW-UPS**

## Normal-use defect (low): a short machine Lens transcript removes lyric availability the analysis had

**Where:** `listening.py:825` (`out["words"] = words`) and `:832-834`
(`"available": who == "owner" or len(words) >= 6`), fed by `stem_lyrics.py:209-237`
(`stored_words` returns any non-empty *computed* cache).

**Scenario.** The listening run hears 8 words (`lyrics.available: true`, a lyric searches
successfully). Later the Lens transcribes the same vocal with the same model and stores 3 words
(whisper's whole-file chunking differs from the analysis's voiced-section chunking). From then on
`for_track` replaces `words` with those 3, flips `available` to **false**, and
`describe` tells the model "(no lyrics for song A)". A quoted line that was placed a moment ago is
now `[]`.

Evidence (`adv-lyric-truth-2.py`):

```
before: listening True after: lens-computed False ['water','young','then']
search before: [{'startSec':0.0,'endSec':0.37,'score':1.0,'certain':True,'heard':'down by the water',...}]
search after: []
```

Before this diff the Producer used the 8-word list and found it; after, it does not. The change
trades one stale transcript for another, and in this (not unusual) direction it *loses* capability.

**Suggested fix:** never *lose* availability — `available = who == 'owner' or len(words) >= 6 or
bool(analysis["lyrics"].get("available"))` — and keep `wordsSource` so the reply can say whose
words won. Owner words at any length being "available" is right.

## Nits

- **L1 — two environments.** `for_track(env=…)` gates the *analysis* with the caller's env
  (`listening.py:843`), but `_with_lens_words` → `stored_words` calls `listening.whisper_model_path()`
  with `os.environ` (`stem_lyrics.py:226`). An explicit `env={}` (as the worker's own tests use)
  still picks up a Lens cache built by a model that is only in the real environment. Proven
  (`adv-lyric-truth.py`: "env={} but wordsSource: lens-computed"). Pass `env` through
  `stored_words(..., env=…)` so one read uses one environment.
- **L2 — the override cannot be cleared, only replaced.** `put_lyrics` → `clean_words` refuses `[]`
  ("words must be a non-empty list") and there is no DELETE route (`webapp.py:592-606`), so the
  "owner clears their words and the Producer falls back" path asked about does not exist through the
  API. The *fallback itself* is correct: after deleting the override file out of band, `for_track`
  returns `wordsSource: 'listening'`, the listening words and `available: false`
  (`adv-lyric-truth.py`). If an owner "clear" is meant to be possible, it is a stem_lyrics change
  (out of this ticket's scope) — say so rather than leaving it implied.
- **L3 — observation, not a defect:** a Lens edit made while a lyric passage is open changes
  `find_lyric`'s answer, so `_fresh_fingerprint` refuses the placement with
  "the section changed since it was found" (`producer_agent.py:1649-1670`). That fails closed and the
  next attempt re-resolves; only the wording is imprecise ("the words changed").

## Privacy: no new model path (checked in code and by test)
- `describe` still gates every word on `include_words` (`producer_brain.py:217,229-232`); with
  `include_words=False` the section line only says "words were heard in song A"
  (`adv-lyric-truth.py` prints the whole prompt; neither "paper" nor "lanterns" appears).
- The agent/tool route forces `heardWords: False` (`producer_agent.py:861-866`), `track_sections`
  gates `heard_words` (`:2035-2055`), and `_resolved_lyrics` carries `heard` only into the browser
  `proposed` payload — the tool result returned to the model is
  `{"accepted": true, "intent": …}` + summary (`:2349-2375`). `find_lyric` itself never returns
  words to the model.
- Cloud models: `resolve_model` recomputes `heardWords` false for `*cloud` (`producer_brain.py:689-692`),
  unchanged. `tests/test_producer_models.py` (34) and `tests/test_producer_agent.py` (57) pass.
- The listening cache file keeps its own words (`adv-lyric-truth.py` + the worker's test), so a Lens
  edit never back-writes heard audio text into a new place.

**Verdict: ACCEPT WITH FOLLOW-UPS.** The merge is read-only, correct for owner words, fallback,
corrections, no-stem tracks and section summaries; fix L1 and the `available` regression (one line
each) and note L2.

---

# 3. `/home/richardn/2b1-score-window` — VERDICT: **ACCEPT WITH FOLLOW-UPS**

The architecture is exactly as briefed: one realm, one node, the same document moved into a
same-origin popup, no second module instance, no AudioContext, one transport, one undo history.
I re-read the whole shell and the columns and attacked the listed cases.

## Contrived races

### C1 — one poll interval leaks per popup close/reopen cycle when `pagehide` is missed
**Where:** `score-window.js:121-131` (`attachPopup` assigns `poll` without clearing the previous
one) vs `:132-136` (`detachPopup` is the only clearer), reached from `popOut` `:174-191`
(a closed popup does not call `detachPopup`, so the old `popupOff` listeners are dropped too).
**Scenario:** the popup is closed without a `pagehide` (the exact case the poll exists for) and the
musician presses "Open Living Score" again before the next 500 ms tick.
**Evidence (`adv-score-window.test.js`):** `intervals created: 2 cleared: 0` — `created - cleared`
is 2, one per attach, and the first is never cleared for the life of the page.
**Fix:** at the top of `popOut`, if `mode === 'popped' && popup?.closed`, `detachPopup()` first —
which also removes the dead window's `pagehide`/`keydown` listeners.

### C2 — a resize drag ended by the popup closing is lost
**Where:** `score-columns.js:126-144` and `:141` (`saveView()` only runs in the handle's `end()`).
**Scenario:** drag a column edge, and the window closes (or the node is torn down) before
`pointerup`; the width reached the model (`220 → 300`) but never reached localStorage, and the
content is thrown away with the shell.
**Evidence:** `width before: 220 during drag: 300 saved: (nothing)`.
**Fix:** persist on `pointermove` (debounced) or in `dispose()` when `dragging`.

### C3 (note, by design) — two Studio tabs share one popup name
`win.open('', 'twobecomeone-living-score', …)` reuses a window of that name, so a second Studio tab
would adopt its own node into the first tab's popup. The fixed name is in the brief, so I record it
as a limitation, not a defect; if it matters, suffix the name per page load.

## Nits

- **W1 — "silent" is claimed, not known.** `score-columns.js:191`: an empty bar's accessible name is
  `Bar 2, Paper Lanterns: silent`. The column shows *words*; a bar with a held note, an ad-lib or an
  untranscribed line is not silent. Evidence: `[ 'Bar 1, Song: hi', 'Bar 2, Song: silent' ]`.
  Say "no words".
- **W2 — bars past 512 disappear without a word.** `score-columns.js:24,34,56`: a 900-bar project
  renders 512 bar rows (`rendered bars: 512 notes: 0`) and any word after bar 512 is dropped
  silently. Add a note in the head ("showing the first 512 bars").
- **W3 — the popup document copies no `lang`** (`copyStyles` copies classes and `data-*` only,
  `score-window.js:98-112`); `index.html:2` has `lang="en"`. One line:
  `pd.documentElement.lang = doc.documentElement.lang`.
- **W4 — a disabled launch button with no explanation.** `lyric-source.js:133-136` disables "Open
  Living Score" when there is no controller and never says why; only reachable when the Producer is
  mounted outside the Arrangement panel.

## Verified working
- One node: `score.node()`'s parent is the popup body, then the dock, then the popup again; a second
  `open()` focuses and creates no second page (worker test + browser test `context.pages().length`).
- **No AudioContext** from opening, docking, popping out, typing or disposing — I spied
  `AudioContext`/`OfflineAudioContext`/`webkitAudioContext` in *both* windows and counted 0
  (`adv-score-window.test.js`), matching the worker's browser assertion at `tests/browser/living_score.js:128`.
- Keys: `forwardedKey` refuses textarea, select, `input[type=text|search|number]`, contentEditable
  and Alt+key; Space is kept by focused buttons/links. `input[type=range]` forwards Space (the
  documented exclusion).
- Popup close (pagehide and poll), Dock/Pop-out round trip, dispose, main-page `pagehide`, and
  navigation-leaves-the-popup are all covered by tests that actually exercise them; my own re-read
  found no teardown path that leaves a subscription or a `pagehide` listener behind (`subs.clear()`,
  `content.dispose()`, `removeEventListener` in `dispose`).
- Static assets: +25 384 bytes / 3 new files (`score-window.js` 9 260, `score-columns.js` 11 124,
  `living-score.css` 5 000) and ~26 kB total with the three small edits; plausible for a whole
  window shell, and `studio_static` stays at 123 files / 2 079 318 B.
- I **could not re-run** the Playwright journey (a server is out of bounds for this review). Its
  screenshots exist in the scratch dir (`popup.png`, `main-while-popped.png`, `docked.png`,
  `blocked-docked.png`) and the test is a real one (`context.waitForEvent('page')`, undo from the
  popup, dock, close, navigation, reload, blocked fallback) — but its pass is unverified by me. One
  thing it does not test: **Space in the popup starting playback**. It should work (opening the
  popup requires a click in the Studio page, so the opening document already has sticky user
  activation for `AudioContext.resume()`), but that is reasoning, not evidence.

**Verdict: ACCEPT WITH FOLLOW-UPS.** Fix C1 (one line, real leak), C2 (persist mid-drag), and the
four nits; add the popup-Space-to-play assertion to the browser test.

---

# Worktree summary

| worktree | verdict | must fix before merge |
|---|---|---|
| `/home/richardn/2b1-lyric-truth` | **ACCEPT WITH FOLLOW-UPS** | `available` must never be *lost* because the Lens list is short; pass `env` into `stored_words` |
| `/home/richardn/2b1-score-matrix` | **REJECT** | the section/peaks offset (BLOCKER: wrong level/density/onsets and false gaps for every cut clip); `scoreDetail` window; muted lane in the payload; seconds-grid label |
| `/home/richardn/2b1-score-window` | **ACCEPT WITH FOLLOW-UPS** | clear the old poll before re-attaching; persist a mid-drag width; four nits |
