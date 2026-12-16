# Contract: Call & Response v1 (OPERATION THE LIVING SCORE, step 3)

Owner's acceptance criteria (Richard and Astra, 2026-12-13):
- find meaningful openings across DISTINCT vocal sources;
- consider instrument activity, phrase boundaries and space;
- keep phrases whole (emotional integrity);
- explain each placement with measured score evidence;
- highlight the opening in the Living Score;
- Hear it → Hear mine → Keep → Undo;
- protect the musician's edits;
- never apply silently;
- the Producer MAY conclude that no convincing answer exists.

## The engine: `js/arrangement/call-response.js` (pure, no DOM, no audio, no fetch)

`findCallResponse(state, { peaksFor, wordsFor, call = null, answer = null, keptClipIds = [], max = 5 })` returns:
```
{ version: 'call-response/v1',
  call:   { lane, stemSetId, title } | null,
  answer: { lane, stemSetId, title } | null,
  proposals: [ Proposal, ... ],              // best first, at most `max`
  declined: null | { code, reason, considered: { openings, candidates, rejected: { <reason-code>: count } } } }
```
`proposals` is empty exactly when `declined` is set.

`Proposal`:
```
{ id,                       // stable: hash of call lane + opening + answer source span
  opening: { lane, startBeat, endBeat, fromBar, toBar },   // fromBar/toBar 0-based, toBar exclusive
  callPhrase:   { lane, startBeat, endBeat, text },        // the phrase being answered
  answerPhrase: { stemSetId, sourceStartSec, sourceEndSec, text, meanConfidence },
  place: { trackIndex, assetId, timelineStartBeat, durationBeats, sourceOffsetSec,
           fadeInBeats, fadeOutBeats, stretch: 'natural'|'beat_sync' },
  fit: { answerBeats, openingBeats, ratio, breathBeats, tailBeats },
  facts:    explainOpening(...).facts,     // reused from score-reasons.js, never re-derived
  sentence: string,                        // built from facts + fit only, never model text
  score: number }                          // for ranking only; never shown as quality
```

## Musical rules (binding)
1. **One reading.**
   - Activity comes from `buildScore(state, {mode:'arrangement', resolution:'beat', peaksFor, wordsFor})` and `explainOpening` (score-reasons.js). No other peak reading.
   - Answer material: the words come from `wordsFor(stemSetId)` in ABSOLUTE stem seconds. Group them into phrases with the matrix rule: a gap shorter than `PHRASE_GAP_BEATS` (vocal-map.js) at the project tempo continues the phrase.
   - Convert seconds and beats only through time-math.js.
2. **Distinct sources.** The call and the answer are vocal lanes (`role === 'vocals'`) holding clips from DIFFERENT stemSetIds.
   - Defaults: the call is the vocal lane with the most phrases in the arrangement; the answer is the other vocal source with the most usable phrases.
   - Fewer than two distinct vocal sources gives `declined.code = 'ONE_VOICE'`.
   - No Lens words for either source gives `NO_TRANSCRIPT`, because phrase edges are unknown and we never guess them from loudness here.
3. **Openings.** After each call phrase, the opening runs from that phrase's end to the earliest of: the next phrase start on ANY vocal lane, the end of the call lane's clips, or the song end.
   - It is kept only when it is at least 2 beats long, and `explainOpening` (rebuilt at beat resolution, or the equivalent cell check) says every vocal lane is measured free (level 0 AND density 0) in every cell.
   - Any NO_PEAKS cell in the window rejects it (`unmeasured`). It is never treated as space.
4. **Whole phrases only.**
   - An answer phrase is used whole, from its first word's start minus 0.08 s to its last word's end plus 0.15 s, clamped to the asset's decoded span (for a section asset, the section).
   - It is never cut mid-phrase and never stitched from two phrases.
   - Reject when the mean word confidence is below 0.6 (`low_confidence`), or the phrase has 1 word and lasts under 0.4 s (`fragment`).
5. **Fit.**
   - Answer beats are its source seconds at the tempo it will play at. `beat_sync` applies only when the answer asset has a measured nativeBpm and the answer lane's existing clip already uses beat_sync. Otherwise it plays `natural` at the project tempo, and the sentence says it plays at its own speed.
   - Start = call end + breath. The breath is at least 0.5 beat, snapped up to the next half beat.
   - It must end at least 0.25 beat before the opening end.
   - 0.5 ≤ answerBeats / openingBeats ≤ 1 (`too_long` / `too_short`). Preferred band 0.6–0.95.
   - Never pitch-shift. Never stretch beyond the tempo fit.
6. **Placement adds exactly ONE clip; nothing else.**
   - It goes on the answer lane (the lane holding the answer source's clips). Overlaps are summed, and the answer lane is measured silent there.
   - It never splits, trims, moves, mutes or deletes an existing clip.
   - It never lands on or overlaps a kept Producer clip (`keptClipIds`, giving `kept_clip`) or a clip the musician placed by hand in that span (any clip whose span intersects AND which is not the answer source's continuous bed: `occupied`).
   - Fades: in 0.05 beat (minimum 10 ms), out 0.25 beat.
   - The asset is reused: same assetId, sourceOffsetSec inside it.
7. **Ranking.** In the preferred fit band, a phrase-aligned breath and a start on a beat or bar ranks higher. Penalties:
   - reusing the answer phrase the answer voice already sings within 4 bars of the opening;
   - an opening where every instrument lane is silent (a full break), because a lone answer there is exposed. Still allowed.
   Ranking never overrides a rule.
8. **The right to decline.**
   - If no candidate passes every rule, or the best score is under the threshold (a named constant), return `declined` with:
     - `code: 'NO_CONVINCING_ANSWER'`;
     - a plain reason built from the rejection counts, e.g. "I found 6 openings after A's phrases, but B's phrases were all longer than the space (4), or were fragments (2). I'd rather not force one in.";
     - `considered`.
   - Never relax a rule to produce something.
9. **Sentence.** The `explainOpening` sentence (vocal-opening kind), plus what is placed and why it fits. For example: 'Bars 9–10: room for another singer… Answer: B's "carry me home" (3.5 beats) in the 4-beat space after A's "I remember", with a half-beat breath.' The words are local only (shown to the musician), never sent anywhere.

## The Studio side (integration)
- Triggers, all through the same engine call:
  - a "Call & Response" button in the Arrangement Producer;
  - the typed keyword ("call and response", "answer her", "answer him", "let them answer each other"), through the existing creativeDirection keyword map, which says no model was used;
  - a tool for the tool-using Producer: an `actions.json` entry `call_response`, tier `idea`, args `{call?: lane, answer?: lane, next?: boolean}`.
- The proposal becomes ONE idea through the existing `offer()` path:
  - the fields are a single `loadStemToTrack` with `newClipId 'idea-cr-<hash>'`, `reuseAsset`, `sourceOffsetSec`, `durationBeats`, plus clip fades and the stretch;
  - dry-run with `propose`;
  - Hear it / Hear mine / Keep / Undo exactly as for every idea. The idea is never applied without Hear it or Approve.
  - **Freshness.** Compute the proposal from `session.state` synchronously and offer it in the same tick. If any await happens in between, recompute against the current state and re-check with the existing authority (`captureAuthority` / `realise` guards). A proposal whose opening is no longer measured free is dropped with a reason.
- "Try another" offers the next proposal and replaces the heard idea as ONE undo step (the existing supersede path). When none remain, it says so.
- The idea card shows the sentence. **Clicking the sentence** opens or focuses the Living Score, scrolls to the opening, and highlights:
  - the opening bars on the call and answer columns;
  - the call phrase;
  - the instrument columns, dimly.
  It uses a new `highlight({lanes, fromBeat, toBeat, callLane, answerLane})` on the score columns, cleared by Escape or the next click.
- `declined` is shown as the Producer's honest reply. Nothing is placed.

## Amendments (Opus, after CR-1 round 1)
- **A.** Openings are read at beat resolution. `partial_bar` is removed.
  `explainOpening` gains a beat mode (`fromBeat`/`toBeat` on a beat matrix),
  and the sentence uses bar-and-beat positions.
- **B.** The fit floor is 0.25 and the preferred band 0.35–0.95. A short answer
  leaves its space after it, and the sentence says so.
- **Unchanged from round 1.** A vocal lane that sounds where no phrase marks it
  is refused (`active`). Uncovered cells are not "unmeasured". `place.stretch`
  is descriptive, and the fades are a separate `setClipFades` in the same batch.

## Amendments (Opus, after the Junior 3 audit, 2026-12-16)
- **C. Edge cells (rule 3 as built).** An opening runs from the call phrase's
  end to the next singer's start, and those two partial beat cells hold the
  bounding phrases' own audio. The measured-free reading therefore covers the
  whole beat cells inside the opening, `ceil(start)` to `floor(end)`. With no
  whole cell, the opening is refused (`opening_too_short`). Known limit: sound
  inside an edge cell from a THIRD voice that no phrase marks is not read.
- **D. Unmeasured instrument lanes.** A muted instrument lane, or one with no
  peaks in the window, makes the opening `unmeasured`, exactly as a vocal lane
  does. An opening the sentence would call "can't confirm this space" is never
  offered.
- **E. Wording.** A lane with no clip in the window "has no clip here". "Silent
  (measured)" is said only for a lane with a measured cell there.
- **F. One idea on the lanes.** A fresh Call & Response while any idea is heard
  is refused with a sentence, and so is Ask for an idea / Ask for a clip idea
  (re-check, F1). Only Try another swaps a heard answer, as one undo step. An idea that changes while the engine loads for the first time
  also ends the ask.
- **G. Privacy of the sentence (rule 9, enforced on the server).** The sentence
  quotes sung words and becomes a Producer chat line. The agent route
  (`producer_agent.run`) sends earlier Producer turns to a model only where it
  may send lyric text: a local model under `local` or `local-cloud`. It never
  sends them to a cloud model. Otherwise it drops them and says so
  (`LYRICS_HISTORY_NOTE`). The converse route never sends Producer turns.

## Known limits (Junior 3 audit, recorded, not fixed)
- An explicit `call` lane is honoured as a SOURCE. When that source sits on two
  lanes, the lane with the most phrases is answered (CR-4).
- A hand-placed clip from the answer source's own stem set, intersecting the
  answer span, is treated as part of its bed rather than `occupied` (CR-6). The
  answer lane must still measure silent there.
- The first-load idea check (F) is a guard on a first-use await. No test drives
  the real lazy import.
- A Call & Response pressed while an older model turn is still answering can
  be replaced by that turn's own `call_response` action, if the newer answer
  is still only on offer (re-check F3). A heard answer is protected by F, so
  nothing is left on the lanes.

## Re-check (Junior 3, DSF4.1, after the main merge, 2026-12-16)
- All four c19815d fixes confirmed closed.
- F1 (Ask buttons over a heard answer) fixed; F2 (a lane name written while the
  model had words outliving a later stricter setting) closed by locking
  `lane_name` on every turn that has words; F3 recorded above.
