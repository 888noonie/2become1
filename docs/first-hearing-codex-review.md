# First Hearing concurrency review

The PM records scoped independent technical acceptance of
`dbc92e2b8219c693423e7d2dbfe42beb570687d6` on `claude/first-hearing`.
Acceptance covers the measured-take concurrency and evidence corrections at
that revision. Musician listening acceptance is outstanding. Merge, push and
release each require a separate decision.

For candidate construction, ranking and measurement, use the
[Producer skill](../skills/autonomous-producer/SKILL.md). The implementation
branch's `docs/first-hearing.md` holds the earlier reviews and the PM listening
procedure. Read it with `git show dbc92e2:docs/first-hearing.md`. Its repair
sections describe intermediate checkpoints. The cases below explain where
those repairs still failed.

## Reproductions that changed the design

| Hold and release through the normal path | What failed | What to assert on the correction |
| --- | --- | --- |
| Hold a Producer resume. Click Jam together. Optionally start musician toolbar Play. Release the old resume. | On `d6aaa98`, the old Play could start after retirement and its cleanup could stop the newer Play. | The retired request makes zero engine calls. The musician's Play stays active when exercised. |
| Complete Take the decks, Stop, request “Try the next best match instead”, hold resume, click Jam together, then release. | On `b9fad9b`, ranked follow-up bypassed the measured take's guard and started the engine again. | Ranked, measured and typed Play share the same authority check. Also test an old owner's cleanup against a newer Play still waiting for resume. |
| Start Export on project A and hold the Save response. Open B, then release A's response. Repeat with A reopened under a new generation. | On `ad65359`, A's late response could install A's identity in the active session. A saved identifier alone cannot distinguish a reopen. | B keeps its identity, source map, arrangement, undo history and next Save target. Obsolete Export fails clearly. The server may have persisted A successfully. |
| Hold Producer resume after A publishes pending audition measurements. Begin Open B, keep its fetch pending, then release A's resume before finishing Open. | On `b9fad9b`, A's playback was declined, yet the completion callback stamped A's report with B's generation. The validator accepted it for B. | Zero engine Play calls from A. The report retains A's generation, goes to cancelled and fails validation for B. Also exercise completed evidence collected after a same-ID reopen and a measured take whose Play fails. |

Assign authority to each Play capable of reaching the engine. Revalidate the
Play ticket and the caller's authority after waits and immediately before the
engine call. Cleanup needs matching transport ownership. A new Play revokes
that ownership while it is still pending. At the project boundary, capture the
edit engine and generation before the async operation, and advance the
generation when Open or New begins.

Measurements carry the initiating request and generation throughout. Publish
them as pending. Require successful playback, a still-pending report and
current authority before marking it completed. Turn and epoch floors alone
previously let a cancelled report through when it had never been collected.
During collection, check the
current request and generation, the turn and epoch, the fixture's candidate
counts, and positive finite render times. Report missing or rejected evidence
explicitly.

## Replay on the implementation branch

```sh
node --test tests/frontend/chorus-fit-panel.test.js tests/frontend/first-hearing-panel.test.js tests/frontend/arrangement/{full-house,audition-evidence}.test.js
node tests/browser/first_hearing_journey.js
node tests/browser/chorus_fit_journey.js
node tests/browser/maestro_journey.js
```

Use an isolated fixture and run the browser journeys sequentially. For RED,
run the same controls against the old implementation with the same fixture.
Wait until the intended boundary is held before issuing the next UI action.
Confirm the failure at the ownership or evidence assertion. A fixture setup
failure supplies no RED evidence.

At the technical checkpoint the frontend run had 1,086 passes and one skip
for the absent saved-bounce WAV. First Hearing passed 21/21, Chorus Fit 31/31
and Maestro 31/31. Chorus Fit collected five positive render timings in a
2/2/1 pattern across three completed requests. The First Hearing run compared
the rendered excerpt with the corresponding export span. These were synthetic
checks. The measured gaps and levels describe the signal, and the musician
decides whether the transition works musically.

## Future work

Rendering only the handoff window is proposed. Preserve absolute timeline
time, source offsets, automation and the required warm-up and limiter state.
Require an aligned comparison of both channels with the full export over the
same measured span before trusting a windowed renderer. Collect repeatable
timings on comparable runs before claiming a latency improvement.
