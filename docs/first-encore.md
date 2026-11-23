# OPERATION FIRST ENCORE: Compare by ear

Branch `claude/first-encore`, started from the First Hearing checkpoint
`dbc92e2`. That history is unchanged; this branch only adds to it. Not merged,
not pushed.

## The gap

First Hearing renders two candidate takes through the export engine, measures
both, and writes the one with fewer measured problems. The musician could only
hear the take that was written. **Hear mine** goes back to *before the take*,
not to the other candidate. So the one judgement the measurement cannot make
(is the crossfade better music?) had no tool. The PM demo step 3 asked the
musician to remember one handoff while listening to a different comparison.

## What the musician gets

After a measured take with two candidates, the Producer card shows
**Compare by ear**:

- **Play the handoff** loops two bars either side of the handoff (inside the
  measured window). It stops the session transport first. Pressing the
  transport's Play stops the comparison, so the two never sound together.
- **A: as planned / B: with a drum crossfade (the one I wrote).** Both takes
  run all the time in sample lockstep, and A/B only moves their gains (a 12 ms
  glide). Switching changes the take, not the place in the bar, like an A/B
  switch on a mastering desk. Keys `1`/`2` (or `A`/`B`, `X`/`Y`) switch.
- **Blind** relabels the takes X and Y in random order and hides the
  measurements until you choose. The take you are hearing keeps sounding when
  you turn it on.
- **I prefer …** records the choice as listening
  (`session.lastListening`, `kind: 'listening'`), apart from
  `session.lastAudition`, which is unchanged. The reply says whether the ear
  agreed with the measurement. When it did, it says that agreeing does not make
  the measurement right. When it did not, it says *your ears outrank it*. It
  never changes the lanes.
- The reply to the take ends with a pointer to Compare by ear.

A take with one candidate (no repairable problem, or a chosen break) shows no
strip. A new take, Open or New retires the strip and stops it.

## Why this design

- **It plays what was measured.** The A and B buffers are the very mix
  excerpts First Hearing rendered and measured, kept instead of being dropped.
  The Chromium journey proves B matches the committed lanes rendered by the
  export path to within 1.2×10⁻⁶, about −118 dBFS. That is the same float
  floor as the existing excerpt-to-export check. No new render, no wait.
- **No write path.** Choosing by ear does not write. Any new Producer write
  would need the request-authority guards that took four review rounds to get
  right. This feature adds no write, so it adds no new stale-write risk.
- **Measurement and listening stay apart.** They are in separate fields, with
  separate wording, and the measurement is hidden in blind mode.

## Files

| Piece | File |
| --- | --- |
| The strip: lockstep A/B, blind, verdict, span arithmetic (`compareSpan`, `blindOrder`) | `js/components/take-compare.js` (new) |
| Keep each candidate's mix PCM, offer the pair after the write landed for the current request, retire on new take / Open / New / transport Play | `js/components/arrangement-producer.js` |
| Styling | `styles/arrangement.css` |
| Fake AudioContext for Node tests | `tests/frontend/helpers/fake-audio.js` |

## Tests

| Run | Result |
| --- | --- |
| `node --test tests/frontend/take-compare.test.js` | 7/7 |
| `first-hearing-panel.test.js`: 3 new integration tests | pass; all 3 fail with the old `arrangement-producer.js` swapped in |
| `npm test` | 1,096 pass, 0 fail, 1 skipped |
| `node tests/browser/first_hearing_journey.js` | 28/28 (21 old + 7 by-ear checks) |
| `node tests/browser/chorus_fit_journey.js`, then `maestro_journey.js` | 31/31, 31/31 |

The Chromium checks, on two synthetic 100 BPM songs:

- the strip appears and names both takes;
- A and B start on the same `AudioContext` time;
- the transport is stopped;
- B is the take on the lanes, within 1.2×10⁻⁶;
- A differs from B, by up to 0.47;
- a preference writes nothing (the edit revision is unchanged) and leaves the
  measurement report alone.

The fresh worktree needed the git-ignored synthetic fixture WAVs
(`tests/fixtures/*.wav`) copied in from the First Hearing worktree. Without
them, four `bounce-artifact` tests fail with ENOENT.

## Still needs the PM's ears

- Whether two bars either side is the right listening length. It is a constant
  in `compareSpan`.
- Whether the 12 ms switch is inaudible on real material.
- Real songs. Only synthetic tones and clicks were played.
- **Product decision:** should a preference by ear be able to *apply* the other
  take? Today it only records it. Applying it is a new Producer write and should
  go through one request-authority object, not another guard.
- Playback is not loudness-matched. The takes differ by about 0.2 dB at the
  handoff here, and the measured levels are shown. A louder take tends to win
  by ear, so that is worth knowing on real songs.
