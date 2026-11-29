"""Regression tests for key detection on kick-heavy harmonic material.

The detector used to share the 46 ms BPM frames, whose low bins are wider than
a semitone. Kick and bass energy then collapsed onto fixed pitch classes and
every track came back as F major. These tests build additive harmonic chords
with a loud decaying sine-sweep kick, so the old behaviour is reproduced by the
verbatim ``_old_detect_key`` negative control below.
"""

from __future__ import annotations

import time

import numpy as np
import pytest

from twobecomeone import analyzer

NOTES = analyzer._NOTE_NAMES

MAJOR_THIRD = (0, 4, 7)
MINOR_THIRD = (0, 3, 7)

# Semitone offsets of each chord root above the tonic.
MAJOR_I_IV_V_I = (0, 5, 7, 0)
MINOR_I_IV_V_I = (0, 5, 7, 0)   # Am Dm E Am when the tonic is A


def _midi_hz(midi: float) -> float:
    return 440.0 * 2.0 ** ((midi - 69) / 12.0)


def _tone(freq: float, count: int, sr: int, harmonics: int = 6) -> np.ndarray:
    """Additive harmonic tone (1/n amplitudes), not a pure sine."""
    t = np.arange(count) / sr
    out = np.zeros(count)
    for harmonic in range(1, harmonics + 1):
        f = freq * harmonic
        if f >= sr / 2:
            break
        out += np.sin(2 * np.pi * f * t) / harmonic
    return out


def _kick(count: int, sr: int, gain: float) -> np.ndarray:
    """One beat of a decaying sine sweep, 120 Hz down to 45 Hz."""
    t = np.arange(count) / sr
    span = t[-1] if len(t) > 1 else 1.0
    freq = 120.0 * (45.0 / 120.0) ** (t / span)
    phase = 2.0 * np.pi * np.cumsum(freq) / sr
    return gain * np.exp(-t / 0.07) * np.sin(phase)


def synth_progression(
    sr: int,
    tonic_pc: int,
    roots: tuple[int, ...],
    mode: str,
    *,
    bars: int = 8,
    bar_seconds: float = 2.0,
    kick_gain: float = 8.0,
) -> np.ndarray:
    """Additive harmonic chords, a bass root, and a loud kick on every beat.

    The bass sits two octaves under the chord root, so its fundamentals land in
    the 55-110 Hz region where the old chroma collapsed. The kick is 16x louder
    than the summed chord peak before normalisation, matching the owner's
    library where kick/bass dominate.
    """
    intervals = MAJOR_THIRD if mode == "major" else MINOR_THIRD
    total = int(sr * bar_seconds * bars)
    signal = np.zeros(total)
    base_midi = 60 + tonic_pc
    for bar in range(bars):
        start = int(bar * bar_seconds * sr)
        stop = int((bar + 1) * bar_seconds * sr)
        length = stop - start
        root = base_midi + roots[bar % len(roots)]
        chord = np.zeros(length)
        for interval in intervals:
            chord += _tone(_midi_hz(root + interval), length, sr) / len(intervals)
        chord += 0.9 * _tone(_midi_hz(root - 24), length, sr, harmonics=3)
        signal[start:stop] += 0.5 * chord

    beat_seconds = bar_seconds / 4.0
    kick_length = int(0.18 * sr)
    for beat in range(int(bars * 4)):
        start = int(beat * beat_seconds * sr)
        length = min(kick_length, total - start)
        if length <= 0:
            break
        signal[start:start + length] += _kick(length, sr, kick_gain)

    peak = np.max(np.abs(signal))
    if peak > 0:
        signal /= peak
    return signal


# ---------------------------------------------------------------------------
# Verbatim copy of the OLD detector (analyzer.py before the rewrite)
# ---------------------------------------------------------------------------

_OLD_KK_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09,
                          2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
_OLD_KK_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53,
                          2.54, 4.75, 3.98, 2.69, 3.34, 3.17])


def _old_chromagram(spec, sr: int, fmin: float = 32.7) -> np.ndarray:
    n_bins = spec.shape[1]
    win = 2 * (n_bins - 1)
    freqs = np.fft.rfftfreq(win, 1.0 / sr)
    chroma = np.zeros((spec.shape[0], 12))
    valid = (freqs >= fmin) & (freqs < sr / 2 - 1)
    for fi in np.nonzero(valid)[0]:
        if freqs[fi] <= 0:
            continue
        midi = 69 + 12 * np.log2(freqs[fi] / 440.0)
        chroma[:, int(round(midi)) % 12] += spec[:, fi]
    return chroma


def _old_correlate_kk(chroma_mean: np.ndarray):
    scores = []
    for pc_root in range(12):
        for is_major in (True, False):
            profile = _OLD_KK_MAJOR if is_major else _OLD_KK_MINOR
            rotated = np.roll(profile, pc_root)
            corr = np.corrcoef(chroma_mean, rotated)[0, 1]
            scores.append((pc_root, is_major, corr))
    return sorted(scores, key=lambda s: -s[2])


def _old_detect_key(x: np.ndarray, sr: int) -> dict:
    chroma_sum = np.zeros(12)
    frame_count = 0
    for spec, _ in analyzer._spectral_blocks(x, sr):
        chroma_sum += _old_chromagram(spec, sr).sum(axis=0)
        frame_count += len(spec)
    chroma_mean = chroma_sum / frame_count
    denom = chroma_mean.sum() + 1e-8
    if denom <= 1e-8:
        raise analyzer.UserError("audio is too quiet or lacks harmonic content to detect key")
    chroma_mean = chroma_mean / denom
    ranked = _old_correlate_kk(chroma_mean)
    pc, is_major, corr = ranked[0]
    return {"tonic": NOTES[pc], "mode": "major" if is_major else "minor",
            "confidence": round(float(corr), 3), "all": ranked[:3]}


# ---------------------------------------------------------------------------
# New detector
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("sr", [44100, 48000])
def test_a_minor_progression_with_loud_kick(sr):
    signal = synth_progression(sr, 9, MINOR_I_IV_V_I, "minor")   # Am Dm E Am
    key = analyzer.detect_key(signal, sr)
    assert (key["tonic"], key["mode"]) == ("A", "minor"), key
    assert "margin" in key


@pytest.mark.parametrize("sr", [44100, 48000])
def test_d_major_progression_with_loud_kick(sr):
    signal = synth_progression(sr, 2, MAJOR_I_IV_V_I, "major")   # D G A D
    key = analyzer.detect_key(signal, sr)
    assert (key["tonic"], key["mode"]) == ("D", "major"), key


@pytest.mark.parametrize("sr", [44100, 48000])
def test_all_twelve_major_transpositions(sr):
    mistakes = []
    for tonic_pc in range(12):
        signal = synth_progression(sr, tonic_pc, MAJOR_I_IV_V_I, "major")
        key = analyzer.detect_key(signal, sr)
        if (key["tonic"], key["mode"]) != (NOTES[tonic_pc], "major"):
            mistakes.append((NOTES[tonic_pc], key["tonic"], key["mode"]))
    assert len(mistakes) <= 1, mistakes


def test_negative_control_old_detector_is_wrong_on_the_same_signal():
    """The old code must fail this signal, proving the new test is meaningful."""
    sr = 44100
    signal = synth_progression(sr, 9, MINOR_I_IV_V_I, "minor")

    new_key = analyzer.detect_key(signal, sr)
    assert (new_key["tonic"], new_key["mode"]) == ("A", "minor")

    old_key = _old_detect_key(signal, sr)
    print(f"negative control: old detector said {old_key['tonic']} {old_key['mode']}")
    assert (old_key["tonic"], old_key["mode"]) != ("A", "minor")
    # The diagnosed failure mode: kick/bass energy paints an F major triad.
    assert old_key["tonic"] == "F" or old_key["mode"] == "major"


def test_timing_old_versus_new_on_four_minutes_stereo():
    """New analysis must stay close to the old cost and well under 10 s."""
    sr = 44100
    pattern = synth_progression(sr, 9, MINOR_I_IV_V_I, "minor", bars=4)
    repeats = int(np.ceil(240.0 * sr / len(pattern)))
    mono = np.tile(pattern, repeats)[: int(240.0 * sr)]
    stereo = np.stack([mono, mono], axis=1)
    downmixed = stereo.mean(axis=1)

    started = time.perf_counter()
    old_key = _old_detect_key(downmixed, sr)
    old_seconds = time.perf_counter() - started

    started = time.perf_counter()
    new_key = analyzer.detect_key(stereo, sr)   # detector downmixes internally
    new_seconds = time.perf_counter() - started

    print(f"4 min stereo 44.1 kHz: old {old_seconds:.2f}s "
          f"({old_key['tonic']} {old_key['mode']}), new {new_seconds:.2f}s "
          f"({new_key['tonic']} {new_key['mode']})")
    assert new_seconds < 10.0, new_seconds
    assert new_seconds < 3.0 * old_seconds, (old_seconds, new_seconds)
