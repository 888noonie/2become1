"""The Producer's own reading of the Living Score (ticket 2E-1).

The Arrangement builds a compact, time-indexed estimate of every lane in the
browser (``toProducerScore`` in ``js/arrangement/score-matrix.js``; payload
version ``sm1``) and may send it with a Producer request as the optional
``score`` field. This module is the server's ONLY reader of that payload:

* :func:`enforce_size` refuses a score over :data:`MAX_BYTES` of compact JSON
  (HTTP 413, ``SCORE_TOO_LARGE``) before any model is chosen or called.
* :func:`sanitize` rebuilds a NEW dict from an allow-list. The input is never
  passed through, every string is validated, and anything essential that is
  malformed returns ``None`` so the turn goes ahead without a score. Phrase
  text is kept only when the caller's own lyrics decision
  (``producer_privacy.words_allowed``) allows it.
* :func:`render` is the compact SESSION block, :func:`window` is the per-bar
  answer ``read_score`` gives, and :func:`used` is the short ``scoreUsed``
  summary both Producer responses carry.

Nothing here computes timing, levels or activity, reads audio, or stores the
score. The digits are the browser's estimate from peaks and project state and
every line the model reads says so. Bars are 0-based in the payload and 1-based
for people: that conversion lives here and nowhere else.
"""

from __future__ import annotations

import json
import re
from typing import Any

from .common import UserError

# 8 KiB of compact JSON is the request budget for one score. The browser's own
# payload is reduced until it fits 4 KiB; this is the outer limit, not a target.
MAX_BYTES = 8192
# A score names bars, not seconds, and never more bars than this.
MAX_BARS = 2000
# One cell string: one character per bar (or per 2/4 bars after reduction).
MAX_CELLS = 1024
MAX_ROLE = 20
MAX_WORDS = 200
# read_score answers a window, never the whole song.
MAX_WINDOW_BARS = 32
MAX_PHRASES = 512
MAX_GAPS = 512
MAX_NOTES = 64
MAX_REDUCED = 8
# The SESSION block is a summary for a small model, not the score itself.
RENDER_LIMIT = 1500
_PHRASE_LINES = 16
_GAP_LINES = 8
_NOTE_LINES = 8


class ScoreTooLarge(UserError):
    """A score over the payload budget; refused before any model call (HTTP 413)."""

    status = 413
    code = "SCORE_TOO_LARGE"


# Only these shapes may reach a model. Everything else is dropped, and a lane
# that does not have both digit strings is not a lane at all.
# Closed sets, not patterns: a free-text field is a channel words could ride in.
_MODES = frozenset({"arrangement", "source"})
_RESOLUTIONS = frozenset({"bar"})
_BASES = frozenset({"peaks+state"})
_ROLE = re.compile(rf"^[a-z]{{1,{MAX_ROLE}}}$")
_CELLS = re.compile(rf"^[0-9.]{{0,{MAX_CELLS}}}$")
_NOTE = re.compile(r"^[A-Z_]+(@lane[0-7])?$")
_STEPS = frozenset({"phrase-text", "phrases-per-bar", "cells-2-bar", "cells-4-bar"})
# A string carrying a URL or a filesystem path is never sent to a model. The
# patterns above already refuse those characters; this also guards free text.
_UNSAFE = re.compile(r"(://|www\.|[/\\])", re.IGNORECASE)
_CTRL = re.compile(r"[\x00-\x1f\x7f]")
_FENCE = re.compile(r"[«»`<>{}\[\]]")


# ------------------------------------------------------------------ size


def compact_bytes(value: Any) -> int:
    """A payload's size as compact UTF-8 JSON (bytes, not characters).

    JSON may carry a lone surrogate, which UTF-8 itself cannot encode; the
    escaped form is then what the browser's own encoder would have produced.
    """
    text = json.dumps(value, separators=(",", ":"), ensure_ascii=False)
    try:
        return len(text.encode("utf-8"))
    except UnicodeEncodeError:
        return len(json.dumps(value, separators=(",", ":"),
                              ensure_ascii=True).encode("utf-8"))


def enforce_size(score: Any) -> None:
    """Refuse an oversized score before a model is chosen or called (HTTP 413).

    Only size is refused here. A payload that cannot be measured is left to
    :func:`sanitize`, which drops it: a bad score never fails the turn.
    """
    if score is None:
        return
    try:
        size = compact_bytes(score)
    except (TypeError, ValueError):
        return
    if size > MAX_BYTES:
        raise ScoreTooLarge(
            f"the score is {size} bytes; send at most {MAX_BYTES} bytes of compact JSON"
        )


# ------------------------------------------------------------------ helpers


def lane_id(index: Any) -> str:
    """The control name of a lane position: 0-3 are A1-A4, 4-7 are B1-B4.

    ``producer_agent._lane_id`` is this function, so the score names lanes
    exactly as the Producer's tools do.
    """
    if isinstance(index, bool) or not isinstance(index, int):
        return "L?"
    if 0 <= index < 8:
        return f"{'A' if index < 4 else 'B'}{index % 4 + 1}"
    return f"L{index + 1}"


def _member(value: Any, allowed: frozenset[str]) -> str | None:
    return value if isinstance(value, str) and value in allowed else None


def _pattern(value: Any, pattern: re.Pattern[str]) -> str | None:
    return value if isinstance(value, str) and pattern.match(value) else None


def _whole(value: Any, low: int, high: int) -> int | None:
    """A whole number inside a range; an integral JSON float counts."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not number.is_integer() or not low <= number <= high:
        return None
    return int(number)


def _number(value: Any, low: float, high: float) -> int | float | None:
    """A finite number inside a range, kept integral when it is integral."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not (number == number and number not in (float("inf"), float("-inf"))):
        return None
    if not low <= number <= high:
        return None
    return int(number) if number.is_integer() else number


def _words(value: Any) -> str:
    """Phrase text a LOCAL opted-in model may read: fenced, single-line, no URL."""
    if not isinstance(value, str):
        return ""
    text = _CTRL.sub(" ", value)
    text = _FENCE.sub("", text)
    text = re.sub(r"\s+", " ", text).strip()
    if not text or _UNSAFE.search(text):
        return ""
    return text[:MAX_WORDS]


def _short(value: Any) -> str:
    return f"{value:g}" if isinstance(value, (int, float)) else str(value)


def _bars(start: int, end: int) -> str:
    """A 0-based half-open span as the 1-based bars a person counts."""
    first = start + 1
    last = max(first, end)
    return f"bar {first}" if last == first else f"bars {first}-{last}"


# ------------------------------------------------------------------ sanitize


def _lane(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    index = _whole(raw.get("i"), 0, 7)
    # A clip with no stem role (r: null) is still a lane; only a bad value is refused.
    role = None if raw.get("r") is None else _pattern(raw.get("r"), _ROLE)
    level = _pattern(raw.get("c"), _CELLS)
    density = _pattern(raw.get("density"), _CELLS)
    if index is None or (role is None and raw.get("r") is not None) or level is None or density is None:
        return None
    src = raw.get("src")
    if src is not None and src not in ("A", "B"):
        return None
    out: dict[str, Any] = {"i": index, "r": role, "src": src, "c": level,
                           "density": density}
    if "m" in raw:
        # "m is 1 or absent": True == 1 in Python, so the type is checked too.
        if type(raw.get("m")) is not int or raw["m"] != 1:
            return None
        out["m"] = 1
    return out


def _phrase(raw: Any, allow_words: bool) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    lane = _whole(raw.get("l"), 0, 7)
    start = _whole(raw.get("from"), 0, MAX_BARS)
    end = _whole(raw.get("to"), 0, MAX_BARS)
    if lane is None or start is None or end is None or end < start:
        return None
    out: dict[str, Any] = {"l": lane, "from": start, "to": end}
    if allow_words:
        text = _words(raw.get("t"))
        if text:
            out["t"] = text
    return out


def _gap(raw: Any) -> list[int] | None:
    if not isinstance(raw, (list, tuple)) or len(raw) != 3:
        return None
    lane = _whole(raw[0], 0, 7)
    start = _whole(raw[1], 0, MAX_BARS)
    end = _whole(raw[2], 0, MAX_BARS)
    if lane is None or start is None or end is None or end < start:
        return None
    return [lane, start, end]


def _note(raw: Any) -> str | None:
    return raw if isinstance(raw, str) and len(raw) <= 40 and _NOTE.match(raw) else None


def _step(raw: Any) -> str | None:
    return raw if isinstance(raw, str) and raw in _STEPS else None


def _collected(raw: Any, keep: Any, limit: int) -> list[Any] | None:
    """A list whose well-formed entries are kept; a non-list is malformed."""
    if not isinstance(raw, list):
        return None
    out: list[Any] = []
    for item in raw:
        entry = keep(item)
        if entry is not None:
            out.append(entry)
        if len(out) >= limit:
            break
    return out


def sanitize(score: Any, *, allow_words: bool) -> dict[str, Any] | None:
    """Rebuild the score from an allow-list, or ``None`` when it is not usable.

    The result is a new dict with new lists and new lane dicts; the input is
    never passed through. A malformed envelope or lane returns ``None`` (the
    turn goes ahead without a score); a malformed phrase, gap, note or step is
    dropped on its own. ``allow_words`` is the caller's own heard-words rule
    and nothing else: when it is false, no phrase text survives at all.
    """
    if not isinstance(score, dict) or score.get("v") != "sm1":
        return None
    mode = _member(score.get("mode"), _MODES)
    res = _member(score.get("res"), _RESOLUTIONS)
    basis = _member(score.get("basis"), _BASES)
    bars = _number(score.get("bars"), 1, MAX_BARS)
    bpb = _whole(score.get("bpb"), 1, 32)
    cell_bars = _whole(score.get("cellBars"), 1, 8)
    if mode is None or res is None or basis is None:
        return None
    if bars is None or bpb is None or cell_bars is None:
        return None
    bpm = score.get("bpm")
    if bpm is not None:
        bpm = _number(bpm, 1, 1000)
        if bpm is None:
            return None
    raw_lanes = score.get("lanes")
    if not isinstance(raw_lanes, list) or not 1 <= len(raw_lanes) <= 8:
        return None
    lanes = []
    for raw in raw_lanes:
        lane = _lane(raw)
        if lane is None:
            return None
        lanes.append(lane)
    phrases = _collected(score.get("phrases", []),
                         lambda item: _phrase(item, allow_words), MAX_PHRASES)
    gaps = _collected(score.get("gaps", []), _gap, MAX_GAPS)
    notes = _collected(score.get("notes", []), _note, MAX_NOTES)
    reduced = _collected(score.get("reduced", []), _step, MAX_REDUCED)
    if phrases is None or gaps is None or notes is None or reduced is None:
        return None
    return {
        "v": "sm1",
        "mode": mode,
        "bpm": bpm,
        "bpb": bpb,
        "bars": bars,
        "res": res,
        "cellBars": cell_bars,
        "basis": basis,
        "lanes": lanes,
        "phrases": phrases,
        "gaps": gaps,
        "notes": notes,
        "reduced": reduced,
    }


def used(score: dict[str, Any] | None, *, words_reason: str | None = None) -> dict[str, Any] | None:
    """The short ``scoreUsed`` summary the converse and agent responses carry.

    ``words_reason`` is the caller's own lyrics decision (ticket 2E-2). When it
    is given, ``wordsReason`` says, truthfully, why phrase text was or was not
    in the score: ``allowed`` only when text really survived, ``no-words`` when
    the setting allowed words but the score carried none, and the refusal's own
    reason (``setting-off``, ``cloud-not-allowed``, ``tool-route``) otherwise.
    """
    if not score:
        return None
    out = {
        "bars": score["bars"],
        "cellBars": score["cellBars"],
        "reduced": list(score["reduced"]),
        "words": any(isinstance(item.get("t"), str) and item["t"]
                     for item in score["phrases"]),
    }
    if words_reason is not None:
        out["wordsReason"] = words_reason
    return out


# ------------------------------------------------------------------ render


def _lane_line(lane: dict[str, Any], digits: int) -> str:
    name = lane_id(lane["i"])
    if digits <= 0:
        return f"lane {name} {lane['r'] or 'unknown'}: no cells shown"
    line = (f"lane {name} {lane['r'] or 'unknown'}: level {lane['c'][:digits]}"
            f" | busy {lane['density'][:digits]}")
    if lane.get("m"):
        line += " [muted]"
    src = lane.get("src")
    if src in ("A", "B") and src != name[:1]:
        line += f" [song {src}]"
    return line


def _phrase_lines(score: dict[str, Any]) -> list[str]:
    lines = []
    for phrase in score["phrases"][:_PHRASE_LINES]:
        where = f"{lane_id(phrase['l'])} {_bars(phrase['from'], phrase['to'])}"
        text = phrase.get("t")
        lines.append(f'{where} "{text}"' if text else where)
    extra = len(score["phrases"]) - _PHRASE_LINES
    if extra > 0:
        lines.append(f"({extra} more phrases are not listed)")
    return lines


def _gap_line(score: dict[str, Any]) -> str:
    gaps = score["gaps"]
    if not gaps:
        return ""
    parts = [f"{lane_id(gap[0])} {_bars(gap[1], gap[2])}" for gap in gaps[:_GAP_LINES]]
    extra = len(gaps) - _GAP_LINES
    if extra > 0:
        parts.append(f"and {extra} more")
    return "free space (vocal lanes): " + "; ".join(parts)


def _note_line(score: dict[str, Any]) -> str:
    notes = score["notes"]
    if not notes:
        return ""
    parts = list(notes[:_NOTE_LINES])
    if len(notes) > _NOTE_LINES:
        parts.append("…")
    return "notes: " + ", ".join(parts)


def _reduced_line(score: dict[str, Any]) -> str:
    return ("reduced for length: " + ", ".join(score["reduced"])
            if score["reduced"] else "")


def render(score: dict[str, Any], *, limit: int = RENDER_LIMIT) -> str:
    """The compact SCORE block for the SESSION description (≈1500 characters).

    Input is a sanitized score only. Bars are named 1-based, which is the one
    place this module converts the payload's 0-based spans. When the song has
    more cells than the block can carry, every lane shows the same leading
    cells and a line says how far they reach: never a silent truncation.
    """
    bars = score["bars"]
    cell = score["cellBars"]
    lanes = score["lanes"]
    cells = max((len(lane["c"]) for lane in lanes), default=0)
    scope = "" if score["mode"] == "arrangement" else f"mode {score['mode']}; "
    head = (f"SCORE (estimated from peaks; {scope}bars 1..{_short(bars)}; "
            f"cell = {cell} bar(s); digits 0-9 level / density, . = no clip):")
    phrase_lines = _phrase_lines(score)
    gap_line = _gap_line(score)
    note_line = _note_line(score)
    reduced_line = _reduced_line(score)

    def assemble(digits: int) -> str:
        lines = [head]
        lines.extend(_lane_line(lane, digits) for lane in lanes)
        if 0 < digits < cells:
            lines.append(
                f"(level and busy are cut at bar {_short(digits * cell)}; "
                "read_score gives a range)"
            )
        if phrase_lines:
            lines.append("phrases:")
            lines.extend(phrase_lines)
        for line in (gap_line, note_line, reduced_line):
            if line:
                lines.append(line)
        return "\n".join(lines)

    digits = min(cells, MAX_CELLS)
    text = assemble(digits)
    while len(text) > limit and digits > 4:
        digits = max(4, digits - 4)
        text = assemble(digits)
    if len(text) > limit:  # pathological: the block is a summary, so cut it
        text = text[:limit]
    return text


# ------------------------------------------------------------------ window


def window(score: dict[str, Any], from_bar: Any = None, to_bar: Any = None) -> dict[str, Any]:
    """The per-bar reading ``read_score`` answers, for 1-based bar numbers.

    The window is at most :data:`MAX_WINDOW_BARS` bars and never leaves the
    song. Digits are cells, so with 2- or 4-bar cells the covered bars are
    named beside the requested ones rather than pretended to be per-bar. The
    phrases and gaps returned are the ones that touch the window.
    """
    bars = score["bars"]
    cell = score["cellBars"]
    last_bar = max(1, int(bars))
    first = _whole(from_bar, 1, last_bar) or 1
    last = _whole(to_bar, 1, last_bar) or last_bar
    last = min(max(first, last), first + MAX_WINDOW_BARS - 1)
    first_cell = (first - 1) // cell
    last_cell = (last - 1) // cell
    digit_from = first_cell * cell + 1
    digit_to = min(last_bar, (last_cell + 1) * cell)
    lanes = []
    for lane in score["lanes"]:
        entry: dict[str, Any] = {
            "lane": lane_id(lane["i"]),
            "role": lane["r"],
            "level": lane["c"][first_cell:last_cell + 1],
            "density": lane["density"][first_cell:last_cell + 1],
        }
        if lane.get("m"):
            entry["muted"] = True
        lanes.append(entry)
    phrases = []
    for phrase in score["phrases"]:
        if phrase["from"] < last and phrase["to"] > first - 1:
            entry = {"lane": lane_id(phrase["l"]),
                     "fromBar": phrase["from"] + 1,
                     "toBar": max(phrase["from"] + 1, phrase["to"])}
            if phrase.get("t"):
                entry["text"] = phrase["t"]
            phrases.append(entry)
    gaps = [{"lane": lane_id(gap[0]), "fromBar": gap[1] + 1,
             "toBar": max(gap[1] + 1, gap[2])}
            for gap in score["gaps"] if gap[1] < last and gap[2] > first - 1]
    return {
        "fromBar": first,
        "toBar": last,
        "digitFromBar": digit_from,
        "digitToBar": digit_to,
        "cellBars": cell,
        "bars": bars,
        "lanes": lanes,
        "phrases": phrases,
        "gaps": gaps,
        "notes": list(score["notes"]),
    }
