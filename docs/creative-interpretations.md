# Two entrances for the same chorus

The musician chooses the chorus by dragging on the Arrangement ruler. The Producer recognises “Give me a spacious version and a driving version of this chorus” locally. It uses the selected passage, without looking for a chorus elsewhere in the recording or asking a model to rank the music.

Spacious lets the vocal lead while the drums rise over one bar. Driving brings the drums up in a quarter of a beat so the rhythm arrives almost immediately. Both start on the same downbeat if the clip starts on a downbeat. The edit changes the clip's fade-in. The vocal, drum samples, fade-out, other lanes and tempo stay put. The limiter and the player's loudness matching can affect the whole output.

The [selection limits](eclipse-selection.md) apply. Choose **all lanes**. Start at the beginning of the drum clip. If several audible lanes have drums starting together, the Producer uses the lowest numbered lane and names it on reveal. Two simultaneous drum entrances on that one lane are ambiguous and refused. Muted or solo-excluded lanes cannot supply the required roles. A clip already using either target fade or too short to preserve its fade-out needs another passage. A fade belongs to that clip, so no split or new asset is needed.

## Listening

Download the HTML and open it offline. Switch between Ember and Tide while the opening plays. Restart to compare the attack. Pick a favourite and check the revealed explanation. The page contains both audio files and their labels. Blind playback hides the names in the interface until the vote. Anyone with the file can inspect its contents.

Studio receives no vote. Ask it to “Offer spacious” or “Offer driving” explicitly. Only **Hear it** writes the proposed fade. Use **Hear mine** to compare against the original, then **Keep it** while hearing the idea. **Undo** restores the previous fade. Ask for a fresh pair after a hand edit, a different selection, Take over, a new preview or a project change.

## Listening decision

Does the slow entrance leave useful space for the first vocal line? Does the quick entrance make the first beat land? Try both on a familiar recording. A measurable difference alone cannot answer either question.

## Verification · 12 December 2026

- `node tests/browser/first_hearing_journey.js --creative-pair` passed 19 checks using the generated eight-lane imported fixture in a muted browser. At 100.6 BPM the two-bar renders lasted 4.771 seconds. The largest absolute difference between the decoded stereo samples was 0.468 during the entrance and 0.0000011 after the first bar plus 100 ms. Both offers changed only lane 2's fade-in and Undo restored the project. The phone-sized offline player made no HTTP request and left local and session storage empty. No Producer model call ran.
- `node --test tests/frontend/interpretations.test.js tests/frontend/eclipse.test.js tests/frontend/first-hearing-panel.test.js` covers validation, identical audio, stale work, Take over and hand edits. The cancellation test against the pre-phase checkout failed at the initial request, which fell through to the unavailable model.
- The comparison uses the same scratch edit and offline render machinery as First Hearing. The measured handoff repair and the creative comparison remain separate. No new separation or listener acceptance is claimed.

Regression checks passed for desktop and mobile (39 each, including accessibility), First Hearing (31), selected-range Eclipse (9) and OfflineAudioContext (8). The frontend suite passed 1,509 tests and skipped one because the optional saved bounce WAV was absent.

## Static assets

115 files total 1,988,584 uncompressed bytes, up 11,167 from the selection baseline of 1,977,417. The increase covers scratch renders, comparison validation, chat and the offer lifecycle. Largest files in bytes are arrangement-producer.js (228,604), arrangement-panel.js (125,360), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (83,645) and realtime-engine.js (69,356).
