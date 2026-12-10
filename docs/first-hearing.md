# OPERATION FIRST HEARING: the Producer measures its own take

Branch `claude/first-hearing`, started from `06bdae9` (application `cbe6984`).

## What changed

Before this branch, **Take the decks** chose one of four structures by index
and committed it without hearing it. Now, before it writes anything, the
Producer:

1. builds the exact ProjectState the take would produce, on a scratch
   `EditEngine` made from a snapshot of the lanes;
2. bounces that copy through the export path up to just past the handoff;
3. measures the PCM that came back;
4. if the measurement finds a drum dropout or a level jump at the handoff,
   builds one alternative (a drum crossfade), measures that too, and writes
   the one with fewer measured problems. On a tie it keeps the take it was
   asked for;
5. reports the numbers in its reply, and says the numbers are measurement,
   not listening.

| Piece | File |
| --- | --- |
| Measures: 50 ms envelopes, peak, full-scale samples, silence, drum continuity (one-beat energy), vocal overlap, level across the handoff, per-bar loudness, entrance timing, candidate comparison | `js/arrangement/audition.js` (pure, no rendering) |
| Bounce a candidate state, never the live one, through `compileRenderPlan` + `renderOffline` (Signalsmith, limiter), cut at `endBeat`, optionally one lane group | `DawSession.renderExcerpt` |
| Candidate state, crossfade variant, marks, orchestration, stop checks | `auditionTake` and helpers in `js/components/arrangement-producer.js` |
| Outgoing bed runs on under the incoming part: `trim.overlapBeats` | `buildIdea` trims in `js/arrangement/producer-intent.js` |
| The breakdown plan declares its drum break: `drumBreak: true` | `arrangementPlans` in `js/arrangement/chorus-fit.js` |

There is still one ProjectState and one edit API. Nothing new is stored in the
project. The measurement lives in `session.lastAudition`, like
`session.lastExport`.

## The rules it keeps

- **Nothing is written while measuring.** The Chromium journey wraps
  `renderExcerpt` and checks that the edit revision is the same before and
  after every one of the six renders.
- **A chosen break is not a fault.** The breakdown plan names its drum
  silence, from where A's drums stop until B's drums have finished fading in.
  A gap inside that span is reported as the chosen break. The same gap
  anywhere else is a dropout. A quiet passage alone is not penalised:
  silence means a 50 ms mix level below −50 dBFS held for 0.5 s or longer.
- **The musician wins.**
  - The audition opens the load snapshot (`conv.loadBase`) when the take is
    asked for, and `realise` inherits it. A hand edit made while the audition
    loads or renders keeps the hand value.
  - If the lanes change during the measurement, the measurement is set aside
    and the reply says so.
  - Kept clips go through the same `respectKept` and `followTempo` as the
    real write.
- **Stale work never lands.** Each load and each render is checked against
  the turn, the epoch, Take over, You play, a new arrangement, and replaced
  songs. `realise` also compares against the project and songs from the
  moment of the request, so a change during the audition cannot slip past it.
- **Sources are untouched.** Rendering reads slices of the decoded PCM. The
  journey checks that the sources are finite and unchanged afterwards, and the
  Node test checks a checksum.
- **Undo.** The chosen take is an ordinary batch. Hear mine returns A's drums
  to their length and fade.

## Measured, in Chromium

`node tests/browser/first_hearing_journey.js`: **21/21 pass**. It uses two
synthetic songs at 100 BPM, every stem the same tone-and-click mix, on a
temporary Studio, and makes no model call.

The Producer rendered bars 1 to 9 beat 4.17 (20.98 s) of each candidate for
the `lock` plan (A keeps drums and bass, B sings):

| Measure | As planned | With a drum crossfade |
| --- | --- | --- |
| Drums at the handoff (beat 27.17), one-beat energy vs their own level | **15.1 dB down for 0.5 s** (dropout) | never more than 7.1 dB down, no gap |
| Mix level, one bar before → after the handoff | −8.4 → −11.6 dB (−3.3) | −8.3 → −11.4 dB (−3.1) |
| Peak / samples at full scale | −0.30 dBFS / 0 | −0.30 dBFS / 0 |
| Both songs' vocals together | 0 s | 0 s |
| Largest bar-to-bar loudness step | −2.3 dB | −2.2 dB |
| Measured problems | `DRUM_DROPOUT` | none |
| Render time | 9.5 s (4 bounces) | 6.9 s (2 bounces; the vocal groups were identical and reused) |

The Producer chose the crossfade "because it removed drum dropout and added
none". The committed lanes, measured again as exported, show no dropout
(lowest drum level −7.1 dB).

Consistency with Export: on the final run, the excerpt and a full export of
the same lanes agreed to within 7.7×10⁻⁷ (−122 dBFS) at worst. They are
**not bit-identical**. The control explains why: in the same run, one export
rendered twice differed by up to 1.25×10⁻⁶ from itself. The offline renderer
is not bit-deterministic, and across runs the worst difference fell between
5×10⁻⁷ and 1.3×10⁻⁶. The export peak is −0.30 dBFS, with no non-finite samples.

Take over during the second take's measurement returned the input in 45 ms
while a render was in flight. The journey then waited for the retired render
to settle: nothing landed, and a hash of every decoded source was unchanged.

## Regression runs on this branch

| Run | Result |
| --- | --- |
| `npm test` | 1,070 pass, 0 fail, 1 skipped (the untracked bounce artifact), on the round-4 repair |
| `node tests/browser/maestro_journey.js` | 31/31. Live vs export: 50 ms envelope correlation 0.963 at 115 ms lag, median −0.12 dB |
| `node tests/browser/chorus_fit_journey.js` | 28/28 |
| `node tests/browser/first_hearing_journey.js` | 21/21 |

Python source is unchanged, so pytest was not re-run.

Both older journeys looked for the phrase "did not audition the audio". They
now accept the measured wording, "measurement, not listening", as well. The
Chorus Fit journey's reply wait went from 20 s to 60 s, and it now logs each
wait (see the limits below).

## Codex review, round 1 (`5752456`): BLOCKED, then repaired

Codex reproduced every blocker with a runnable test. Each repair below has a
test in `tests/frontend/first-hearing-panel.test.js` or
`tests/frontend/arrangement/audition.test.js`. All six new tests fail on
`5752456` and pass after the repair.

1. **Blocker: a retired take cleared the newer take's hand-edit
   protection.** The cause was one shared `conv.loadBase`.
   - Each audition now owns a `load` object, and `realise` inherits it only
     when `conv.loadBase` is still that object.
   - Every cleanup releases only its own snapshot.
   - A retired take restores `conv.plan` only if it still holds that take's
     plan.
2. **Blocker: Keep during a render.** Keep changes ownership without an edit
   revision. The audition now also stamps the kept set, the hearing state and
   the idea's fields. A change sets the measurement aside, and the reply says
   so.
3. **You play left the input disabled and the fetch running.** It now retires
   the turn as Take over does. `#decode` also throws on an aborted signal
   before caching, so a cancelled load leaves no buffer, byte count or peaks
   behind.
4. **The 40 s cap could exclude the handoff.** The capped span is now centred
   on the handoff. A handoff without a bar either side is reported as *not
   measured* (`HANDOFF_NOT_COVERED`) instead of an 84 dB jump read from an
   empty envelope.
5. **A chosen break hid a second dropout.** Every gap is classified on its
   own. A drum group with no usable level at all is `DRUMS_SILENT`.
6. **An entrance on a bus that was already sounding was timed from the
   outgoing drums.** Such an entrance is now *not measured*. "Quiet before"
   means the whole beat before the entrance, not one 50 ms frame.
7. **Overstated wording.**
   - Silence is now "below −50 dBFS for N s".
   - The vocal measure is "both vocal stems active together, in all".
   - An alternative that removes one problem but adds another no longer wins.
     The reply names what was added.
8. **The hand-trim test read back an unchanged length** (`newDurationBeats` is
   not a `trimClip` argument). It now trims by `deltaBeats`, from 50 to 40
   beats, a length the take would overwrite, and asserts the trim landed.

The Chromium journey now gates Take over on a render actually in flight,
waits for that render to settle, and compares source hashes.

## Codex review, round 2 (`47e223a`): BLOCKED, then repaired

Codex confirmed that both round-1 blockers pass its original reproductions. It
then reproduced two new blockers. Each repair below has a test that fails on
`47e223a`.

1. **Blocker: Open during a measurement committed and played the old take.**
   `open()` retires playback and empties the buffer cache before it swaps the
   edit engine, so the audition's project stamp had not changed yet.
   `DawSession.transitions` now counts Open and New from the moment they
   begin. The audition, `realise`, the write and Play all check it.
2. **Blocker: a later take trimmed a drum bed the musician kept or
   lengthened.** This was already true on `06bdae9`. The crossfade made it
   easy to reach. Bed trims in `buildIdea` now skip every clip in
   `spec.protect`, and the reply says the clip "stays as you set it". That set
   holds the kept clips plus any bed clip changed by hand while an idea was
   heard. The scratch candidate and the real write both go through this rule.
3. **Cancellation.**
   - A decode that began before Open or New is not cached after it.
   - A failed bounce waits for its siblings (`Promise.allSettled`) before the
     unmeasured fallback writes.
   - `realise` releases its own snapshot on its refusal paths.
   - The plan is restored only by the turn that set it.
4. **Window.**
   - The 40 s cap is strict.
   - Coverage is checked in sample frames, so exactly a bar either side at
     135 BPM counts.
   - At 10 BPM a bar either side cannot fit in 40 s. The span stays capped,
     and the handoff is reported as not measured.
5. **Meters.**
   - Lane groups muted, or silenced by another lane's solo, are not scored.
   - `DRUMS_SILENT` needs the whole span below the floor.
   - An entrance is credited only with sound within two beats of its mark.
     Otherwise it is reported as not heard (a note).
   - A steady quiet mix is a level reading. It only counts as `SILENCE` when
     it is also 12 dB under the excerpt's own level.
   - A gap is split at declared break edges.
   - The comparison counts each code ("removed 1 of 2 drum dropouts").
6. **Crossfade timing.** The overlap is measured from where the incoming drums
   actually landed, so a kept clip that pushes them later is followed.

Codex's own scripts for round 2 are kept outside the repository, in
`MISIX-worktrees/fh-review/round2-*.mjs`. On the repaired code, 13 of its 17
cases pass. The other four expect a different design:

- **10 BPM measured inside 40 s.** A bar is 24 s at that tempo, so this cannot
  be done. The span is reported as not covered instead, which is what Codex's
  own fix proposed.
- **A wholly zero drum signal not called silent.** The meter reads the PCM it
  is given. The Producer now leaves muted lane groups out, and Codex's solo
  case passes.
- **The handoff wording.** Fixed after the run: the reply now says the excerpt
  "did not hold a full bar on both sides".
- **The removed-count wording.** The new text, "1 of 2 drum dropouts", is
  more exact than the pattern it expected.

## Codex review, round 3 (`773d089`): BLOCKED, then repaired

Codex confirmed the round-2 repairs and accepted the four disputed cases as
sound design. It reproduced four new blockers. Each repair below has a test
that fails on `773d089`.

1. **Blocker, my own bug.** A ranked-match follow-up such as *Try the next
   best match instead* wrote, then threw `transitions is not defined` before
   Play. The round-2 stamp check had been pasted into the wrong function. That
   path now captures its own stamp.
2. **Blocker: a take asked for while Open was already pending wrote and
   played the old project.** `DawSession.pendingTransitions` counts Open and
   New calls still in flight. While one is pending, no Producer write or Play
   goes ahead (`projectMoved`). Open and New also abort the session's passage
   fetches (`loadSource` joins the caller's signal to a project signal).
3. **Blocker: hand-trim protection lasted one take.** Bed ownership is now
   kept per project in `conv.handBeds`. It compares each bed clip with what
   the Producer last wrote to it:
   - The Producer's own writes are excluded. `session.apply` notifies
     synchronously, so a `conv.writing` flag marks a write in progress.
   - A bed put back exactly as it first appeared (an Undo, for example) is
     not owned.
   - The reply names a spared bed and says it may still play under the take.
4. **Blocker: an edit between the measurement and the write.** Validity is
   checked again right before the write. In decks mode that is just before
   Hear it, because `realise` only offers the idea there. The measurement is
   published (`session.lastAudition`) only after the write it describes has
   landed.

Should-fix:

- The handoff averages are split at the exact sample.
- An entrance is timed only when the caller says its clip is alone on its
  lanes from a beat before to two beats after. The Producer works that out
  from the clips.
- The excerpt must hold two beats after the mark.
- The drum reference is the upper quartile of the frames where drums sound.
- An alternative that loses a measure the first candidate had cannot win.
- Muted incoming drums are not scored.
- Break edges are exact.

### Open product question for the PM

Codex's case *"a hand-trimmed bed before the first take is preserved"* still
fails on purpose. Two reviewed rules point different ways here:

| Rule | Source |
| --- | --- |
| A vocal bed the musician split before the first take is trimmed or moved so two vocals never sing together, and the reply names each piece | The Maestro, accepted, with tests |
| Every bed the musician shaped is never trimmed | Codex round 3 |

This branch follows a narrower rule: a bed changed by hand **after the
Producer wrote it** belongs to the musician. A bed shaped before the
Producer touched it follows the accepted trim rule. If the PM wants the
stricter rule, change one line in `noteHandBeds`, and the three Maestro
split-bed tests have to change with it.

Codex's case *"a lane edit in the audition-to-write handoff"* also still
fails. Its instrumentation edits the lanes when the measurement is
published, and publication now comes after the write. So that edit is a
change made after the write, and the measurement is still a correct
description of what was written.

## Codex review, round 4 (`2e5ca0f`): BLOCKED, repaired, not re-reviewed

Codex confirmed every round-3 repair and accepted both open positions as
sound. It reproduced three blockers, each also present on `5752456`:

1. A retired turn could still write and play once a newer turn had put the
   mode back to decks. `commitArrangement` and the ranked-match path now
   check their own turn and epoch after every await.
2. Reloading another section of the same recording was not seen as a change.
   `DawSession.importGeneration` is now part of the bank stamp.
3. Hear mine (`writeAll`) and typed Play ignored a pending Open. Both now
   refuse while one is pending.

Also fixed:

- Handoff and entrance coverage are exact to the sample.
- The onset scan reads samples, including a final partial window.
- Export snapshots the state before saving, so the bounce matches the saved
  revision. That bug was already on `06bdae9`.

All ten of Codex's round-4 reproductions pass on the repaired commit. **No
fifth review has run.** That commit is unreviewed by Codex.

## Limits, stated plainly

- **Latency.** A measured take takes 15 to 30 s on this laptop, against about
  2 s before. Chromium ran the offline bounces one after another; running them
  in parallel gained nothing. The full-mix bounce runs at about 4× real time
  with 10 stretched clips. Rendering always starts at frame 0, so it matches
  the export, and a chorus late in a real song costs more. Take over stays
  instant.
- The measures are signal measures on synthetic songs. They do not show
  whether a crossfade suits the music. Its drums are linear amplitude fades
  that dip about 3 dB at the middle.
- A bed clip the musician kept or edited is never trimmed. Under a new
  vocal it can therefore keep sounding. The reply names it, and nothing
  repairs it.
- Bar loudness uses bar-length bins counted from the excerpt start, not the
  project's bar lines.
- One alternative, one kind of repair (drum handoff). Vocal overlap, clipping,
  silence and late entrances are measured and reported, but not repaired.
- Only Take the decks, Try another, More energy and Previous vocal (all of
  which go through `commitArrangement`) are measured. Jam ideas and typed
  refinements are not.
- The comparison counts problems. It is not a score of taste, and a tie keeps
  the take that was asked for.
- No real songs were rendered. The PM listening step below is still open.

## PM demonstration (about 3 minutes)

1. Bring two separated songs onto the lanes and press **Take the decks**. The
   status reads *Rendering and measuring the take before I place it…*. If the
   drums drop out at the handoff, a second line says it is measuring a
   crossfade.
2. Read the reply. It gives the drum level at the handoff for each version and
   says which version it used and why.
3. Listen through the handoff. Then press **Hear mine** and listen to the
   original handoff. Judge whether the crossfade is better music. The
   measurement cannot tell you that.
4. Press **Try another** twice to reach *The drums drop out, then return*. The
   reply names the drum silence as the chosen break, not as a fault.
5. Press **Try another** and then **Take over** at once. Nothing new should
   land.

## JUNIOR REPAIR 002 — three corrected invariants (ad65359)

A bounded correction after three reproduced blockers. No audio DSP, renderer,
model, project model or timing measurement changed. No clearance is claimed;
the next step is a read-only Codex review of the repaired commit.

- **Retired transport (BLOCKER 1).** `DawSession` now mints a transport
  operation token (`transportToken()`), a `play(token)` records the operation
  that owns the live playback, and `stopOwned(token)` stops only that owner's
  transport. `commitArrangement`'s retired callback uses `stopOwned` instead
  of an unconditional `session.stop()`, so a retired take cannot stop (or, via
  `_playTicket`, cancel) the musician's newer Play. Takeover paths still call
  the legitimate unguarded `session.stop()`. Regression:
  `node --test --test-name-pattern="BLOCKER 1" tests/frontend/chorus-fit-panel.test.js`.
- **Late save identity (BLOCKER 2).** `DawSession.save()` captures the
  initiating `this.edit` identity and `this.transitions` generation at the
  start and, when the response arrives, refuses to update project metadata if a
  newer arrangement (Open/New) has taken the session; the obsolete export
  fails clearly. Both the Save and Export button handlers already catch this.
  Regression: `node --test --test-name-pattern="BLOCKER 2" tests/frontend/arrangement/full-house.test.js`.
- **Timing-evidence freshness (BLOCKER 3).** The audition report now carries the
  existing `conv.turn`/`conv.epoch` lifecycle markers. The Chorus Fit journey
  reads `session.lastAudition.candidates[*].measures.renderMs` through a
  test-only validator (`tests/browser/audition-evidence.js`) that accepts
  evidence only for a fresh, completed audition with a strictly newer turn, a
  positive finite renderMs per candidate, and the expected 2/2/1 pattern.
  Stale/missing evidence is an explicit failed check / absent-data status, not
  a silent PASS. The 60-second reply wait is unchanged. Regressions:
  `node --test tests/frontend/arrangement/audition-evidence.test.js`,
  `node --test --test-name-pattern="BLOCKER 3" tests/frontend/first-hearing-panel.test.js`,
  `node tests/browser/chorus_fit_journey.js`.

## JUNIOR REPAIR 003 — bounded concurrency corrections (d6aaa98)

Two races closed by explicit per-request authority. No model, GPU, project
model, renderer or save-identity changes. The already-cleared delayed-save
identity repair is untouched. No clearance is claimed; the next step is one
short Codex challenge on the repaired HEAD.

- **BLOCKER 1 — each Play request has its own authority.** `DawSession.play()`
  now bumps `_playTicket` at the START of every Play request (previously only
  `stop()` did), and re-checks its own authority plus an optional `valid`
  predicate at each async boundary and immediately before `engine.play()`.
  A newer Play, a Stop, or a Jam together/Take over/You play retirement
  therefore supersedes a deferred Play before its late resume can reach the
  engine. `commitArrangement` passes `stillMine` (its own retirement check)
  to `play()` and uses `stopOwned` (which re-checks transport ownership) for
  cleanup; the unconditional `session.stop()` fallback is removed. Invariant:
  a request may act on the transport only while it is still the authoritative,
  non-withdrawn request and only for playback it actually started.
- **BLOCKER 2 — evidence belongs to a completed take and active project.**
  Each take request mints an explicit `requestId` (`conv.auditionSeq`) and
  records `session.activeAuditionRequest`. The audition report carries
  `requestId`, `projectGeneration` (the existing `session.transitions`) and a
  `status` that is `'pending'` at publication and becomes `'completed'` ONLY at
  the take's terminal successful reply; a cancelled/retired take stays
  `'pending'` or is marked `'cancelled'`. The pure validator
  (`tests/browser/audition-evidence.js`) now requires `status === 'completed'`,
  an exact `expectedRequest` match, and `report.projectGeneration === active
  projectGeneration`, on top of the existing turn/epoch/candidate/renderMs
  checks. Opening/reopening any project bumps `transitions`, so a report from a
  previous generation is rejected even when the project id is unchanged.
- **Negative controls (RED on d6aaa98, GREEN here).** `chorus-fit-panel.test.js`
  A/B (superseded Play; retired Play neither starts nor stops),
  `audition-evidence.test.js` C/D (cancelled report; wrong project generation).
  The 60-second browser wait is unchanged. Tests: focused transport/Producer/
  validator suites, `npm test`, and the First Hearing / Chorus Fit / Maestro
  browser journeys sequentially.
