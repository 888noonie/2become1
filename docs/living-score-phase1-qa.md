# QA1 — adversarial review, Phase 1 lyrics lock

Scope: uncommitted diff in /home/richardn/2b1-lyrics-lock (branch claude/lyrics-lock).
Read-only for src/ and tests/; all experiments ran on a copy under
`/tmp/claude-1000/s/653797215754/scratchpad/qa1/repo`.
Gate runs (current worktree): `tests/test_stem_lyrics.py` 17 passed;
`node --test lyric-source.test.js lyric-lens.test.js` 17 passed.

---

## TEST GAP 1 — the "owner words win the POST response" claim is asserted with identical data (severity: high)

`tests/test_stem_lyrics.py:123-172` (stub returns `WORDS`, Save sends `WORDS`) and
`:175-227`. Because the model's words and the owner's words are the same constant,
the POST response cannot distinguish them.

* Mutation S1 — delete the post-transcription re-check, `src/twobecomeone/stem_lyrics.py:251-255`
  (`mine = _override(...)` / `return mine`): **17 passed, 17 node passed.** `:172`
  still compares `WORDS == WORDS`.
* Mutation S2 — delete the re-check inside `_TRANSCRIBE`, `stem_lyrics.py:224-226`: **17 passed.**

Reproduction of what S1 leaves broken (proved in `adv-server.py::test_P1`):
POST while a Save is in flight, then the POST response returns
`{'w': 'machine'}` while `GET` returns `{'w': 'owner'}`.

The real protection today is therefore only the client-side generation guard, which the
browser test does cover with distinct words (`tests/browser/lyric_lens.js`, `Computed` vs
`Saved`). The server contract "owner words always win" is unproven for POST.

Fix: give the stub model words different from the Save payload in both tests.

## TEST GAP 2 — "transcribed once" is proved by the Save, not by the cache (severity: medium)

`:225` `len(calls) == 1` in `test_two_concurrent_computes_transcribe_once_while_a_save_lands`
passes for the wrong reason: the second POST returns at `stem_lyrics.py:224-226` because the
Save already landed. Mutation S6 — delete the inner cache re-check `stem_lyrics.py:227-229`:
**17 passed.** No test issues two concurrent POSTs *without* a Save, so the dedupe at
`:227-229` (the only thing that keeps two tabs from transcribing twice) is unpinned.

## TEST GAP 3 — the `savesApplied` ordering guard is entirely untested (severity: medium)

Mutation C1 — remove the gate at `js/components/lyric-source.js:73-76` (`if (myGen > savesApplied…)`
→ apply unconditionally): **17 node passed.**

Reachable in normal use now that Save is never disabled: type `1 2 First` → Save → type
`3 4 Second` → Save → the first response lands last → without the gate `records` shows
`First` while the server holds `Second`. I pinned the intended behaviour in
`adv-client.test.js::Q1` (passes on the current code, fails under C1).

## TEST GAP 4 — the in-code duplicate-POST guard is not what the test exercises (severity: low)

`tests/frontend/lyric-source.test.js:65-66` claims "a disabled button still must not send a
duplicate", but jsdom drops the click on `disabled`. Mutation C7 — delete
`lyric-source.js:57` (`if (!isSave && busy.has(id)) return;`): **17 passed.**

---

## NORMAL-USE DEFECT — a failed Save swallows the in-flight read and nothing re-reads it (severity: low)

`js/components/lyric-source.js:79` (the read is discarded once `saveGen` moved), `:84`
(the catch writes a record whose only field is `note`), `:139` (`sync()` only fetches when
`!records.has(id)`, which is now true).

Reproduction (pinned in `adv-client.test.js::Q2`, passes on current code):
1. A vocal is selected and its opening `GET` is still in flight (`records` has no entry).
2. The musician types words and presses Save *before* the read lands (now possible —
   Save is enabled during a read; before the diff `pending` disabled it).
3. The PUT is refused with 400 — normal use, because `timedWords()`
   (`lyric-source.js:22-28`) does not check time order or the stem duration, but
   `clean_words()` (`stem_lyrics.py:128-135`) does.
4. The read then lands and is dropped by the generation check; no retry is issued.

Result: the vocal shows no words and the stale save error, and pressing Transcribe is
refused by the leftover draft (`:93`). Recovery needs a successful Save or a reload.
Not a data-loss bug — the server is correct — but the words are invisible.

## CONTRIVED RACE — a Save that lands in the last microseconds still yields computed words (severity: low)

`stem_lyrics.py:253-256`: the re-check reads the override file, then returns the computed
words. A PUT that writes after that read is not seen.

Reproduced deterministically in `adv-server.py::test_P1` (the `_override` wrapper reads,
then lets a real `put_lyrics` finish, then returns `None`):
`POST` → `machine`, `GET` → `owner`.

Impact: none inside one page (the client generation guard discards the POST); visible to a
second tab or any other client, and the note reads "heard by local …". Worth one sentence
in `docs/lyric-lens.md` rather than a code change — no lock ordering can close it without
holding `_LOCK` across the return.

## CONTRIVED RACE — hash memo trusts size + mtime_ns only (severity: low)

`stem_lyrics.py:66-88`. `stem_waveform` in `src/twobecomeone/studio.py:3798` stamps its
cache with `dev, ino, size, mtime_ns, ctime_ns`; this memo uses three of the five.

`adv-server.py::test_P2`: rewrite the vocals WAV with a different byte at the same length
and restore `mtime_ns` → `_content_hash` returns the old digest (a stale transcript would be
served for the in-place-repaired stem). Requires a deliberate `utime`, or a filesystem with
coarse timestamps (exFAT/FAT, some network mounts) plus a same-size rewrite — the stem path
is `stems/<id>/<name>.wav`, so only an in-place repair can do it. Adding `st_ino`/`st_ctime_ns`
would make it match the existing waveform stamp at no cost.

Growth: `adv-server.py::test_P3` — one entry (~200 B) is retained per path ever hashed,
including deleted files; 50 deleted files leave 50 entries. Bounded by the number of vocals
hashed per process, so informational only. The prune (`:85-86`) is O(n) under `_HASH_LOCK` on
each miss; harmless at that size.

Thread safety of the memo itself is correct: read and write under `_HASH_LOCK`, dict
never mutated while iterated, a stale entry is only ever keyed by the exact
(path, size, mtime_ns) it describes.

## Deadlock: none found

Only one nesting order exists — `_TRANSCRIBE` → `_LOCK` (`stem_lyrics.py:223`/`:249`).
`put_lyrics` takes `_LOCK` alone (`:268`), `_HASH_LOCK` never nests, `_read` is lock-free and
safe because `_write` publishes with `os.replace`. No cycle.

## Other checks that came back clean

* Client: Transcribe is re-enabled on every exit path, including failure
  (`refreshControls` at `:52`, mutation C4 is caught by 8 tests); `savesInFlight` is
  incremented and decremented in the same function with no early return between
  them; a save error keeps the draft; listeners fire once per completed request
  (test 5).
* A non-save result can never overwrite words after a Save began (`:79`; mutations C2
  fail 3 tests). The two extra clauses in that condition are redundant with
  `saveGen === startGen` (mutation C3 passes) but harmless.
* Two Lens instances share `records`/`busy`/`saveGen` but keep separate `drafts`;
  a foreign response never writes another instance's editor, and a newer Save always
  wins over a late earlier response (Q1).

---

## Follow-ups (not defects)

1. `tests/test_stem_lyrics.py`: use distinct model words and owner words in both
   concurrency tests; add a two-POST no-Save test; add a two-Save ordering test on the client.
2. `docs/lyric-lens.md:21` still says the override "is never overwritten" without noting that
   a POST that races a Save can hand back computed words; add the one sentence.
3. Consider `st_ino`/`st_ctime_ns` in `_content_hash` to match `stem_waveform`.
4. Unverified in a browser (jsdom did not reproduce it): `update()` (`:43`) assigns
   `editor.value` on every response for the selected vocal, which in Chrome/Firefox moves the
   caret to the end of the text. Now that the editor stays editable during a transcription,
   a response landing mid-typing may move the cursor. Worth one manual check.

## Verdict

**ACCEPT WITH FOLLOW-UPS.**

The lock split is sound (a Save is measurably not delayed by a transcription; no deadlock;
the override file is never written by a compute). The client generation guard correctly keeps
saved words on screen against late POST/GET responses in a real browser. What holds this back
from a clean accept is that the two headline server claims — "owner words win a racing POST"
and "one transcription per set" — are asserted with data that cannot fail, so a mutation that
deletes either re-check ships green. Fix the fixtures and add the two missing orderings; no
production behaviour changes are required for acceptance, and the two real gaps found
(a failed Save swallowing the opening read; a stale hash on a same-size, same-mtime rewrite)
are low severity.
