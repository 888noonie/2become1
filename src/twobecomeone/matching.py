"""Pure compatibility helpers for finding library material (no I/O).

This module answers the questions a DJ/Producer asks before trying two
recordings together:

* what key is this text, and where is it on the Camelot wheel?
* how much must one track be transposed to sit with the other?
* is the tempo the same, or a half/double-time version of it?
* how compatible are two tracks, and why?

Nothing here reads a file, a database or a model. The callers in
``studio.py`` build small dictionaries from stored analysis facts and ask for
a deterministic answer.

Compatibility weights (documented once, here)
---------------------------------------------
The score is the weighted mean of a tempo component and a key component.

* Base weights are **0.5 tempo / 0.5 key**.
* When the lower of the two key confidences is below ``0.5``, the key weight
  shrinks linearly: ``key_weight = 0.5 * (confidence / 0.5) = confidence`` and
  the tempo weight becomes ``1 - key_weight``. At confidence 0.3 that is
  0.7 tempo / 0.3 key, and the reason list says so. A missing key, or a key
  that cannot be parsed, drops the key component entirely (tempo weight 1).
* Tempo score is ``max(0, 1 - abs(stretch_pct) / 20)``: full credit within
  one percent, zero at twenty percent. A half-time or double-time family is
  a real edit rather than a small speed change, so its component is
  multiplied by 0.9. Each reason names both measured BPMs and the family
  (``half-time: 64.0 BPM against 128.0 BPM, no tempo stretch needed``); a 1x
  pair whose BPMs differ as displayed (one decimal) is ``same tempo family``,
  and only an equal displayed pair is ``same tempo``. A same-family stretch
  below 0.05 % is ``less than 0.1% tempo stretch needed``. This module never
  claims a beat match.
* Key score by relation: same 1.0, relative 0.9, adjacent 0.75,
  compatible-shift 0.5, clash 0.15.
* ``score`` is rounded to three decimals. The result is deterministic: no
  randomness, no clock, no environment.

A "shift" is applied to the second key (``to_key``) to bring it onto the
first (``from_key``). Its sign follows
``assembler.semitones_to_match``: ``(from_pc - to_pc)`` folded into
``-6..+6``. Relative major/minor pairs need no shift. A parallel major/minor
pair needs a shift onto the relative key, because transposition preserves
mode.
"""

from __future__ import annotations

import math
from typing import Any

# Canonical sharp spellings, matching analyzer._NOTE_NAMES / studio._NOTE_NAMES.
_NOTE_PC: dict[str, int] = {
    "C": 0, "C#": 1, "D": 2, "D#": 3, "E": 4, "F": 5,
    "F#": 6, "G": 7, "G#": 8, "A": 9, "A#": 10, "B": 11,
}

# Enharmonic spellings fold onto the canonical sharp name above.
_ENHARMONIC: dict[str, str] = {
    "Db": "C#", "Eb": "D#", "Gb": "F#", "Ab": "G#", "Bb": "A#",
    "Cb": "B", "Fb": "E", "E#": "F", "B#": "C",
}

# Camelot wheel: number -> tonic for each letter. Major is B, minor is A.
_MAJOR_BY_NUMBER: dict[int, str] = {
    1: "B", 2: "F#", 3: "C#", 4: "G#", 5: "D#", 6: "A#",
    7: "F", 8: "C", 9: "G", 10: "D", 11: "A", 12: "E",
}
_MINOR_BY_NUMBER: dict[int, str] = {
    1: "G#", 2: "D#", 3: "A#", 4: "F", 5: "C", 6: "G",
    7: "D", 8: "A", 9: "E", 10: "B", 11: "F#", 12: "C#",
}

_CAMELOT_CODE: dict[tuple[str, str], int] = {}
for _number, _tonic in _MAJOR_BY_NUMBER.items():
    _CAMELOT_CODE[(_tonic, "major")] = _number
for _number, _tonic in _MINOR_BY_NUMBER.items():
    _CAMELOT_CODE[(_tonic, "minor")] = _number

# Shift candidates ordered by size, positive first, mirroring the small
# positive tie-break in assembler.semitones_to_match.
_SHIFT_ORDER = (1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6)

_RELATION_SCORE = {
    "same": 1.0,
    "relative": 0.9,
    "adjacent": 0.75,
    "compatible-shift": 0.5,
    "clash": 0.15,
}

def _tonic(value: str) -> str:
    """Canonicalize one note name; raise ValueError when it is not a note."""
    text = value.strip().replace("\u266d", "b").replace("\u266f", "#")
    if not text:
        raise ValueError(f"unknown key tonic: {value!r}")
    text = text[0].upper() + text[1:]
    text = _ENHARMONIC.get(text, text)
    if text not in _NOTE_PC:
        raise ValueError(f"unknown key tonic: {value!r}")
    return text


def _mode(value: str) -> str:
    text = value.strip().lower()
    if text in {"major", "maj"}:
        return "major"
    if text in {"minor", "min", "m"}:
        return "minor"
    raise ValueError(f"unknown key mode: {value!r}")


def parse_key(text: str) -> tuple[str, str]:
    """Parse a written key into ``(canonical tonic, mode)``.

    Accepted forms: ``"A minor"``, ``"A m"``, ``"Am"``, ``"A min"``,
    ``"F# major"``, ``"Gb"`` (a bare note is major), ``"A\u266d"`` and Camelot
    codes such as ``"8A"``. Flats and sharps are normalized to the canonical
    sharp spelling used by the analyzer (``Gb`` -> ``F#``).

    Raises ``ValueError`` for anything that is not a recognizable key.
    """
    if not isinstance(text, str):
        raise ValueError("key must be a string")
    value = text.strip()
    if not value:
        raise ValueError("key is empty")

    # Camelot code, e.g. 8A / 12b.
    if len(value) <= 3 and value[-1] in "ABab" and value[:-1].strip().isdigit():
        number = int(value[:-1].strip())
        letter = value[-1].upper()
        if not 1 <= number <= 12:
            raise ValueError(f"unknown Camelot code: {text!r}")
        if letter == "A":
            return _MINOR_BY_NUMBER[number], "minor"
        return _MAJOR_BY_NUMBER[number], "major"

    # Note spelling first, then an optional mode suffix.
    index = 1
    if len(value) > 1 and value[1] in "#b\u266f\u266d":
        index = 2
    tonic = _tonic(value[:index])
    suffix = value[index:].strip()
    if not suffix:
        return tonic, "major"
    # An uppercase, single-letter "M" is the common major abbreviation;
    # lowercase "m" means minor.
    if suffix == "M":
        return tonic, "major"
    return tonic, _mode(suffix)


def camelot(tonic: str, mode: str) -> str:
    """Return the Camelot code (``"8A"`` style) for a tonic/mode pair."""
    tonic = _tonic(tonic)
    mode = _mode(mode)
    number = _CAMELOT_CODE.get((tonic, mode))
    if number is None:
        raise ValueError(f"unknown key: {tonic} {mode}")
    return f"{number}{'B' if mode == 'major' else 'A'}"


def _as_key(value: Any) -> tuple[str, str]:
    """Accept a written key, a Camelot code, or a ``(tonic, mode)`` pair."""
    if isinstance(value, str):
        return parse_key(value)
    if isinstance(value, (tuple, list)) and len(value) == 2:
        return _tonic(str(value[0])), _mode(str(value[1]))
    raise ValueError(f"unrecognized key value: {value!r}")


def _camelot_parts(key: tuple[str, str]) -> tuple[int, str]:
    code = camelot(*key)
    return int(code[:-1]), code[-1]


def _circular_distance(number_a: int, number_b: int) -> int:
    raw = abs(number_a - number_b) % 12
    return min(raw, 12 - raw)


def _wheel_relation(a: tuple[str, str], b: tuple[str, str]) -> str:
    """Relation that depends only on the two Camelot codes."""
    number_a, letter_a = _camelot_parts(a)
    number_b, letter_b = _camelot_parts(b)
    if number_a == number_b and letter_a == letter_b:
        return "same"
    if number_a == number_b:
        return "relative"
    if letter_a == letter_b and _circular_distance(number_a, number_b) == 1:
        return "adjacent"
    return "unranked"


def _transpose(tonic: str, semitones: int) -> str:
    return {
        0: "C", 1: "C#", 2: "D", 3: "D#", 4: "E", 5: "F",
        6: "F#", 7: "G", 8: "G#", 9: "A", 10: "A#", 11: "B",
    }[(_NOTE_PC[tonic] + semitones) % 12]


def shift_to_match(from_key: Any, to_key: Any) -> int:
    """Smallest signed semitone shift (``-6..+6``) onto the first key.

    The shift is applied to ``to_key``. A result of ``0`` means the keys are
    already the same or relative. The sign convention and the ``0`` case for
    relative pairs match :func:`assembler.semitones_to_match`; when the two
    keys are parallel major/minor, transposition cannot make them identical
    (it preserves mode), so the shift lands on the relative key instead.
    """
    target = _as_key(from_key)
    moving = _as_key(to_key)
    if _wheel_relation(target, moving) in {"same", "relative"}:
        return 0
    for step in _SHIFT_ORDER:
        shifted = (_transpose(moving[0], step), moving[1])
        if _wheel_relation(target, shifted) in {"same", "relative"}:
            return step
    return 0


def key_relation(a: Any, b: Any) -> str:
    """Classify two keys on the Camelot wheel.

    ``same`` is one code; ``relative`` is the same number with the other
    letter (relative major/minor); ``adjacent`` is the same letter one number
    away. Otherwise the pair is ``compatible-shift`` when the wheel distance
    is at most three or a shift of at most three semitones reconciles it, and
    ``clash`` when neither holds (including a tritone).
    """
    key_a = _as_key(a)
    key_b = _as_key(b)
    relation = _wheel_relation(key_a, key_b)
    if relation != "unranked":
        return relation
    number_a, _ = _camelot_parts(key_a)
    number_b, _ = _camelot_parts(key_b)
    if _circular_distance(number_a, number_b) <= 3:
        return "compatible-shift"
    if abs(shift_to_match(key_a, key_b)) <= 3:
        return "compatible-shift"
    return "clash"


def keys_match(a: Any, b: Any, key_match: str = "exact") -> bool:
    """True when ``b`` passes the Library's key filter for a wanted key.

    ``exact`` compares the normalized tonic and mode. ``compatible`` accepts
    the same Camelot code, the relative major/minor (same number, other
    letter), and the same letter one number away.
    """
    key_a = _as_key(a)
    key_b = _as_key(b)
    if key_match == "exact":
        return key_a == key_b
    if key_match == "compatible":
        return _wheel_relation(key_a, key_b) in {"same", "relative", "adjacent"}
    raise ValueError(f"unknown key_match: {key_match}")


def tempo_ratio(bpm_a: float, bpm_b: float) -> tuple[float, float]:
    """Return ``(family, stretch_pct)`` for the least-stretch tempo family.

    ``family`` is ``1``, ``2`` (B played double-time) or ``0.5`` (B played
    half-time). ``stretch_pct`` is the signed percentage change applied to B
    after that family choice: positive means B must speed up to reach A.
    """
    a = _positive_bpm(bpm_a)
    b = _positive_bpm(bpm_b)
    best_family = 1.0
    best_stretch = 0.0
    best_abs = math.inf
    for family in (1.0, 2.0, 0.5):
        stretch = (a / (b * family) - 1.0) * 100.0
        magnitude = abs(stretch)
        if magnitude < best_abs:
            best_abs = magnitude
            best_family = family
            best_stretch = stretch
    return best_family, round(best_stretch, 3)


def _positive_bpm(value: Any) -> float:
    try:
        bpm = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"bpm must be a number: {value!r}")
    if not math.isfinite(bpm) or bpm <= 0:
        raise ValueError(f"bpm must be a positive finite number: {value!r}")
    return bpm


def _matching_fields(track: dict[str, Any]) -> dict[str, Any]:
    """Read bpm/key/confidence from either the flat or nested track shape."""
    key = track.get("key")
    if not isinstance(key, dict):
        key = track
    confidence = key.get("confidence", track.get("confidence"))
    return {
        "bpm": track.get("bpm"),
        "tonic": key.get("tonic"),
        "mode": key.get("mode"),
        "confidence": confidence,
    }


def _confidence(value: Any, default: float = 0.5) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(number):
        return default
    return max(0.0, min(1.0, number))


def compatibility(a: dict[str, Any], b: dict[str, Any]) -> dict[str, Any]:
    """Score two tracks 0..1 with the deterministic weights in the docstring.

    ``a`` and ``b`` are dictionaries carrying ``bpm`` and a key. The key may
    be nested as ``{"tonic", "mode", "confidence"}`` or flat. Only data is
    read; no track is modified and nothing is played.
    """
    facts_a = _matching_fields(a)
    facts_b = _matching_fields(b)
    reasons: list[str] = []

    # --- tempo ---------------------------------------------------------
    tempo_known = False
    family: float | None = None
    stretch: float | None = None
    tempo_score = 0.0
    bpm_a = bpm_b = None
    try:
        bpm_a = _positive_bpm(facts_a["bpm"])
        bpm_b = _positive_bpm(facts_b["bpm"])
        family, stretch = tempo_ratio(bpm_a, bpm_b)
        tempo_known = True
    except ValueError:
        reasons.append("tempo unknown; tempo not scored")

    if tempo_known:
        tempo_score = max(0.0, 1.0 - abs(stretch) / 20.0)
        if family != 1.0:
            tempo_score *= 0.9
        # Always name both measured tempos and the family. An exact half/double
        # pair needs no stretch at all, and saying "same tempo" there is wrong.
        # "Half-time" describes where the candidate sits (64 against 128), not
        # the 2x rate that would be applied. "Same tempo" is used only when the
        # two BPMs are equal AS DISPLAYED (one decimal): 120.051 and 120.0 read
        # as 120.1 and 120.0, so they are a "same tempo family" even though the
        # stretch is below 0.05 %.
        # 63.851 and 63.949 both display 63.9 yet need a visible -0.2 %: that
        # is not "same tempo" either, so the shown stretch must read 0.0 too.
        displayed_equal = f"{bpm_a:.1f}" == f"{bpm_b:.1f}" and f"{abs(stretch):.1f}" == "0.0"
        if family == 2.0:
            label = "half-time"
        elif family == 0.5:
            label = "double-time"
        elif displayed_equal:
            label = "same tempo"
        else:
            label = "same tempo family"
        if abs(stretch) < 0.05 and label == "same tempo family":
            reasons.append(
                f"{label}: {bpm_b:.1f} BPM against {bpm_a:.1f} BPM, "
                "less than 0.1% tempo stretch needed"
            )
        elif abs(stretch) < 0.05:
            reasons.append(
                f"{label}: {bpm_b:.1f} BPM against {bpm_a:.1f} BPM, "
                "no tempo stretch needed"
            )
        else:
            reasons.append(
                f"{label}: {bpm_b:.1f} BPM against {bpm_a:.1f} BPM, "
                f"{stretch:+.1f}% tempo stretch needed"
            )

    # --- key -----------------------------------------------------------
    key_known = False
    camelot_a = camelot_b = None
    relation = None
    shift: int | None = None
    key_a = key_b = None
    try:
        key_a = _as_key((str(facts_a["tonic"]), str(facts_a["mode"])))
        key_b = _as_key((str(facts_b["tonic"]), str(facts_b["mode"])))
        camelot_a = camelot(*key_a)
        camelot_b = camelot(*key_b)
        relation = key_relation(key_a, key_b)
        shift = shift_to_match(key_a, key_b)
        key_known = True
    except (ValueError, TypeError):
        reasons.append("key unknown; key not scored")

    confidence_a = _confidence(facts_a["confidence"])
    confidence_b = _confidence(facts_b["confidence"])
    key_score = _RELATION_SCORE[relation] if key_known else 0.0

    if key_known:
        if relation == "same":
            reasons.append(f"same key ({camelot_a})")
        elif relation == "relative":
            reasons.append(f"relative major/minor ({camelot_a} / {camelot_b})")
        elif relation == "adjacent":
            reasons.append(f"adjacent keys ({camelot_a} / {camelot_b})")
        elif relation == "compatible-shift":
            reasons.append(
                f"compatible with a {shift:+d} semitone shift "
                f"({camelot_a} / {camelot_b})"
            )
        else:
            reasons.append(f"keys clash ({camelot_a} / {camelot_b})")

    # --- weights -------------------------------------------------------
    if not key_known:
        tempo_weight, key_weight = (1.0, 0.0) if tempo_known else (0.0, 0.0)
    elif not tempo_known:
        tempo_weight, key_weight = 0.0, 1.0
    else:
        low = min(confidence_a, confidence_b)
        if low < 0.5:
            key_weight = 0.5 * (low / 0.5)
            tempo_weight = 1.0 - key_weight
            reasons.append(
                f"low key confidence ({low:.2f}); tempo weighted more"
            )
        else:
            tempo_weight, key_weight = 0.5, 0.5

    score = tempo_weight * tempo_score + key_weight * key_score
    score = round(max(0.0, min(1.0, score)), 3)

    return {
        "score": score,
        "tempo": {
            "a": bpm_a,
            "b": bpm_b,
            "family": family,
            "stretch_pct": stretch,
        },
        "key": {
            "a": f"{key_a[0]} {key_a[1]}" if key_a else None,
            "b": f"{key_b[0]} {key_b[1]}" if key_b else None,
            "camelot_a": camelot_a,
            "camelot_b": camelot_b,
            "relation": relation,
            "shift_semitones": shift,
            "confidence_a": confidence_a,
            "confidence_b": confidence_b,
        },
        "reasons": reasons,
    }
