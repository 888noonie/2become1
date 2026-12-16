# ABRACADABRA-0 — implementation contract

Status:
- 2026-12-10: draft.
- 2026-12-11: revised after Hermes's review (atomicity, lane snapshot, passage
  ownership, rounding, Undo scope).
- 2026-12-11: the PM's product decisions are settled (see "PM decisions" at the
  end).

The Golden Ear is accepted and merged to local `main` (`0caf7d5`), and this branch
starts from it. The implementation and audit fixes landed on local main through `7e53dd9`.

**Principles (PM, binding).**
- The Producer waits for information. It never silently queues intent and never
  silently replaces the musician's work.
- These choices settle product questions only. They do not waive the atomicity,
  source-identity or timing acceptance checks below.

## The one sentence

Typed, not spoken: *"Put the second-chorus vocals of X over the drums from Y and the
bass from Z, and make them fit."* Three recordings already in the Library, each with a
complete stem set, become **one proposal** — Hear it / Hear mine / Keep / Reject /
Undo — that is **one undo step**, while Stop works at any moment without the model.

## Out of scope (binding)

No new audio engine, transport, AudioContext, orchestration framework, database
table or ProjectState schema change (`schemaVersion` stays 1, `TRACK_COUNT` stays 8).
No separation, no download, no speech dependency, no Selector Phase 2, no precise
Demucs work, no Performance Desk / DJ work, no preparation card (a missing stem is a
refusal that says so). Owner's Library, port 8765 and `~/.local/share/2become1` are
untouched: workers use scratch `--data-dir` and a second loopback port.

---

## 1. Source handles (independent of A/B)

Today the model names a recording only as `song: "A" | "B"`
(`producer_agent.py:543`; `id_by_group` at `:1234`).

- A **source handle** is `S1`, `S2`, … — opaque to the model. It never carries a
  track id, stem-set id, path, hash or URL.
- The browser owns the table for the conversation: `conv.sources`, a list of
  `source-handle/v1` records, sent with every turn and rebuilt when the chat history
  resets.
- `project.sourceHandleHighWater` (returned as `sourceHandleHighWater`) reserves
  issued handle numbers even after their rows are dropped. Browser and server
  allocate above it, never reuse a number within a conversation, and reset it
  only with the conversation. An absent handle at or below it is retired, not
  a new source. Direct API callers must round-trip it alongside `sources`.

```json
{ "handle": "S2", "trackId": "…", "stemSetId": "…", "title": "…",
  "bpm": 122.0, "bpmSource": "measured|entered", "key": "A minor|null",
  "roles": { "vocals": true, "drums": true, "bass": true, "other": false },
  "method": "demucs|imported", "bank": "A|B|null" }
```

- The server re-resolves every handle against the Library on every turn. If the
  stem set behind a handle changed, the handle is `SOURCE_STALE`, never silently
  re-pointed.
- `A` and `B` remain accepted as aliases for whatever is banked (backward compatible
  with every existing intent). Session text lists S-handles with title, bpm (and
  whether measured), key, available roles.
- The JSON-schema `format` enums for `source` are the session's real handles,
  exactly as section/clip/lane ids are enumerated today.
- ProjectState is unchanged: a placed clip's `asset.source` keeps the real
  `{trackId, stemSetId, role, title}` (Record Sleeves contract). Handles never enter
  ProjectState, saved arrangements or history.

## 2. Revision-aware passage identity

Today server section ids are name slugs (`A:chorus-2`, `producer_agent.py:1228-1234`)
and analysis section ids are positional (`s1…`, `listening.py:545`). Neither survives
re-analysis or a correction safely.

A **stem passport** (`stem-passport/v1`) is what `stem_passages` returns and what
`place_passages` must quote back:

```json
{ "passport": "P3", "source": "S2", "role": "vocals",
  "section": { "id": "s7", "name": "Chorus 2", "basis": "estimate|corrected",
               "confidence": 0.74 },
  "startSec": 81.412, "endSec": 103.981, "bars": 8,
  "fingerprint": "pf_<12 hex>" }
```

- `fingerprint = sha256(stemSetId, role, analysisKey, correctionsRev, startSec, endSec)`,
  where `analysisKey` is the existing cache key (`listening.py:729-733`:
  content-sha prefix + params hash incl. `ANALYSIS_VERSION`, bpm, downbeat, whisper)
  and `correctionsRev` hashes the owner's section corrections for that recording.
- `place_passages` recomputes the fingerprint; any difference is
  `PASSAGE_STALE` and the whole composition is refused. It resolves the original
  selector again against the current effective analysis: a cache rebuild can
  move a section or lyric even when it uses the same cache key.
- **Ownership is proved, not implied by the hash.** Before a passport is issued,
  the analysis document's own `stemSetId` and `contentSha256` (written by
  `listening.for_track`, `listening.py:803-806`) must equal the stem set's id and
  the track's content sha. Otherwise `ANALYSIS_MISMATCH`, and no passport.
  The deliberate full-mix exception requires an explicit null analysis stem-set
  ID, matching recording bytes, and no available vocals in the selected set. It
  does not stand in for missing vocals or permit analysis owned by another set.
  Hashing them together into the fingerprint only detects later change.
- Passports (`P1…`) are turn-scoped handles in the server's reply. The browser
  receives the resolved numbers, not the model's restatement of them.
- The model never sees fingerprints.

Each resolved compose part carries `stemSampleRate` from its validated role file. An instrumental recording can supply drums or bass using full-mix analysis. Its timing uses that stem file’s rate even when the cached analysis has no vocal-stem rate.

**Three accuracies, reported separately and never conflated:**

| Accuracy | What | Claim |
|---|---|---|
| Extraction | section start → integer sample index of the stem file at its own rate: `startFrame = round(startSec × sampleRate)`. The fetch can start a bar early; the clip in-point skips that lead-in. | Exact source-frame address, not audible onset. Against the analysis seconds the rounding is at most 0.5 / sampleRate and is reported. |
| Placement | bar → timeline seconds through `time-math.js` only; the engine starts on an output frame | the beat-to-seconds value is exact to 1e-9 s; the output-frame rounding (≤ 0.5 / 48 kHz) is reported the same way |
| Processed PCM | after Fit-to-tempo / Signalsmith stretch | measured with First Hearing (§8), reported with tolerance, never called exact |

## 3. Stem-aware discovery

- **`search_library` (extended, read).** Each row gains the already path-free
  stem matches, a `roles` map and its S-handle. Stem matches never add to `total`
  (Record Sleeves rule). The model receives the legacy `track_id` on discovery
  rows for existing Selector tools; this is not an opaque-ID boundary for search.
  Center/sides is never listed as vocals/stems.
- **`stem_passages` (new, read).**
  - Args: `source`, `role`, and one of `section` (enum id), `label` ("chorus 2"),
    `lyric` or `activity="steady"`. The activity selector uses the local stem waveform
    cache, generating peaks on a cache miss. It compares the lower quartile of
    absolute bin peaks across complete sections with at least four full bins.
    The floor is 3% of the stem maximum or 0.003 full scale, whichever is higher.
    Median and then length break ties. The winning section ID follows the usual
    passport validation. Only the passage metadata goes to the model.
    `ACTIVITY_UNAVAILABLE` ends the search and asks the musician for a new selection.
  - Returns passports, or a typed refusal: `ROLE_UNAVAILABLE`, `NOT_SEPARATED`,
    `ANALYSIS_MISSING`, `LYRIC_UNCERTAIN` (score < 0.8, asked about, not placed).
  - Calls `listening.for_track(compute=False)`, `apply_corrections`, `find_lyric` and
    `stem_set_info`.
  - **It never computes an analysis inside the model turn**, so a long analysis
    never holds the conversation request open.

### Waiting for an analysis (PM decision 4)

The musician never has to load a recording just to ask for one of its passages.

1. When a part names a recording with no analysis, `stem_passages` answers
   `ANALYSIS_MISSING`. The turn ends with the action
   `{type: "await_analysis", source, title}` and places nothing.
2. The browser shows **"Analyzing [title]"** with a visible **Cancel**. It shows
   no invented progress bar and no ETA.
3. The browser starts the analysis with the existing
   `POST /api/tracks/{id}/listening`. It runs in the server's thread pool, so the
   Studio stays usable: editing, playback, the desk and search all still work.
4. When the analysis succeeds and the request is still current, the browser
   resumes **the same request**. It re-sends the musician's own words, visibly, as
   the continuation of that request, under its original Send-time authority (§5).
   This is waiting for information, not a new or queued intent. Any change to a
   target lane in the meantime places nothing (`AUTHORITY_LOST`).
5. Nothing is placed, and the reply says which case applied, when:
   - Cancel is pressed. The request is retired at once and its fetch aborted. The
     server may still finish the analysis and cache it, and the reply says so
     honestly.
   - The analysis fails (`ANALYSIS_FAILED`).
   - The wait passes `ANALYSIS_WAIT_SEC` (`ANALYSIS_TIMEOUT`). The provisional
     ceiling is 300 seconds. Three 8-second fixtures were too short to analyse;
     repeated synthetic full mixes of 180 and 360 seconds took 0.48 and 0.97
     seconds uncached on the development host. These timings do not validate a
     production ceiling or measure real-song, vocal-stem or speech workloads.
   - The analysis comes back after the request went stale, through Stop
     everything, a newer request, Open or New (`AUTHORITY_LOST`).
6. Only one analysis wait is active per request. A second missing recording in the
   same request is analysed in turn, with its own "Analyzing [title]" line.
   The analysis wait begins after the model turn ends. An explicit new Send
   during the wait supersedes it immediately; it is not queued. The urgent-only
   input rule applies while the model turn is busy.

## 4. Three independently sourced passages in one composition

**`place_passages` (new action, tier `idea`).**

```json
{ "parts": [ { "passport": "P3", "lane": "lane-1", "bar": 9,
               "speed": "fit|natural", "gainDb": 0, "fadeIn": 0.05, "fadeOut": 0.2 } ],
  "why": "…" }
```

- `fadeIn` and `fadeOut` are measured in beats.
- Size and validation:
  - 1–3 parts per Producer idea (PM decision 1). This caps one idea only, not what
    the musician can arrange. A fourth part is `TOO_MANY_PARTS`.
  - The server validates every part.
  - **One invalid part refuses the whole composition**, and the reply names the part.
  - No partial list reaches the browser.
  - The returned action is `{type: "compose", parts: [resolved passports + lane + bar + speed]}`.
- Lane rules:
  - The lane must be one of the session's real lane ids.
  - A part's role must match the lane's role name, otherwise `LANE_ROLE_MISMATCH`.
    Bank A or B lanes are both allowed. Two parts may not share a lane in one
    composition.
- Browser side:
  - `buildIdea` / `passageSource` take a source record instead of `groups[song]`, and
    `conv.analyses` is keyed by `trackId` as well as by group.
  - Placement is `loadStemToTrack` with `newClipId`, `sourceOffsetSec`,
    `durationBeats` and `reuseAsset`, unchanged.
  - Kept clips are protected with `clearOfKept`, and a hand clip is never moved,
    trimmed or deleted. A blocked part comes in after the musician's clip or the
    composition asks.
  - Bank meaning: `groups()` reports a bank that holds more than one recording as
    `{mixed: true, sources: [...]}`.
  - **Replacing a mixed bank asks first (PM decision 2):**
    - The confirm card lists exactly which clips would be displaced and which
      recording each comes from.
    - **"Keep current bank" is the default** (focused, and what Escape does).
      "Replace" is the second button.
    - The card holds a claim on that bank. If the bank changes while the card is
      open, the confirmation expires (`CONFIRM_EXPIRED`) and nothing is replaced.
    - Confirmation is not permission to remove hand-owned clips:
      - If Replace would remove a clip the musician placed or edited (a hand bed,
        a kept idea, or any non-Producer clip), the Producer action is refused
        (`REPLACE_HAND_OWNED`).
      - The reply tells the musician to edit the bank directly.
      - The card is not offered at all in that case.

## 5. Lane and tempo ownership

- **Send-time snapshot of every lane.** The model chooses lanes only after it
  answers, so the claim cannot name them at Send. At Send the browser records
  `laneRevision[0..7]` for **all eight lanes** (`session.claim({ lanes: 'all' })`).
  When the composition arrives, `owns(token, { onlyLanes: [targets] })` checks just
  the lanes it writes: a musician edit on any target lane between Send and the
  answer places nothing (`AUTHORITY_LOST`), while edits on other lanes are free.
  - A `laneRevision[i]` is bumped where `bankRevision` is bumped today (`:218`), per
    lane touched.
  - Bank claims stay exactly as they are, a superset.
- **Tempo claim.** Any composition with a `fit` part claims tempo (`claim(…, {tempo:true})`,
  existing). A `tempoRevision` move between Send and Keep refuses the composition.
- **Compose authority (new code only).** One value captured at Send and re-checked
  after every await and immediately before stage commit, propose and the Hear-it
  batch:

  ```js
  { turn, epoch, transitions, engine, laneToken, tempoToken, signal }
  ```

  It is built from the existing primitives: First Hearing's `captureAuthority` /
  `projectMoved` / `pendingTransitions`, and the Selector's `claim` / `owns`. It does
  **not** replace or refactor the old paths (PM decision: keep both guards). If the
  Codex review shows a real defect in their cooperation, this object is where the
  fix lands for the new path.

## 6. Atomic preparation, proposal and Undo

The order is the current Producer's: **dry run before commit**. `commitStaged`
publishes buffers into `session.buffers` and charges the decode budget, so it must
never run for a composition that may still be refused.

1. Stage every part's section decode with
   `loadSource(url, { stage, signal, alive: authority.live })`.
   - The section URL is `/api/stems/{set}/audio?name={role}&start=…&duration=30|60|90`.
   - Arrangement totals are uncapped by default. Unchecking “Remove the total
     Arrangement memory limit” restores the 320 MiB section or 1024 MiB full
     limit across committed and staged audio. Per-stem limits remain 40 and
     128 MiB respectively. Browser memory can still run out.
2. Any decode failure, abort or authority loss drops the stage. Nothing is
   published or charged, and the reply names the failing part.
3. `EditEngine.propose` dry-runs the whole composition, reading lengths from the
   staged records. A refusal drops the stage and the composition whole.
4. Hear it re-checks the authority, then runs `commitStaged(stage, token)` and the
   **one batch** in the same synchronous tick. Reject, a newer turn or Stop
   everything before Hear it drops the stage uncharged.
5. Undo scope:
   - Undo of the idea writes back the old values of **the fields the idea
     wrote** and removes the clips it added. It never touches a field or clip the
     musician changed afterwards (existing Maestro/Selector rule).
   - Byte-for-byte equality, apart from retained assets, is asserted only when
     no edit came in between (A4). With a later musician edit, the test asserts
     that edit survives and the idea's own fields are restored.
   - No asset or buffer is removed by Undo. Reject and Hear mine return the
     captured mix.
6. A field the musician moves after the idea arrives is theirs (existing rule).

## 7. Urgent Stop, independent of the model

Before this mission the chat input was disabled while busy. It now stays editable;
`aria-busy` on the chat form is the one signal that a turn is running.

| Command | Typed words (whole utterance) | Effect | Model involved |
|---|---|---|---|
| Stop playback | `stop`, `stop playing` | `session.stop()` only; the idea and the turn continue | never |
| Cancel preparation | `cancel`, `never mind` | abort the model fetch, the stage signal and source loads; transport untouched | never |
| Stop everything | `stop everything` | both; the turn is retired | never |

- **While busy (PM decision 3):**
  - The text box stays editable, and only these phrases act.
  - Anything else is **not sent and not queued**. The text stays in the box, and the
    chat says so locally: "Not sent: I'm still working on your last request. Say
    stop, cancel or stop everything, or send this when I've finished."
  - No instruction is held to run later against an arrangement that may have
    changed by then.
- *Cancel* also retires an analysis wait (§3).
- **Take over and Take back (PM ruling, 2026-12-11):**
  - Typed "take over" or "take back" while busy is ordinary text: it neither acts
    nor queues, and the draft stays in the box. Typed urgency in this release is only
    the three commands above: they stop playback or work.
  - The **Take over** and **Take back buttons** change who is in control, so they act
    at once while busy. A button press is the musician's own action, not typing: it
    goes straight to the Producer (`speak` calls `submitText`, never the form) and
    leaves the draft in the box untouched.
  - Regression tests in `chorus-fit-panel.test.js`: typed "take over"/"take back"
    while busy is held (behaviour guard); each button acts while busy without
    touching the draft (both red on the old form-submit routing).
- They are routed **before** the busy check. A separate always-enabled ■ Stop control
  sits in the chat strip and maps to *Stop playback*.
- Acceptance: with a model fetch that never resolves, each command takes effect
  within one event-loop tick.
- A running Demucs job cannot be interrupted, and the reply says so (no
  separation is started in this mission anyway).

## 8. Reuse of First Hearing's acoustic capabilities

- After propose, render the **scratch** project around each entrance through the
  export path: `session.renderExcerpt` (`daw-session.js:1110`), then
  `measureExcerpt` / `describeMeasures` (`audition.js:130`, `:412`).
- The card reports measured facts: silence, clipping, entrance onset and
  vocal-over-vocal overlap. It says *"That is measurement, not listening."*
- Overlap includes audible existing vocal lanes. If the frame-zero render
  through the excerpt (including limiter lookahead) would exceed 40 seconds,
  measurement is unavailable. This is reported as unmeasured; a failed or
  skipped measurement never blocks Hear it.
- Fit ratios are stated as measured or entered and *"not beat matched"*.
- No alternative take is generated in Abracadabra-0, so there is no Compare-by-ear
  pair. That remains a follow-up.

---

## Shared server/browser contract (defined before workers start)

- **One fixture file**, `tests/fixtures/abracadabra-0/contract.json`.
  - It holds handle tables, passports, one valid `compose` action and one example of
    each refusal code.
  - pytest loads it to assert the server emits exactly these shapes.
  - `node --test` loads it to assert the browser accepts exactly these shapes and
    rejects unknown fields whole.
- **Refusal codes:** `SOURCE_STALE`, `SOURCE_UNKNOWN`, `ROLE_UNAVAILABLE`,
  `NOT_SEPARATED`, `ANALYSIS_MISSING`, `ANALYSIS_MISMATCH`, `LYRIC_UNCERTAIN`, `PASSAGE_STALE`,
  `LANE_ROLE_MISMATCH`, `LANE_DUPLICATE`, `TOO_MANY_PARTS`, `BUDGET_EXCEEDED`,
  `AUTHORITY_LOST`, `ANALYSIS_FAILED`, `ANALYSIS_TIMEOUT`, `CONFIRM_EXPIRED`,
  `REPLACE_HAND_OWNED`.
- **Action types:** `compose`, `await_analysis`.
- **Privacy:**
  - Tool results carry no paths, hashes, fingerprints or URLs to the model.
  - No audio goes to any model.
  - Heard words never go to a cloud model.
  - `mistral-large-3:675b-cloud` stays denied.

## Acceptance (mechanical)

- **A1.** Three distinct `(trackId, stemSetId)` appear in the `asset.source` of exactly
  three new clips, on role-matching lanes. Each `bufferReference` is exactly
  `/api/stems/{set}/audio?name={role}&start=…&duration=…`.
- **A2.** The vocal clip's addressed source frame is `startFrame` at the stem's
  own rate; rounding against the passport start is ≤ 0.5 / sampleRate and is
  reported. Audible onset after rendering is a separate measurement.
- **A3.** A correction made after resolve gives `PASSAGE_STALE`. The corrected
  section wins on a fresh resolve.
- **A4.** Exactly one batch. With no intervening edit, Undo is byte-equal apart
  from retained assets. With a musician edit after Keep, Undo keeps that edit.
  No asset is removed.
- **A4b.** A composition refused at dry run leaves `session.buffers` and
  `decodedBytes` unchanged.
- **A5.** No separation job is created. A recording without the role gets
  `ROLE_UNAVAILABLE` / `NOT_SEPARATED`, and nothing is placed.
- **A6.** A `fit` uses only `beat_sync` / `clip_fit_tempo` fields, and the reply states
  the ratio, measured or entered, and "not beat matched".
- **A7.** A hand edit on a claimed lane between Send and answer places nothing, with
  zero commands.
- **A8.** A hand or kept clip on a target lane is never moved, trimmed or deleted.
- **A9.** The three urgent commands work within one tick against a never-resolving
  model fetch.
- **A10.** Measurement facts appear on the card. A measure failure does not block
  Hear it.
- **A11.** A mixed-bank Replace:
  - The card lists every displaced clip with its recording, and "Keep current bank"
    is the default.
  - A bank edit while the card is open gives `CONFIRM_EXPIRED` and nothing changes.
  - A Replace that would remove a hand-owned clip is refused (`REPLACE_HAND_OWNED`)
    with no card.
- **A12.** While busy:
  - A non-urgent message is not sent: no fetch is made and the text stays in the box.
  - The local "Not sent" line appears.
  - After the turn ends, nothing from it runs.
- **A13.** A request naming a recording with no analysis:
  - It shows "Analyzing [title]" and Cancel, and no ETA or percentage.
  - The Studio's Play and edits still work meanwhile.
  - Cancel, failure, `ANALYSIS_WAIT_SEC` and a stale return each place nothing,
    and each reply names its case.
  - A success resumes the same request under its Send-time authority.

## Negative controls (each must go red on `0caf7d5` or on a named mutation)

- **N1.** The three-recording request refuses on `0caf7d5` (letter-only `buildIdea`).
- **N2.** Remove the lane-claim check: A7's test overwrites the musician's clip.
- **N3.** Analysis whose `stemSetId` or `contentSha256` differs from the stem set /
  track: `ANALYSIS_MISMATCH`, no passport.
- **N8.** Move `commitStaged` before the dry run: A4b goes red.
- **N4.** Rename a section after resolve: the name slug no longer resolves, and the
  passport id does.
- **N5.** Corrupt `paths_json` for a role: it is not listed and placing it is refused.
- **N6.** Drop `reuseAsset`: the repeat-placement check detects duplicate assets.
  This does not demonstrate a double PCM charge.
- **N7.** Restore `input.disabled = busy`: A9 goes red.
- **N9.** Make the busy input queue its text and send it after the turn: A12 goes red.
- **N10.** Skip the Send-time authority check on resume after analysis: A13's
  stale case places a clip and goes red.
- **N11.** Let Replace remove hand-owned clips after confirmation: A11 goes red.

PCM measurement is diagnostic, not an acceptance verdict. It does **not** replace
the PM's real-song listening.

## Worker split

| Worker | Owns | Never touches |
|---|---|---|
| DSF4 (server) | `producer_agent.py` (`search_library` extension, `stem_passages`, `place_passages`, session text, enums), `listening.py` correctionsRev helper, pytest + contract fixture | anything under `studio_static` |
| Sonnet (browser) | `producer-intent.js`, `arrangement-producer.js` compose path, `daw-session.js` lane claims, `producer-chat.js` urgent router, node tests | Python |
| Opus | this contract, the fixture, merge, review, live demo on a scratch port, negative controls | — |
| Codex | one audit + at most one re-check | — |

## PM decisions (settled 2026-12-11)

1. **Three parts per Producer idea.** A vocal from one recording, drums from a
   second and bass from a third. This caps one idea, not the musician's
   arrangement. Make three effortless before adding a fourth.
2. **Ask before replacing a mixed bank.**
   - The card lists the displaced clips and their recordings.
   - "Keep current bank" is the default.
   - The card expires if the bank changes.
   - Replace never removes hand-owned clips: the Producer refuses, and the musician
     edits directly.
3. **Only urgent commands while busy; the text box stays editable.**
   - An early instruction is not sent and stays in the box, and the chat says so.
   - "Stop", "cancel" and "stop everything" act at once, without the model.
4. **Wait for analysis, shown as "Analyzing [track]", with a visible Cancel.**
   - No load is needed first, and the Studio stays usable.
   - Cancel retires the request at once.
   - Nothing is placed on failure, timeout or a stale return.
   - No invented progress or ETA.

### Library alternatives for open arrangement requests (15 December 2026)

When a steady drums or bass lookup fails, an open creative brief can trigger
one additional role search per role. The Producer sees up to four other
recordings from the first ten complete sets, ranked by distance from project
tempo at half, normal or double tempo. The extra search appears in What I
checked. This is a shortlist only. The model must request another passage and
the ordinary waveform, analysis, passport and placement checks still apply.
The six-round limit stays in place. The brief detector uses English keywords
and conservative exclusions for named sources and restrictions. A specific
failed lookup still asks for a choice. A genre search can return zero when
suitable recordings lack that tag.

## Full track production (15 December 2026)

In Arrangement, choose Jam and check **Produce full track**. For a hands-off
first take, also check **Apply new Producer compositions and edit ideas
automatically**. Leave this second setting off to review before Hear it. Try
a brief such as “Keep both my vocal lanes intact. Find drums and bass from
my library, build a 64-bar arrangement with a sparse opening, a break and a
return, and taper off under the last vocal.” Save before reloading the Studio.

The checkbox sets `project.production` for this request only. It selects a
14-round tool loop with library and score reads, `draft_song` and
`finish_song`. The normal six-round, three-passage path stays available
with the box off. The mode grants no transport, confirmation or owner actions.
An analysis wait can restart the request through the existing analysis flow.

Each full track draft can specify a project tempo from 20 to 400 BPM. Omitting
it uses the original tempo. Hear it applies the reviewed tempo and clips in one
edit. Hear mine and Undo restore the original tempo unless the musician has
changed it. The tempo affects existing fitted clips and the time covered by
manual clips. Source bounds still apply. The server routes a misplaced role
to the matching lane in the same bank, or the other bank if the first is
occupied by existing material. The draft report lists corrections. If neither
lane is free across all copies, Producer receives the occupied spans to revise.

Each complete draft uses current passage IDs. A part specifies the lane,
one-based bar, project length in bars and optional consecutive copy count
(including the first), plus the ordinary speed, gain and fade controls.
Each copy uses the same in-point. The draft report gives the revision, occupied
bar spans and remaining clip count. A valid draft replaces the old one. A failed revision leaves the previous valid draft available for explicit review. Only a
separate finish call for the current valid revision can return a composition.
The server checks the files and passage fingerprints again. Natural speed
keeps the original tempo. Fit uses the literal tempo ratio, including on
half-time recordings. Neither guarantees a beat-aligned loop.

The browser verifies the whole plan against actual decoded durations,
preserves existing clips and refuses overlapping parts on one lane. Existing
clips count towards the 32-clip export limit. Repeated cuts share decoded
audio. The browser renders the opening, up to 16 bars or 39 seconds, on a
scratch project. At a peak of -1 dBFS or above it can try lowering the new
clips by up to 3 dB. It keeps the alternative only for a lower peak of at
least -12 dBFS with no new problem category. No later section is certified.
A failed measurement is disclosed. The result is one editable batch with
Hear mine, Keep, Reject and Undo. The browser does not start playback.

The tool limit bounds a request. The model can still stop early, choose
short material or miss an instruction. Numbered handle instructions like
“S3 verse 1 bass” get an additional explicit section check. Free-form names
are interpreted by the model. Review the source list before keeping a take.

### Finishing an arrangement and finding missing parts

After six discovery rounds (14 for full tracks), an unfinished turn with
passages and no pending action can use two more calls. Only placement or
draft and finish are available. The original passage identities and
validation rules still apply.

In Jam, open **YouTube fallback in Jam** and enter public search words
before sending the brief. A blank field disables it. Any agent reply with
no action can trigger this search, including a clarification. YouTube gets
the separate query. Search checks up to 20 results and offers at most five
videos between 30 seconds and ten minutes. Titles and BPM claims are
unverified. Check the link and permission before selecting one recording.

The approval button queues the normal YouTube import. Studio follows
auto separation and checks all four playable roles on one Demucs set.
If necessary it requests explicit Demucs when there is no active job.
A new request or a project change prevents continuation. Stop ends the
wait and jobs already submitted may still finish in Activity. Once ready,
the original brief continues with the imported source handle. Analysis
and the usual arrangement checks still apply. No result guarantees a
suitable part. The search field clears on import.
