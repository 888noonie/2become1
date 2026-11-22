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

`node tests/browser/first_hearing_journey.js`: **20/20 pass**. It uses two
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
| B vocal first heard vs its planned beat | +0.41 s (under a −60 dB entrance curve) | +0.41 s |
| Largest bar-to-bar loudness step | −2.3 dB | −2.2 dB |
| Measured problems | `DRUM_DROPOUT` | none |
| Render time | 9.5 s (4 bounces) | 6.9 s (2 bounces; the vocal groups were identical and reused) |

The Producer chose the crossfade "because it removed drum dropout and added
none". The committed lanes, measured again as exported, show no dropout
(lowest drum level −7.1 dB).

Consistency with Export: the excerpt and a full export of the same lanes
agree to within 1.07×10⁻⁶ (−119.4 dBFS) at worst. They are **not
bit-identical**. The control explains why: the same export rendered twice
differs by up to 6.0×10⁻⁷ by itself, so the offline renderer is not
bit-deterministic. The export peak is −0.30 dBFS, with no non-finite samples.

Take over during the second take's measurement returned the input in 63 ms,
and nothing landed afterwards.

## Regression runs on this branch

| Run | Result |
| --- | --- |
| `npm test` | see the final report for the exact-HEAD count |
| `node tests/browser/maestro_journey.js` | 31/31. Live vs export: 50 ms envelope correlation 0.963 at 115 ms lag, median −0.12 dB |
| `node tests/browser/chorus_fit_journey.js` | 28/28 |
| `node tests/browser/first_hearing_journey.js` | 20/20 |

Python source is unchanged, so pytest was not re-run.

Both older journeys looked for the phrase "did not audition the audio". They
now accept the measured wording, "measurement, not listening", as well. The
Chorus Fit journey's reply wait went from 20 s to 60 s, and it now logs each
wait (see the limits below).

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
