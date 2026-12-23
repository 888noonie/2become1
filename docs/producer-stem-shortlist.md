# Presenting stem candidates to the Producer

Research note, 21 December 2026. No new service or model is required for a first trial.

## Start with the missing part

Ask for a timeline span, a musical job and anything that must stay untouched.
For example, add movement for four bars from 97 seconds at 70.1 BPM without
doubling the existing kick. Offer the current mix alongside three distinct
possibilities. Audition the same span with matched playback levels, then solo
the source if requested. Make no edit on selection. A chosen placement still
needs the usual validated proposal and an available lane.

## One local search for Studio and MCP

- Enumerate every page of validated Library role matches, including individual
  imports. Filter exact role, availability and method. Deduplicate by set ID
  and role, never title. Resolve labels live. The preferred variants alone
  missed both imported drum parts in the trial. Keep channel splits separate.
- Index source passages by set, role, source frame, frame count and rate.
  Cache derived numbers by media revision and algorithm version. Invalidate
  changed media, skip missing sources and never treat unknown activity as zero.
  Use beat windows when supported and short onset windows for isolated hits.
- Compare against the Living Score of the actual target. Remove the part being
  replaced from the comparison. A saved project and an unsaved session are
  different targets. Recheck the target and source before proposing an edit.
- Shortlist with cached activity and tempo, then check actual local PCM for
  attack timing, low-frequency competition, bleed and usable cut boundaries.
  For pitched parts compare beatwise chroma over time. Chorus Fit provides
  section hints, not stem-specific harmony. Report uncertainty, required
  transforms and half-time hypotheses separately. Never apply them implicitly.
- Present source, role, in/out, proposed position, reason, concern and a local
  audition handle. Keep alternatives diverse. Ask whether to keep, pass or
  leave the space empty. Record a preference only by opt-in and for this job.

## Exploratory measurement

Library role search returned 13 drum identities against 11 preferred Demucs
drum variants. For a cheap initial comparison, count waveform bins reaching
20% of that stem's maximum absolute peak over 16 beats. Start source windows
on the suggested downbeat and advance one window at a time. For 137.6 BPM
use 32 beats under a half-time hypothesis. The reference starts at 97 s.

| Passage | Time | Active bins |
| --- | --- | --- |
| Silver Thread reference | 1:37.00 | 39% |
| Rocket Man drums | 3:44.71 | 37% |
| Rocket Man drums | 0:57.27 | 27% |

These are screening examples. Bin widths differ by file and the reference
includes a fade in the arrangement that raw peaks omit. Equal occupancy
cannot establish groove, timbre or compatibility. Recompute on a common
time grid and check in context before recommending a placement.

## Optional Clef 2 trial

Use a separate decision adapter for /v1/systemone. Provide anonymous options
and numeric evidence, including missing values, with an explicit abstain
choice. Keep audio, lyrics, free text, titles, paths and IDs local. Do not
send anything to a hosted service without opt-in. Validate returned choices
locally. Compare rules alone against rules plus reranking on the same blind
auditions. Track whether any of three was kept, time to choose, abstentions,
latency and cost. A model probability is not a listener preference.

[Ollama Clef 2](https://ollama.com/library/clef-2) documents inputs and
runtime constraints. [AutoMashUpper](https://staff.aist.go.jp/m.goto/PAPER/ISMIR2013davies.pdf)
motivates phrase comparison. [AutoMashup](https://arxiv.org/abs/2508.06516)
investigates stem compatibility and limits of general-purpose representations.
