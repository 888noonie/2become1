---
name: phrase-to-floor
description: Arrange expressive vocals over a steady dance groove in 2become1. Use for a new dance take, pickups, vocal drift, off-beat returns, weather imagery or short narrative openings.
---

# From a vocal phrase to the dance floor

Start with the musical moment the listener wants to keep. Check the exact
recording and stem identity using [Spotlight](../spotlight-on-the-stem/SKILL.md).
Preserve existing takes. The Studio bridge only sees saved work.

## Build the pulse

- Compare the detected tempo with half and double time. Test a few bars
  against vocal accents and accompaniment changes in several sections.
  A confident global estimate can miss how a live singer stretches a line.
- Map the harmony underneath the voice. Check bass notes against the chord
  at each return. For a single awkward note, try changing only its pitch
  while preserving rhythm, envelope and the neighbouring notes.
- Establish a quiet subdivision before the low end enters. Try a short
  percussion thread across a breakdown. Leave a clear space for the
  exposed line. Bring the kick back on a predictable beat.
- Mark a strong syllable or note inside each phrase. Move that anchor to
  its intended beat, keeping the pickup. Cut in low activity and check
  consonants and tails. If an ending drifts, check the backing and next
  downbeat before stretching a voice. For long or loud changes of delivery,
  use separate lanes with independent levels.

One accepted example used 120 BPM against a 60 BPM estimate, 18 vocal
phrases on two lanes and six new parts covering drums, bass, keys, pad,
a high answering figure and transitions. Treat these as options for a
particular performance. Let the next recording determine its own tempo.

## Make a private cue sheet

From the repository root, run the offline planner with Node.

```sh
node skills/phrase-to-floor/scripts/plan.mjs < cues.json > batches.json
```

Use this shape. Replace the empty asset with a real Studio audioFile
record before running. Copy a saved project's asset without its id,
including name, durationSec, bufferReference and source. Check the
duration against decoded audio. Full stems need source.section set to
"full". A section's source times start at zero inside the decoded cut.

```json
{"bpm":120,"lanes":[{"asset":{},"db":-3,"cues":[[32,22.32,21.8,29.3,0.055,0.12]]}]}
```

Each cue gives the **zero-based target beat**, source anchor, source in,
source out, fade-in length and fade-out length. All except target beat
are seconds. The example lands the accent at 16 seconds and starts playback
at 15.48 seconds. Order cues by timeline within each lane. For a continuous
backing use target, anchor and in-point of zero. This planner assumes
natural speed, one asset per lane and no same-lane overlaps.

The planner validates a blank take in a scratch EditEngine. It does not
fetch media or save. With the [Studio bridge](../../tools/studio-mcp/README.md)
pass each output array in order as commands to try_take, starting blank
and passing the latest draft_id on subsequent calls in the same session.
A successful preview replaces the previous draft. Keep cue sheets private.

## Check the result

Check the full mix, drums alone and vocal against drums on both sides of
each join. Compare the same passage with one change at a time. Check
decoded sizes, peaks, dropouts and the 32-clip export limit. When asked
to save, use save_copy and verify the new ID, clip timings, sources and
reopen. Label separate preview renders accurately. Report measurements
separately from the musician's listening verdict. Keep recordings, words,
local paths and private project identifiers out of shared examples.

## Score the weather of a story

When a musician describes a feeling through weather, use that image to
decide **what moves, what stays steady and what disappears**. Use
[Lyric Lens](../2become1-lyric-lens/SKILL.md) for available phrase timing.
Mark where the narrator's emotional state changes. Write a short private
cue for each turn, then translate it into a move a listener can follow.
Treat these readings as interpretations. Keep words and audio local.

| Story beat | Weather | Musical move |
| --- | --- | --- |
| Something feels wrong | Pressure falling | Introduce a low sustained interval and a faint double pulse. Leave room above the voice. |
| Fear gathers momentum | Gusts and driven rain | Increase offbeat motion and stereo detail. Keep kick and sub centred. |
| The narrator asks for connection | Sudden stillness | Let the pulse stop with the thought. Check the exposed voice for separation bleed. |
| The question hangs | Storm receding | Try a low answer after the final consonant, or let the silence stand. |

For a **tearing bounce**, keep the fundamental on its own fader. On a
second bass lane try two slightly detuned oscillators an octave up,
sweep the modulation depth through each note, saturate, then roll off
the lows near 100 Hz. At 175 BPM try sixteenth steps 0, 7, 10 answered
by 2, 8, 11 in the next bar. Shorten the middle hit, leave a gap before
the rebound and thin the last bar before a return. Compare in mono
against the dry sub. If the words get buried, reduce the upper layer.
Remove a competing soft hook when the new rhythm takes its place.
Keep weather effects separate so the arrangement can work without them.

## Open with a glimpse of the ending

An accepted edit used a later vulnerable line as the opening. Its return
in context gave the same words a different weight. Preserve the parent
and try this on a fresh take. Use the musician's times as listening cues.
Find the actual breath, ending and next pickup in the source.

In the worked example the parent and source clocks coincided in the
chosen spans. For slipped or stretched clips map each boundary through
the clip's timeline position, source offset and rate first. The planner
above accepts natural speed only.

- Use source 109.54–119.31 seconds for a 9.77-second opening. Give the
  voice a 0.24 s entrance and 0.48 s release. Bring the rhythm in over
  1.6 s. Let the last syllable finish.
- Start the main passage at parent 43.00 s, now at 9.77 s. At 175 BPM
  the planner target is 28.495833 beats. Keep the fractional beat.
  Fade the voice in over 0.19 s and the backing over 0.43 s.
- Carry rain and distant thunder continuously from parent 33.23 s
  (43.00 minus 9.77), fading in over 3.7 s. This gives the ear one
  continuous space across the cut. Preserve the later exposed passages.
- Check for a missing pickup, a repeated syllable or a level jump at
  the join. Verify all backing lanes are quiet where silence was intended.
  Compare the ending from a point after all transition fades have finished.

For matching lossless PCM WAV renders made with the same renderer and
settings, run this from the repo root with NumPy and SciPy installed.

```sh
.venv/bin/python skills/phrase-to-floor/scripts/check_tail.py parent.wav edit.wav 44.23 11
```

The last two arguments are parent and edit seconds. This checks every
remaining sample, including the length. Lossy encoding, different dither,
effect tails or master processing can change samples. Report the scope
of the comparison. A matching ending says nothing about how the join feels.
