---
name: spotlight-on-the-stem
description: Explore a 2 Become 1 recording with a musician using the local Studio MCP. Find possible handovers between stems, relate them to phrasing and try reversible arrangement ideas.
---

# Spotlight on the Stem

“We learn, we play, we discover, we may share and teach.”

Start with the musician's curiosity. Which word got lost when the beat dropped?
Which part might finish the thought after the singer pauses?

1. Check http://127.0.0.1:8765/ before launching Studio. Keep an existing
   instance running. For MCP setup see [the bridge guide](../../tools/studio-mcp/README.md).
2. Find the recording with `library`. For “latest”, compare `created_at`
   across all pages of GET /api/tracks. Use `stems` to pick two distinct
   roles from one set. Keep method and source identity with the finding.
3. Call `spotlight` with stem_set_id, focus (rising) and receding (falling).
   Give a timestamp and a musical question. Median peaks suggest a change,
   not an emotion or a player's identity. No hits means the threshold
   wasn't met. For lyrics, follow the Lyric Lens skill and saved privacy
   setting. Never infer words from peaks.
4. Invite comparison of the original, each part alone and the original again.
   Keep the musician's listening notes separate from measurements. For a
   creative edit, use `try_take` on saved work and `save_copy` when requested.
   Unsaved browser changes are invisible to this bridge.
5. Preserve reusable methods and limitations here as they evolve. Keep
   private session details, lyrics and media out of shared notes.

For “remember that little percussionist”, call `find_passages` with
role drums, keywords and optional target BPM. Try a second search with
the returned passage_id as reference and omit keywords to explore other
recordings. Distinguish text matches from stored notes and activity
similarity from musical fit. Only save a cue via `remember_passage` on
request. See the bridge guide for local retention and limitations.

## When a drop should “temper rather than alert”

Try carrying the established pulse across the exposed line with a few
quiet, short hits. Let their level recede as the next part returns.
Compare the same passage in context with the pulse muted and present.
Ask which element held attention and whether the return felt inevitable.
Keep the exposed version available. A musician's preference for this
moment is listening evidence for that arrangement, never a universal
level target or a claim about how the brain responds.
