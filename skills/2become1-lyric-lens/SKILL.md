---
name: 2become1-lyric-lens
description: Work on 2Become1 timed vocal transcripts, three-bar hover previews, quoted lyric search, Lead & backing or Duet proposals. Use when diagnosing differences between the Lens and Producer chat.
---

# Lyric Lens and vocal arranging

Start at the 2become1 repository root. Read AGENTS.md and docs/lyric-lens.md. For changes to playback, use the project's audio validation skill too.

## Trace the right transcript

- Identify the clip's asset and exact vocals stem set. In stem_lyrics.py, GET /api/stem-sets/{id}/lyrics reads cached or owner words, POST transcribes locally and PUT replaces timed words for that stem across projects. Never use PUT to probe a live library. Changes here have no arrangement Undo.
- For quoted words in chat, follow producer_agent.py through _resolved_lyrics and listening.find_lyric. Check how recording analysis incorporates saved Lens words before the match. A successful Lens transcription or correction alone does not prove a chat search will find it. Verify with a distinctive synthetic phrase and two distinct sets on one recording. Inspect outgoing model requests for leaks without logging private words.
- For a missing model, check TWOBECOMEONE_WHISPER_MODEL in the server process and faster_whisper in its interpreter. On the original workstation the local launcher is ~/.local/share/2become1-web-venv/bin/studio-lyrics. Keep verification on a separate loopback port and temporary data directory. Avoid interrupting live work.

## Trace the timing and edit

- Under src/twobecomeone/studio_static/js, start with components/lyric-source.js, arrangement/vocal-map.js and components/lyric-lens.js. Source seconds include section origin and slip. Project beats use the clip's current rate. Test a section starting at 30 seconds with 10 seconds of slip. A word at 40 seconds should land at clip start.
- Test hover, held drag, release, touch grip and Alt+L. Check state and transport stay unchanged. Verify mutes and global solo before diagnosing missing vocals.
- Trace vocalPlan through controlIdeaFields and offer in components/arrangement-producer.js. Check distinct sources, protected clips, shared lanes, prior automation and the 48-point bound. Exercise Hear it and Hear mine, then hand edits, Keep and Undo. Compare restored project state exactly.
- Run tests/test_stem_lyrics.py and tests/frontend/{lyric-lens,vocal-map}.test.js with the project runners. Use tests/browser/lyric_lens.js with a disposable Full House fixture. The browser fixture supplies synthetic words. Verify transcription separately and reserve musical acceptance for the musician.


## Check the first chat turn after Open

Delay the local GET for one vocal set and send Inspect or Develop immediately
with the Lens closed. `lyricControls.readyForScore` joins existing reads.
A stopped turn releases its wait while the shared read can finish. An edit
or Open during the wait invalidates the proposal. No POST should start.

Verify the mapped count for the marked clip rather than the whole source.
For a solo response, check that a nearby gap moves the split away from the
middle of a word. Without timings, the midpoint can cut a syllable.
Inspect the first ordinary chat request with timing-only privacy. A phrase
span can be present while its text stays local. Develop sends numeric
choices plus user direction. Test with synthetic words in
`tests/frontend/{lyric-source,develop}.test.js`.
