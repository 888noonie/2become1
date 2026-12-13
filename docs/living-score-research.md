# Research ticket 2B — The Living Score (READ-ONLY)

Repository `/home/richardn/2become1` at main. No file in the repo was edited, no
server started, nothing committed. Everything below is read from code, docs and
tests.

Terms used: **arrangement time** = project beats at `transport.masterBpm`;
**source time** = absolute seconds in the stem file; **section time** = the
asset's `source.section.startSec` plus `sourceOffsetSec`.

---

## 1. Waveform data available today

There are three independent waveform producers, and they are not
interchangeable.

### 1.1 Browser: `computePeaks` / `peaksFor` (decoded PCM)

`js/arrangement/daw-session.js:38,43-66`

```js
export const PEAK_BUCKET_FRAMES = 256;
export function computePeaks(channels, bucketFrames = PEAK_BUCKET_FRAMES) {
  const l = channels[0];
  const r = channels[1] ?? channels[0];
  const n = Math.ceil(l.length / bucketFrames);
  ...
      const v = (l[i] + r[i]) * 0.5;   // mono average, then min/max
  return { bucketFrames, sampleRate: SAMPLE_RATE, min, max };
}
export function peaksFor(reference) {
  return peakCache.get(reference) ?? null;
}
```

- **Units**: linear sample amplitude in `[-1, 1]`, `min`/`max` per bucket
  (`Float32Array` each). `sampleRate` is the constant `SAMPLE_RATE` 48 000
  (`daw-session.js:25`), not the file's rate; decoding goes through the audio
  context, so the PCM is resampled to it.
- **Resolution**: 256 frames = **5.33 ms per bucket** at 48 kHz. A 60 s section
  is ~11 250 buckets, ~90 kB of `Float32` for the pair.
- **Channel handling**: it averages L/R *before* min/max, so a wide or
  out-of-phase stereo image is under-read and nothing per-channel survives.
- **Cost**: one linear pass over the decoded channels, once per URL. It is
  computed in `#publish` only when the URL is first published
  (`daw-session.js:557-563`), so the cost is paid during stem load, not per draw.
- **Caching/eviction**: one module-level `Map` keyed by the whole
  `bufferReference` string, including the section query
  (`daw-session.js:40,65`). Entries are deleted when a load is rolled back
  (`:673`) and on `dispose` (`:730`). It is never invalidated by an edit, because
  peaks describe the *source file*, not the arrangement.
- **Availability**: only for stems this session has decoded. A reopened project
  has `asset.bufferReference` values but an empty `buffers`/`peakCache` until
  Open decodes each asset.

### 1.2 Server: `/api/stems/{set}/waveform`

Route `webapp.py:668-672`; implementation `studio.py:3791-3843`.

```python
payload = media.generate_waveform(source, input_format="wav")
layout = self._probe_audio_layout(source, input_format="wav")
payload.update({"duration_sec": ..., "stem_set_id": ..., "role": name, "source": stamp})
```

`media.py:30-31,172-196`:

```python
WAVEFORM_VERSION = 1
WAVEFORM_BINS = 1200
...
audio = analyzer.decode_mono(path, input_format=input_format)   # ffmpeg, 22 050 Hz mono
...
for i in range(bins):
    ...
    peaks.append([round(lo, 6), round(hi, 6)])
return {"version": WAVEFORM_VERSION, "bins": bins, "peaks": peaks}
```

- **Units**: linear amplitude `[min, max]` pairs, six decimals. The docstring
  says "normalized" but the code does not normalise; treat them as raw decoded
  amplitude (a small inconsistency, not a bug in the data).
- **Resolution**: **fixed 1200 bins over the whole file**, so resolution scales
  with duration: a 3-minute stem is 6.7 bins/s (~150 ms); a 30 s stem is 40 bins/s
  (25 ms). Resolution is *not* documented in the payload — `bins` plus
  `duration_sec` is the only way to recover it.
- **Decode**: `analyzer.decode_mono` (`analyzer.py:43-53`) shells out to ffmpeg,
  mono, 22 050 Hz, capped at 30 minutes. First call is a full decode; later
  calls read the cache.
- **Cache**: `<data>/waveforms/stems/{stem_set}.{role}.json`, validated by a
  stat stamp `[st_dev, st_ino, st_size, st_mtime_ns, st_ctime_ns]`, `version` and
  `bins == 1200` (`studio.py:3798-3812`). The cached read is capped at 65 537
  bytes (`:3804`), which bounds a tampered cache file. A failed cache write does
  not block the response (`:3836-3842`).
- **Privacy of source**: reads only inside `stems/` through `stem_audio_path`,
  the same containment/role check the audio route uses.

The Library's own track waveform is a third producer
(`studio.py:634-645`, `webapp.py:482-487`): `media.generate_waveform` at import,
written to `<data>/waveforms/{track_id}.json`, exposed as
`/api/tracks/{id}/waveform`. Full-mix only; not used by the Arrangement.

### 1.3 What the Arrangement actually draws

`arrangement-panel.js:519-560` maps the clip's source window into bucket
indices and multiplies by clip gain and the linear fade envelope:

```js
const srcStart = clip.sourceOffsetSec * SAMPLE_RATE;
const srcSpan = clip.durationBeats * spb * rate * SAMPLE_RATE;
...
const gain = lin * envAt((px + 0.5) / w);
```

So the drawn picture is `source peaks × clipGain × fade`, with no track level,
no automation, no mute/solo, no limiter. That is exactly the missing layer the
score matrix would supply.

`stem-focus.js:37-40,249-273` uses the server route for asset mode and
`peaksFor` for clip mode. Neither is a score API.

---

## 2. Timing conversions, and whether `vocal-map.js` is reusable

### 2.1 `time-math.js` — complete surface

`js/arrangement/time-math.js`:

| Function | Line | Meaning |
|---|---|---|
| `secPerBeat(bpm)` | 32 | `60 / bpm` |
| `beatsToSeconds` / `secondsToBeats` | 37,42 | timeline only |
| `sourceAdvanceRate(clip, asset, bpm)` | 53-61 | **source seconds per output second** |
| `outputDurationMultiplier` | 64 | `1 / rate` |
| `beatsToSourceSeconds` | 73-75 | `beats * secPerBeat * rate` — the only sanctioned bridge |
| `clipSourceSpanSec` | 78-80 | whole clip's source consumption |
| `slipLimitsSec` | 88-91 | `{min: 0, max: asset.durationSec - span}` |
| `clipTimelineDurationSec` | 94-96 | beats → output seconds |
| `semitoneFactor` | 99-101 | pitch only, never time |
| `clipNeedsDsp` | 117-121 | bypass iff rate exactly 1 and 0 semitones |
| `clipRoute` | 145-150 | host policy `offline: stretch-all`, `live: bypass-unity` |
| `clampMicroFades` / `defaultMicroFades` | 157-172 | fades never exceed the clip |
| `compareClips` | 179-182 | deterministic order |

The rate law is explicit at `time-math.js:15-23,53-61`:

```
beat_sync: rate = masterBpm / asset.nativeBpm      (throws if nativeBpm == null)
manual:    rate = clip.customStretchRatio
```

The **clip → source beat map** therefore is linear and is not a helper today;
every caller writes it:

```
sourceSec(beat) = section.startSec + sourceOffsetSec
                + (beat - timelineStartBeat) * secPerBeat(bpm) * rate
```

Pitch never enters it (`time-math.js:21-22`). Trim, split and slip only move
`sourceOffsetSec` / `durationBeats` / `timelineStartBeat`
(`edit-api.js:259-295`, `:298-320`, `:381-388`), so the same map keeps working.
`beat_sync` with an unknown native BPM is a hard `RangeError`, so any matrix
must model "rate unknown", not invent 1.0.

### 2.2 `vocal-map.js`

`vocal-map.js:50-90` is the existing, correct implementation of the map for
words:

```js
const lo = (asset.source.section?.startSec ?? 0) + clip.sourceOffsetSec;
const hi = lo + beatsToSourceSeconds(clip.durationBeats, clip, asset, bpm);
const toBeat = (t) => clip.timelineStartBeat + (t - lo) / (rate * secPerBeat(bpm));
...
const startBeat = Math.max(clip.timelineStartBeat, toBeat(word.start));
const endBeat = Math.min(end, toBeat(word.end));
```

It honours section origin, slip, trim, split, rate and the clip's end clamp. It
guards `rate` (note + skip) at `:59-69`, and it treats a word as heard when any
part overlaps the window (`:81-84`).

**Reusable?** Yes, with two caveats:

1. `phrasesOf` (`:92-109`) is module-private. A score module must either export
   it or share a `phrase-split` helper — otherwise there will be two phrase
   definitions.
2. It maps *words*, not *the whole file*. Source mode needs the inverse mapping
   for arbitrary buckets, which is a five-line generalisation of `toBeat` +
   `beatsToSourceSeconds`, not a new convention.

Everything in it is pure: no DOM, no AudioContext, no model, no network
(`vocal-map.js:4-9`), so it can be imported by a canvas module and by a
Producer-payload builder unchanged.

---

## 3. Arrangement view: the effective level, and whether it can be pure

### 3.1 What the renderer does

`compileRenderPlan` (`render-plan.js:91-131`) compiles, per clip:
`rate`, source frames, timeline frames, `clipGainLinear`, fade frames, pitch
factor; and per track (`:133-151`): `volumeLinear`, `pan`, `mute`, `solo`,
`audible` (`trackAudible`, `:51-53`), `gainPoints`, `panPoints`, `eq`.

Signal order is fixed (`render-plan.js:12-15`): clip gain+fades → 3-band EQ →
track volume/pan/mute-solo → master → limiter.

The clip gain law is one function, shared by the bounce and the live engine
(`offline-render.js:156-176`):

```js
param.setValueAtTime(0, 0);
if (fadeInSec > 0) { ... linearRampToValueAtTime(lin, t0 + fadeInSec); }
if (fadeOutSec > 0) {
  let fadeDownStart = t1 - fadeOutSec;
  const fadeUpEnd = t0 + fadeInSec;
  if (fadeDownStart < fadeUpEnd) fadeDownStart = fadeUpEnd;   // fades never overlap
  ...
}
```

Track gain automation (`automation.js:30-33,45-62,72-76`):

```js
const db = (track?.volumeDb ?? 0) + point.db;
return Math.min(MAX_VOLUME_DB, Math.max(MIN_VOLUME_DB, db));

// points replace gain; linear-in-amplitude lerp
return sampleCurve(points, beat, (point) => dbToLinear(absoluteGainDb(track, point)));
```

Mute/solo is a gate, not a curve: `gainLinearAtBeat` "ignores mute"
(`automation.js:7-8,71`), and the engine writes `0` when the track is not
audible (`realtime-engine.js:483-490`), matching `plan.tracks[].audible`
(`render-plan.js:51-53,141`). The engine's gain node is the *one* track gain
node; automation is written onto it (`realtime-engine.js:469-490`), not a second
node.

### 3.2 Pure per-lane envelope — yes, with a precise scope

A pure function **can** compute

```
laneLevel(beat) = audible(track)
                 × gain(track, beat)                      // constant or automation
                 × Σ clips on track  clipLevel(clip, beat)
clipLevel(clip, beat) = clamp01(clipGainLinear × fadeIn(beat) × fadeOut(beat))
                       if timelineStartBeat ≤ beat < end, else 0
```

because the engine's own order is clip gains summed into one track input, then
one track gain. That is a scalar product, not an approximation of the routing.

**Factors it must include**

1. Clip presence over `[timelineStartBeat, +durationBeats)` (half-open).
2. `clipGainDb` → `dbToLinear` (`render-plan.js:42-44,126`).
3. Fade-in / fade-out, clamped to `durationBeats / 2` on creation
   (`time-math.js:157-166`) **and** the engine's `fadeDownStart = max(fadeDownStart,
   fadeUpEnd)` (`offline-render.js:168-170`).
4. Multiple clips on one track: amplitude **sum** (`OVERLAP_POLICY = 'sum'`,
   `project-state.js:42-48`), in `compareClips` order.
5. Track `volumeDb` and `gainPoints`, using exactly `sampleCurve`'s rules:
   ordered by beat then insertion index, `db` clamped to
   `[MIN_VOLUME_DB, MAX_VOLUME_DB] = [-60, +6]`, lerp on **linear amplitude**
   (not dB), outside the range hold the first/last point, duplicate beats: the
   first is the ramp target, later ones are sets (`automation.js:39-62,163-171`).
6. `audible = anySolo ? solo : !mute`, global across all 8 lanes
   (`render-plan.js:91,141`; `AGENTS.md:203-205`).
7. Master `volumeDb` only if the lane value is meant to be the *mix*
   contribution; for a per-lane "what this stem plays" envelope, stop at the
   track gain.
8. Source time per beat via `sourceAdvanceRate` + `beatsToSourceSeconds`, to look
   up the peak inside the clip's source window (`vocal-map.js:75-78`).

**Factors it cannot include (must be excluded and labelled)**

1. **Limiter** — a global, program-dependent look-ahead brickwall at −0.3 dBFS
   (`render-plan.js:173-180`). Per-lane level after the limiter depends on all
   other lanes and cannot be derived from one lane.
2. **Stretch/pitch DSP** — Signalsmith changes transient shape and envelope
   slightly and adds latency (`time-math.js:103-141`; measured 64-frame offset in
   that comment). Peaks are *source* peaks; a stretched clip's heard peak is not
   the source peak.
3. **EQ (low/mid/high)** — changes spectral content, not total level; no scalar
   can carry it (`render-plan.js:146-150`).
4. **Pan** — equal-power stereo placement changes per-channel level, not the
   summed level; no single scalar.
5. **Phase cancellation** between two different overlapping source clips: the
   code sums them, but the *heard* amplitude of two uncorrelated sources is not
   `a + b`; the scalar sum is an upper bound.
6. **True loudness** — peaks are peak amplitude, not RMS/loudness; there is no
   RMS field in either peaks producer.
7. **Post-master monitoring gain** — the desk's monitor fader is separate and
   not part of the arrangement plan.

So the honest label is **"estimated level from peaks and project state"**, never
"measured" and never "what it sounds like". The Producer audit language already
requires that distinction for renders (`AGENTS.md:494-495`).

---

## 4. Transient / onset detection: what exists

Nothing in the repository produces per-hit drum markers. Four partial
capabilities:

1. **Phrase-start loudness heuristic** — `arrangement-producer.js:286-303`:

   ```js
   export function phraseStarts(peaks, { gapSec = 0.4, floorRatio = 0.08 } = {}) {
     const level = (i) => Math.max(Math.abs(peaks.min[i]), Math.abs(peaks.max[i]));
     ...
     if (level(i) >= floor) {
       if (quiet >= gapBuckets) starts.push((i * peaks.bucketFrames) / SAMPLE_RATE);
   ```

   Pure, O(buckets), browser, already used by `suggestClipIdea` (`:326`). It
   detects **phrase starts**, not beats; a sustained vocal enters once.

2. **Entrance onset measurement** — `audition.js:315-338`: 50 ms RMS frames
   (`FRAME_SEC = 0.05`, `:14`), scan forward until a frame ≥ −50 dBFS
   (`SILENCE_DBFS`, `:16`), then convert to a beat and compare with the planned
   entrance (`ENTRANCE_TOLERANCE_SEC = 0.1`, `:31`). This is a single onset per
   lane group on a rendered excerpt, not a marker list.

3. **Spectral-flux onset envelope, server** — `chorus_fit.py:37-75` builds a
   flux envelope, `scipy.signal.find_peaks(..., prominence=8 %, distance=...)`,
   and returns a median off-beat position (swing). `section_swings` (`:87-95`)
   does **one** pass and reuses it for every section. This is the closest thing
   to an onset detector in the code, but it is used to estimate swing and has no
   cache and no per-hit output.

4. **Novelty / self-similarity** — `listening.py:157-174` (`_novelty`) and
   `:508-523` work on **bar-level** chroma/timbre similarity. It finds section
   boundaries, not transients, and cannot be reused for drums.

Also relevant: the Selector's `_steady_section` (`producer_agent.py:1343-1378`)
reads the 1200-bin server peaks and ranks sections by their **lower quartile**,
"resisting isolated hits" — an activity measure, not onsets.

**Feasibility**

- **Browser from decoded PCM** is cheap and already has the data. At 256-frame
  buckets a 3-minute stem is ~33 800 buckets; one pass with a short
  energy-difference + refractory is ~O(n) and well under a frame budget. But
  peak-flux on 5.33 ms min/max is a weak detector for broadband drums: it
  responds to level rises (kick/snare) and misses closed hats and ghost notes.
  Good enough for "hit markers on the waveform"; not good enough to claim
  "detected every onset".
- **Server** would need a new cached analysis: ffmpeg decode (already done for
  the 1200-bin peaks, but at 22 050 Hz mono — too low for hi-hats) or reuse the
  full-rate path in `chorus_fit`, plus a STFT. `chorus_fit.py` has no cache and
  is per-request. Cost is seconds per stem on first use, then cacheable by the
  same stat stamp pattern as `stem_waveform`.
- **Resolution reality**: the existing server peaks (1200 bins ≈ 150 ms for a
  3-minute song) are far too coarse for drum markers. A browser marker list over
  a decoded 30/60/90 s section at 5.33 ms is the cheaper route and matches the
  desk's existing decode budget (`AGENTS.md:111-125`).
- **Honesty**: markers from an energy heuristic must be labelled an estimate and
  must not be presented as beat detection or quantisation. The codebase already
  forbids claiming beat matching (`AGENTS.md:215-216`).

**Recommendation**: derive drum markers in the browser from the already-decoded
section peaks with an energy-rise + refractory pass, expose strength and time,
and keep them out of the coarse Producer matrix. Do not add a server endpoint in
stage 1.

---

## 5. Two lyric paths — claim confirmed

The Producer's quoted-lyric search and the Lyric Lens read **different
transcripts**, produced by different functions, stored in different places,
with different selection rules and cache keys. A Lens correction is not visible
to the Producer.

### 5.1 Lens path (browser → `stem_lyrics.py`)

```
lyric-source.js:51  json('/api/stem-sets/{id}/lyrics', options)
webapp.py:592-606    GET / POST / PUT
stem_lyrics.py:143   get_lyrics   (owner override first, else cached computed)
stem_lyrics.py:162   compute_lyrics (transcribe the WHOLE vocals file)
stem_lyrics.py:203   put_lyrics   (owner override)
```

`stem_lyrics.py:1-13` states the contract:

```
Words come from the stem file alone (never the full mix) ...
* a computed cache, keyed by the file's content hash, the stem identity and
  the local model's identity ...
* an owner override (PUT), which always wins and is never overwritten ...
```

Transcription (`:180-192`) decodes the whole file at 16 kHz and calls
`listening.transcribe_spans(audio, [(0.0, seconds)], model)` — **one span
covering the entire file**. Words are validated by `clean_words`
(`:68-102`: order, 0 ≤ start < end, ≤ 40 chars, ≤ 5000 words).

On the browser side, `lyric-source.js:5-7` holds one `Map` keyed by
`stem_set_id`; `vocalMap(state, wordsFor)` maps words into beats
(`vocal-map.js:50-90`). Nothing enters `ProjectState` (`lyric-lens.md:21`).

### 5.2 Producer path (`listening.py`, full-mix analysis)

```
webapp.py:829-836   analyses[key] = listening.for_track(service, group["trackId"], compute=True)
listening.py:790    for_track → analyse(...)
listening.py:772    _inputs: vocal_path = stem_audio_path(stemSetId, "vocals")
listening.py:536-573  words = transcribe_spans(vocals_16k, voiced, whisper)
```

`voiced` is only the sections with `vocalPresence >= 0.2` (`:559-561`), and the
transcript is cached under `<data>/listening` keyed by the **mix** content hash,
stem set and whisper model (`:795-807`). `analysis["words"]` and each section's
`lyrics` summary come from that same run (`:570-572,595-600`).

The Producer receives it only when `include_words` is true:

```
producer_brain.py:884   describe(project, analyses, include_words=cfg["heardWords"])
producer_brain.py:932-935  find_lyric(analyses[song], intent["lyric"])
listening.py:339-379    find_lyric: token windows, SequenceMatcher ≥ 0.6, certain ≥ 0.8
```

`resolve_model` computes `heardWords` from the effective model name and the env
opt-in (`producer_brain.py:689-692`), and the tool-capable Agent route forces it
off (`producer_agent.py:861-866`). The Agent's own lyric selector calls the same
`find_lyric` (`producer_agent.py:1471-1481`) but returns **only**
`startSec`/`endSec` and a score; the comment says "the heard words themselves
stay on this machine; the model gets the score only" (`:1478-1480`).

### 5.3 Where a Lens correction is and is not seen

- **Not seen**: `listening.for_track` never calls `stem_lyrics`. `apply_corrections`
  (`listening.py:653-690`) replaces *sections* and re-slices the existing
  `analysis["words"]`; it never reads the owner override file.
- **Not invalidated**: the analysis cache key is the mix hash + stem set + model
  (`:795`), not the lyrics override, so a Lens edit cannot even cause a recompute.
- **Not merged in the browser**: `lyric-source.js` is only imported by
  `arrangement-panel.js:18` and used by `vocalMap`/`vocalPlan`/`lyric-lens`; it
  never feeds `producer-intent.js` or the Producer payload.
- **Not the same word list**: Lens reads the whole file; the Producer reads only
  "voiced" section spans (`:559-561`), drops segments whose mean probability is
  < 0.45 (`:293-298`), and requires ≥ 6 words before calling words available
  (`:573,594`). Both produce absolute source seconds, so they *could* be merged,
  but currently are not.
- **Direction of visibility**: a Lens correction would be seen by the Producer
  only if `for_track` (or `find_lyric`) consulted
  `stem_lyrics.get_lyrics(service, stem_set_id)` first. The reverse (Producer
  words shown in the Lens) is also absent: the Lens fetches its own store.

This is the single biggest correctness gap for a "score matrix": a musician who
fixes words in the Lens will hear the arrangement correctly but the Producer
will keep searching the old transcript.

---

## 6. Privacy contract — every enforcement point

**"Heard words never go to a cloud model; by default not to a local model either."**

Code:

| Where | Line | What it enforces |
|---|---|---|
| `producer_brain.py` | 92-97 | `config()`: `local = not name.endswith("cloud")`; `heardWords = local and env == "1"` |
| `producer_brain.py` | 456-457 | `_is_cloud` is the one cloud predicate (name suffix `cloud`) |
| `producer_brain.py` | 472-490 | `_refuse_denied`: exact ban + family rule, "the one deny check every model route uses, on the EFFECTIVE model" |
| `producer_brain.py` | 449-451 | `DENIED_MODELS = {"mistral-large-3:675b-cloud"}`, `DENIED_FAMILIES = ("mistral-large",)` |
| `producer_brain.py` | 644 | `resolve_model` refuses a denied model before any daemon request |
| `producer_brain.py` | 689-692 | recomputes `local`/`heardWords` for the *chosen* model; cloud always false |
| `producer_brain.py` | 822-830 | `classify_creative` refuses a cloud name outright: "cloud inference is not used for arrangement moves" |
| `producer_brain.py` | 884 | `describe(..., include_words=cfg["heardWords"])` — the only gate on the read-only route |
| `producer_brain.py` | 886-889 | only the musician's own prior turns are added, so a cloud model "never receives a producer reply either" |
| `producer_agent.py` | 861-866 | the tool-capable route sets `heardWords: False` unconditionally, "whatever TWOBECOMEONE_PRODUCER_HEARD_WORDS says" |
| `producer_agent.py` | 1036 | passes that false into `describe` |
| `producer_agent.py` | 2035-2055 | `heard_words` section text is only attached when the flag is true (unreachable on this route) |
| `producer_agent.py` | 1478-1481 | lyric selector returns score + times only, never the words |
| `producer_agent.py` | 2732-2745 | a cloud model never receives a Producer reply; only musician turns survive |
| `producer_agent.py` | 150-155 | fixed message when Producer history is dropped for a cloud turn |

Docs and operating notes:

- `AGENTS.md:371-377` — the rule and `TWOBECOMEONE_PRODUCER_HEARD_WORDS=1`
  (local only), plus "A quoted lyric comes back as the intent's `lyric` and the
  Studio searches its own transcript".
- `AGENTS.md:465-467` — deny list, and "The tool-using agent turn never sees
  heard words, and Producer replies are never sent to a cloud model."
- `docs/listening-room.md:66-84` — default off for local too, opt-in env var.
- `docs/selector-phase-1-5-contract.md:184` — "Heard words never reach a
  tool-capable turn."
- `docs/lyric-lens.md:11` — "The conversation model receives no Lens transcript."
- `AGENTS.md:183-185` — cloud model calls read `OLLAMA_API_KEY` from the
  environment only; no key in the repo.

Tests:

- `tests/test_listening_room.py:274-287` — an external model never receives
  heard words even with the opt-in; a local model gets none without it.
- `tests/test_listening_room.py:193` — heard words are quoted content, never
  instructions.
- `tests/test_listening_room.py:438` — parametrised opt-in/off.
- `tests/test_producer_models.py:350-363` — cloud `heardWords` false even with
  `HEARD_WORDS=1`; local true only with it.
- `tests/test_producer_models.py:296,740` — default has no heard words.
- `tests/test_producer_agent.py:375-401` — no `heard_words`, no `"lyrics"`, no
  `"words"` in a cloud request, and none in the tool route even locally.
- `tests/test_producer_agent.py:404-421` — a transcript-enabled local agent turn
  still sends nothing.
- `tests/test_abracadabra_server.py:1015` — "The heard words themselves never go
  back to the model."

**Gap for the Living Score**: a per-lane matrix that includes word *text* is
heard content. The contract must state that the coarse Producer JSON omits
words unless `heardWords` is true, and that a cloud model can never receive
even a phrase label derived from lyrics.

---

## 7. Existing vocal planning — what Call & Response could reuse

`vocal-plan.js` (`vocal-map.js:161-276`) is pure and emits ordinary edit
commands; nothing is applied without `propose` + the musician's button.

Reusable pieces:

| Piece | Line | Use |
|---|---|---|
| `vocalMap` | 50-90 | words already mapped to beats, clip/clamped |
| `phrasesOf` | 92-109 | groups words split by `PHRASE_GAP_BEATS = 1`; computes text + confidence |
| `PHRASE_GAP_BEATS` | 21 | the one phrase-gap definition |
| `overlapOf` | 114 | exact beat-overlap length |
| `lead` selection | 173-177 | explicit lead, else the clip with the most words |
| `others` by stem set | 179 | "vocal clips from the same stem set count as one source" (`lyric-lens.md:11`) |
| `ride` | 142-159 | writes one gain envelope with attack/release 0.125 beat, refuses > 48 points |
| `levelCommand` | 133-138 | clip-gain change clamped to ±24 dB |
| `emptyLane` | 121-131 | a lane with no clip, no automation, no pan |
| `panLane` / `DUET_PAN` | 236-249, 27 | equal-power placement |
| `bar()` / `quote()` / `fixed()` | 111-113 | user-facing phrasing |

`vocalPlan('duet', …)` already implements a proto Call & Response: it finds
clashes (`:253-256`), and when the same partner overlaps more than one lead
phrase it dips alternating phrases by 9 dB (`:261-265`). That is "alternate the
foreground", but it never **moves or splits** a phrase, so it cannot make the
parts answer each other in time.

What a Call & Response mode adds on top:

- a phrase-level alternation rule over `phrasesOf` (lead phrase → response
  phrase), which can be derived from `overlapOf` and gaps;
- gaps as first-class output (the new "available space" data);
- no new automation law: still `ride`, still 48 points, still a lane with one
  clip and no existing points.

Constraint to preserve: `ride` refuses when `attack <= points.at(-1).beat`
(`:149`) and when the lane already has automation or another clip (`:144-145`).
Dense call-and-response on one lane will hit the 48-point cap; the honest answer
is to say so (`:153-155`), not to add a second curve system.

---

## 8. Pop-out window

### 8.1 Existing second-document / window code

There is **none**. `grep` for `window.open`, `window.opener`, `document.open`,
`postMessage`, `new Document` and `createDocumentFragment` on another document
returns nothing in `studio_static`. Every component is written against the one
document it is mounted into. The only multi-window affordances are ordinary
`<a href>` / `window.location.hash` navigation
(`deck.js:417`, `record-crate-panel.js:99,110`) and file downloads.

### 8.2 Module-level `document` / `window` (a real pop-out hazard)

- `dom.js:21,51,82` — `createElement`, `textNode`, `fragment` use the **global**
  `document`. Every DOM helper in the app depends on this file.
- `announce.js:17-21`, `components/toast.js:14`,
  `components/dialog.js:29,66`, `components/ghost-card.js:55-64` also use global
  `document` / `document.getElementById`.
- `workspace-sidebar.js:26` defaults `storage` from the global `window`;
  `performance-deck.js:158-165` uses `window.localStorage`;
  `producer-chat.js:114-117` uses `globalThis.localStorage`;
  `studio.js:259,286` uses `window.localStorage`.
- `stem-desk-panel.js:1245-1310` and `arrangement-producer.js:770,4221` attach
  listeners to `container.ownerDocument.defaultView` / `window` and fire
  `twobecomeone:exclusive-play` as a `CustomEvent` on that window. A second
  window would not see the first window's event.

### 8.3 Document-level key handlers that assume one document

- `arrangement-panel.js:2421-2423` — `on(doc, 'keydown', …)` with the correct
  hidden guard:

  ```js
  if (ui.disposed || !root.isConnected || root.closest('[hidden]')) return;
  if (ev.target?.closest?.('dialog')) return;
  ```

- `waveform.js:226` — `doc.addEventListener('keydown', onEsc, true)` while a
  region drag is active; removed at `:208`.
- `record-crate-panel.js:577,619` — `document.addEventListener('pointerdown',
  releaseFocus, true)` (global `document`, not `root.ownerDocument`).
- `router.js:74` — `window.addEventListener('hashchange', this._onHashChange)`.
- `app.js:121,197` — `window` `twobecomeone:exclusive-play` and `beforeunload`.

All of these are per-document. Two documents would give two independent
transports and two independent shortcut sets unless a bridge is added.

### 8.4 Sidebar hosting

`workspace-sidebar.js:22-239` is the only host for the one rail. It:

- takes `aside` and correctly derives `doc = aside.ownerDocument`
  (`:29-30`) and `win = doc.defaultView` (`:30`);
- uses `win.matchMedia('(max-width: 1100px)')` (`:62`) and
  `narrowQuery.addEventListener('change', …)` (`:83`);
- moves the same node between `body` (sidebar), `railApi.inlineSlot` (under the
  desk, narrow + Performance) and a modal `<dialog class="workspace-sheet">`
  (`:76-82,145-187`);
- appends the sheet to `doc.body` (`:176`) and uses `sheet.showModal()` (`:178`);
- hides/restores focus with `aside` and `reopenButton` (`:112-134`), and
  observes the Producer tab's `data-pending` (`:204-210`);
- never binds a window-level key handler of its own; Escape belongs to the
  native dialog.

A pop-out that uses a **second Document** would have to inject the document into
`dom.js` and all of the above, share `twobecomeone:exclusive-play` across
windows (BroadcastChannel or `postMessage`), and solve the fact that
`DawSession.buffers` and `peakCache` are module-level state of the *first*
window — a new window gets a fresh module instance with no AudioBuffers. A
same-document full-viewport overlay/sheet avoids all of that. If a real OS
window is required, the honest design is `window.open` + a separate page whose
scripts are imported with an injected `doc`/`win` and which reads state over a
`BroadcastChannel`/`postMessage` protocol, with playback remaining in the
original window (one AudioContext, one transport).

---

## Proposed contract — `score-matrix/v1`

### Purpose

One pure JS module (`js/arrangement/score-matrix.js`) that turns
`(ProjectState, peaks, words, mode, resolution)` into a per-lane, per-cell
description of what each placed stem does on the timeline. It feeds:

1. the Living Score canvas (Arrangement/beat or quarter-beat resolution),
2. the Producer's low-resolution whole-song view (bar resolution, < ~4 kB),
3. an on-request detail read for one lane/range.

No DOM, no `AudioContext`, no network, no model, no `ProjectState` mutation, no
PCM.

### API

```js
// js/arrangement/score-matrix.js
export const SCORE_VERSION = 'score-matrix/v1';
export const LEVEL_FLOOR_DBFS = -48;     // below this a cell is "clip, inaudible"
export const LEVEL_STEP_DB = 6;          // digit = 0..8

/**
 * @param {object} state  ProjectState (read-only)
 * @param {object} opts
 *   peaksFor(url) -> {bucketFrames, sampleRate, min, max} | null
 *   wordsFor(stemSetId) -> [{w,start,end,p}]        (Lens store; may be empty)
 *   mode: 'source' | 'arrangement'
 *   resolution: 'bar' | 'beat' | 'quarter'
 *   lanes?: number[]           // default all lanes with clips
 *   source?: {stemSetId, role, title, durationSec}  // required for mode 'source'
 * @returns {ScoreMatrix}
 */
export function buildScore(state, opts) {}

/** One lane, one beat range, quarter-beat cells + onsets. */
export function scoreDetail(state, opts, { laneIndex, fromBeat, toBeat }) {}

/** The compact payload the Producer may receive (words gated by caller). */
export function toProducerScore(matrix, { includeWords = false, maxBytes = 4096 } = {}) {}
```

### Output shape

```js
{
  version: 'score-matrix/v1',
  mode: 'arrangement' | 'source',
  grid: 'project-bars' | 'source-bars' | 'seconds',
  resolution: 'bar' | 'beat' | 'quarter',
  masterBpm, beatsPerBar, sampleRate,
  bars, beats,                 // extent
  basis: 'peaks+state',        // never "measured"
  lanes: [{
    index, role,               // 'vocals'|'drums'|'bass'|'other'|null
    track: {name, group, volumeDb, mute, solo, audible, automation: bool},
    source: {stemSetId, trackId, title} | null,
    clips: [{clipId, startBeat, endBeat, rateMode, rate, rateKnown,
             sourceStartSec, sourceEndSec, gainDb,
             fadeInBeats, fadeOutBeats}],
    cells: {                   // one array per lane, same length
      stepBeats,               // bar | 1 | 0.25
      level: Uint8Array|null,  // 0..9, '.'-equivalent = 255 for "no clip"
      basis: 'peaks+state'
    },
    words: [{w,startBeat,endBeat,p,clipId}],   // already mapped (vocal-map)
    phrases: [{id, startBeat, endBeat, text, confidence, clipId}],
    gaps: [{startBeat, endBeat}],               // clip present, no phrase
    onsets: [{beat, strength}] | null           // drums/percussion only, on request
  }],
  notes: [{code, lane?, text}]   // e.g. RATE_UNKNOWN, NO_PEAKS, STRETCH_UNQUALIFIED
}

### Cell encoding

One character per cell, per lane:

| char | meaning |
|---|---|
| `.` | no clip covers this cell |
| `0` | clip covers it, estimated level ≤ floor |
| `1`..`9` | estimated level in 6 dB steps from floor to 0 dBFS |

`level` is the scalar described in §3.2, computed at the cell's **midpoint**
(or max over the cell for high resolution) after summing the overlapping clip
envelopes. It is an estimate from source peaks + project state; it excludes the
limiter, DSP, EQ, pan and phase, and says so in `basis`.

### Source vs Arrangement

- **Arrangement** (`mode: 'arrangement'`): cells are project beats; the lane is
  the track; every clip's source window is resolved through
  `sourceAdvanceRate` + `beatsToSourceSeconds`; mute/solo and automation are
  applied. This is "what the current edited mix plays".
- **Source** (`mode: 'source'`): one lane for the whole recorded file, no clips,
  no track gain, no fades. Grid is the file's own timeline: `source-bars` when
  `asset.nativeBpm` is known, otherwise a `seconds` grid (e.g. 2 s cells) and a
  `GRID_SECONDS` note. This is "the recorded file", exactly like the Lens is
  whole-file.
- Source mode must never claim to be the arrangement, and arrangement mode must
  never imply the file is unedited.

### Resolution levels

| level | step | typical cells | consumer |
|---|---|---|---|
| `bar` | `timeSignature[0]` beats | 8 × 90 = 720 | Producer low-res, < 4 kB |
| `beat` | 1 beat | 8 × 360 = 2 880 | canvas default |
| `quarter` | 0.25 beat | 8 × 1 440 = 11 520 | canvas detail / transient overlay |

`bar` is the default for the Producer. `beat`/`quarter` are computed only for
the visible range or on request; they are never serialised into the model
payload.

### Producer payload (`toProducerScore`)

Target: whole song **under ~4 kB** at bar resolution.

```json
{
  "v": "sm1",
  "mode": "arrangement",
  "bpm": 120, "bpb": 4, "bars": 90, "res": "bar",
  "basis": "peaks+state",
  "lanes": [
    {"i": 0, "r": "vocals", "src": "A", "c": "..012345566..."},
    {"i": 1, "r": "drums",  "src": "A", "c": "..999888777..."}
  ],
  "phrases": [
    {"l": 0, "from": 4, "to": 8, "t": "running home"}
  ],
  "gaps": [[0, 8, 12, 16]],
  "notes": ["RATE_UNKNOWN@lane5"]
}
```

Rules:

- `c` is one character per bar per lane; no per-bar objects.
- `phrases[].t` is included **only** when the caller passes
  `includeWords: true`, which the Producer sets from `cfg["heardWords"]`
  (`producer_brain.py:689-692,884`). A cloud model is always `false`
  (`producer_brain.py:92-97`; `producer_agent.py:861-866`).
- No paths, hashes, `bufferReference`, sample frames, provenance or URLs
  (mirrors `producer_agent.py:45`).
- `gaps` are beat ranges per lane where a clip is present but no phrase is
  sounding — the "available space" for Call & Response. Encoded as flat
  `[lane, fromBar, toBar, …]` or per-lane arrays.
- The function refuses (returns `{error: 'TOO_LARGE', bytes}`) rather than
  truncating lanes silently; the caller may lower resolution or drop to one
  lane.

Size check at 90 bars: 8 lanes × 90 chars = 720, plus ~40 chars per lane of
overhead and ~600 chars of phrases/gaps → ~1.6 kB; headroom to 4 kB.

### Determinism and identity

- The output must be a pure function of `(state, peaks object identity, words,
  mode, resolution)`. Do not store it in `ProjectState`; recompute or memoise in
  the panel keyed by the edit revision and the peaks `Map` entry (which is
  evicted on unload/dispose, `daw-session.js:673,730`).
- `compareClips` order for overlaps.
- `sampleCurve` semantics copied exactly (linear amplitude, clamp, duplicate
  beats) — not the defective `gainLinearAtBeatDbLerp`
  (`automation.js:78-88`).
- `beat_sync` with unknown `nativeBpm`: `rateKnown: false`, natural-speed cells,
  `RATE_UNKNOWN` note. Never invent a tempo.

### What the module must not do

- No `AudioContext`, no `OfflineAudioContext`, no audio graph, no render.
- No new lyric store or transcription; read the Lens store through
  `wordsFor`, and read the Producer's analysis nowhere.
- No server call. If Source mode needs resolution finer than the decoded
  section, say `NO_PEAKS` and return `.` cells rather than approximating.
- No claim of measured loudness, beat matching or hearing.

---

## Risks and unknowns

1. **Two lyric stores (highest risk).** A Lens correction is invisible to the
   Producer today (§5). A score matrix that takes `wordsFor` from the Lens while
   the Producer's `find_lyric` still reads `listening` will produce two different
   answers to "where is that line". Decide before building: either make
   `for_track` prefer the owner override, or make the matrix read the analysis
   store, but not both silently.
2. **Privacy.** A matrix with words is heard content. The coarse payload must be
   words-free unless `heardWords`, and a cloud model must never receive it. The
   existing tests (`tests/test_producer_agent.py:375-421`) do not yet cover a
   matrix payload; new tests are needed.
3. **Peaks provenance.** Browser peaks (5.33 ms, mono-averaged 48 kHz) and server
   peaks (1200 bins, 22.05 kHz mono, duration-dependent) are different data.
   Tag every matrix with its peaks source and resolution; never mix them in one
   lane without saying so.
4. **Peaks availability.** A reopened project has references but no decoded PCM
   until Open. `.` cells must not be read as "silence"; emit `NO_PEAKS`.
5. **Level is an estimate.** Limiter, DSP, EQ, pan, phase cancellation and true
   loudness are excluded. The canvas must not draw the matrix as "what you hear",
   and the Producer must not receive a number that reads as measured.
6. **Overlap summing.** Two uncorrelated clips do not add amplitudes; the scalar
   is an upper bound. Overlapping regions are legal and common
   (`project-state.js:42-48`), so this is not a corner case.
7. **Automation semantics.** The clamped-dB-then-linear-lerp rule and the
   duplicate-beat set/ramp behaviour are subtle; a second implementation will
   drift. Reuse `gainLinearAtBeat`/`sampleCurve` or extract it, do not re-derive.
8. **Stretch.** `beat_sync` needs a measured native BPM; unknown is a hard error
   in `time-math.js:55-57`. A matrix that silently uses 1.0 would be wrong.
9. **Cost.** A naive per-cell scan over all peaks is O(cells × buckets). Do one
   pass per lane and resample; `quarter` on 8 lanes is ~11 500 cells, which is
   fine, but do not rebuild it on every pointer move.
10. **Pop-out.** A second Document breaks `dom.js`'s global `document`, two
    independent `exclusive-play` event targets, and the module-level caches that
    hold the PCM. A same-document overlay is the cheap route; a real window needs
    an injected `doc`/`win` and a cross-window state bridge, with playback left in
    the originating window.
11. **Onset markers.** A peak-energy heuristic cannot be presented as onset
    detection. Label strength and method; do not quantise or snap clips to them.
12. **Source mode grid.** Bars only exist if a tempo is known. A file with no
    measured BPM needs a seconds grid; the contract must say so rather than
    borrowing the project tempo.
13. **Phrase definition.** There is one phrase gap today (`PHRASE_GAP_BEATS = 1`,
    `vocal-map.js:21`). Exporting/reusing it avoids a second, drifting definition
    between `vocalPlan` and the score.
