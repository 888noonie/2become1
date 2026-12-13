# Phase 4 · Lyric Lens

Open Arrangement → Producer → Lyric Lens. Place a vocal clip from a separation or an owner-supplied vocal WAV. For each voice, select a clip and press **Transcribe locally**. The English model reads the original vocal file, including material outside the clip. Check the words by ear. Singing, effects and harmonies can confuse speech recognition.

Hover over the waveform. Hold the bubble and drag sideways to read three bars silently. Release to close. On a touchscreen use the grip. With a focused clip press Alt+L, use Left and Right or Home and End, then Escape. The open lens highlights a visible word when the playhead passes it. A question mark signals low confidence.

**Edit timed words** accepts one entry per line, for example `1.20 1.65 Hello`. Both numbers are seconds in the source file. Save replaces the transcript for that vocal across projects. Owner words take precedence over computed words. They can be edited again. There is no revert button or transcript undo history. Audio stays unchanged.

## Vocal ideas

Choose the lead clip and Jam together. Use **Lead & backing** or **Duet**, then **Hear it** and **Hear mine** or **Keep it**. These are local rules. The conversation model receives no Lens transcript. There is no online lookup. Vocal clips from the same stem set count as one source.

* Lead & backing lowers the other sources' clip gain to at most 4 dB below the lead clip gain, within clip limits, and softens the edges. Where only some backing phrases overlap, a 3 dB dip can bring the answers forward by comparison.
* Duet pairs the lead with the first other vocal source in timeline order, matches clip gain and suggests stereo positions on eligible lanes. Successive overlapping lead phrases can alternate 9 dB dips between singers. Shared lanes and existing automation limit these changes. The planner groups words across gaps shorter than one beat. Curves are limited to 48 points.
* Without words the first pass can still propose levels, fades and pan. Matching clip gain does not guarantee equal loudness. Check mutes, solos, timing and musical fit. The planner does not measure harmony, identify singers within a stem, generate voices or record a microphone.

## Engineering

Install optional `faster-whisper` in the web environment (tested with 1.2.1). Set `TWOBECOMEONE_WHISPER_MODEL` to a local CTranslate2 model folder containing model.bin and tokenizer.json before launching Studio. Tested with Systran faster-whisper-base.en on CPU. This also enables the existing Listening Room analysis. No runtime model download is needed.

GET, POST and PUT on `/api/stem-sets/{id}/lyrics` read, transcribe and override. Timed words live in the data directory under lyrics/stems. The browser maps section origin plus slip and playback rate onto project beats. No transcript enters ProjectState. The normal Producer idea path dry-runs the commands and handles comparison and undo. A transcription that finishes at the same moment as a Save may answer that one POST with its computed words; the saved words remain stored and win every later read.

Run `tests/test_stem_lyrics.py`, the frontend suite and `node tests/browser/lyric_lens.js <scratch-url> <output-dir>` against the disposable Full House fixture. Browser tests use synthetic words. An imported synthetic English speech WAV returned 18 timed words from the local model and the cached read matched. Song accuracy and musical acceptance still need a musician's review.

## Static assets

120 files total 2,048,778 uncompressed bytes, up 36,198 bytes and three modules from Phase 3. The growth covers transcript controls, lens interactions and styling, beat mapping and vocal plans. Largest files are arrangement-producer.js (229,980), arrangement-panel.js (131,818), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126) and realtime-engine.js (69,356).
