"""Self-contained audio analyzer: BPM + musical key detection.

Deliberately dependency-light: only numpy + scipy + an ffmpeg decode.
No librosa, no torch. This keeps the "analyze" stage usable even on a
fresh machine with nothing but ffmpeg and a venv.

Detection quality is "good enough to align two tracks" — it is not
production-grade DJ software, but it is deterministic and transparent.
"""

from __future__ import annotations

import math
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .common import UserError


def _require_ffmpeg() -> None:
    if shutil.which("ffmpeg") is None:
        raise UserError("ffmpeg is required but not found on PATH. "
                        "Install it with: sudo pacman -S ffmpeg")


HOP = 512  # analysis hop size (samples at 22050)
MIN_DURATION_SEC = 1.0
MAX_DECODE_SECONDS = 30 * 60
DECODE_TIMEOUT_SECONDS = 180
SPECTRAL_BLOCK_FRAMES = 2048
MIN_SIGNAL_DB = -60.0  # below this is considered silence


# ---------------------------------------------------------------------------
# Decode
# ---------------------------------------------------------------------------

def decode_mono(
    path: str | Path, sr: int = 22050, *, input_format: str | None = None
) -> np.ndarray:
    """Decode any ffmpeg-readable audio to mono float64 at `sr`."""
    _require_ffmpeg()
    cmd = [
        "ffmpeg", "-v", "error",
        *(["-f", input_format] if input_format else []),
        "-i", str(path),
        "-t", str(MAX_DECODE_SECONDS + 1),
        "-ac", "1", "-ar", str(sr), "-f", "f32le", "-",
    ]
    with tempfile.TemporaryFile() as decoded:
        try:
            proc = subprocess.run(cmd, stdout=decoded, stderr=subprocess.PIPE,
                                  timeout=DECODE_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired as exc:
            raise UserError("Audio decoding exceeded the time limit") from exc
        if proc.returncode != 0:
            raise UserError(f"ffmpeg decode failed: {proc.stderr.decode(errors='replace')[:400]}")
        if decoded.tell() > MAX_DECODE_SECONDS * sr * 4:
            raise UserError("Audio exceeds the 30-minute processing limit; import a shorter region")
        decoded.seek(0)
        data = np.fromfile(decoded, dtype=np.float32).astype(np.float64)
    if len(data) == 0:
        raise UserError(f"no audio decoded from {path}")
    return data


def _rms_db(x: np.ndarray) -> float:
    """Return RMS loudness in dBFS."""
    rms = np.sqrt(np.mean(x ** 2))
    if rms <= 0:
        return float("-inf")
    return 20.0 * math.log10(rms)


# ---------------------------------------------------------------------------
# Shared framing / spectral helpers
# ---------------------------------------------------------------------------

def _frames(x: np.ndarray, sr: int, win_s: float = 0.046, hop_s: float = 0.0115):
    """Compute framed magnitude spectra. Returns (spectra, hop_in_samples)."""
    win = int(sr * win_s)
    hop = int(sr * hop_s)
    n = 1 + (len(x) - win) // hop
    if n <= 0:
        raise UserError(f"audio too short for analysis (need >{win} samples)")
    spec = np.zeros((n, win // 2 + 1))
    hann = np.hanning(win)
    for i in range(n):
        seg = x[i * hop : i * hop + win]
        spec[i] = np.abs(np.fft.rfft(seg * hann))
    return spec, hop


# ---------------------------------------------------------------------------
# BPM detection via spectral-flux onset envelope + autocorrelation
# ---------------------------------------------------------------------------

def _spectral_blocks(x: np.ndarray, sr: int):
    """Bound spectral storage while retaining every frame and boundary."""
    win, hop = int(sr * 0.046), int(sr * 0.0115)
    count = 1 + (len(x) - win) // hop
    if count <= 0:
        raise UserError("audio too short for analysis")
    for first in range(0, count, SPECTRAL_BLOCK_FRAMES):
        frames = min(SPECTRAL_BLOCK_FRAMES, count - first)
        yield _frames(x[first * hop : (first + frames - 1) * hop + win], sr)


def spectral_flux(x: np.ndarray, sr: int):
    parts, previous, hop = [], None, None
    for spec, hop in _spectral_blocks(x, sr):
        flux = np.zeros(len(spec))
        if previous is not None:
            flux[0] = np.maximum(spec[0] - previous, 0.0).mean()
        flux[1:] = np.maximum(spec[1:] - spec[:-1], 0.0).mean(axis=1)
        previous = spec[-1].copy()
        parts.append(flux)
    return np.concatenate(parts), hop


def _autocorr(sig: np.ndarray) -> np.ndarray:
    """Normalized autocorrelation of a mean-centered signal."""
    n = len(sig)
    sig_c = sig - sig.mean()
    fft = np.fft.rfft(sig_c, n=2 * n)
    ac = np.fft.irfft(fft * np.conj(fft))[:n]
    denom = np.sqrt((sig_c @ sig_c) * 1.0) + 1e-8
    ac = ac / (n * denom + 1e-8)
    ac[0] = 0
    return ac


def detect_bpm(x: np.ndarray, sr: int, lo: float = 60.0, hi: float = 200.0) -> float:
    flux, hop = spectral_flux(x, sr)
    flux -= flux.mean()
    env_sr = sr / hop

    ac = _autocorr(flux)

    # Candidate lag range for tempos in [lo, hi]
    min_lag = int(env_sr * 60.0 / hi)
    max_lag = int(env_sr * 60.0 / lo)
    max_lag = min(max_lag, len(ac) - 1)
    if max_lag <= min_lag:
        raise UserError("audio too short or too uniform to detect BPM")

    # Score plausible tempo interpretations by their autocorrelation strength.
    def _strength(bpm_candidate: float) -> float:
        if not (lo <= bpm_candidate <= hi):
            return -1.0
        lag = env_sr * 60.0 / bpm_candidate
        if lag >= len(ac):
            return -1.0
        lag_i = int(lag)
        frac = lag - lag_i
        if lag_i + 1 < len(ac):
            return ac[lag_i] * (1 - frac) + ac[lag_i + 1] * frac
        return float(ac[lag_i])

    base_lag = min_lag + int(np.argmax(ac[min_lag : max_lag + 1]))
    base_bpm = 60.0 * env_sr / base_lag

    candidates = [base_bpm]
    for factor in (0.25, 0.5, 2.0, 4.0):
        candidates.append(base_bpm * factor)
    candidates.append(round(base_bpm))

    best_bpm, best_strength = base_bpm, _strength(base_bpm)
    for cand in candidates:
        s = _strength(cand)
        if s > best_strength:
            best_bpm, best_strength = cand, s

    return float(np.round(best_bpm, 1))


# ---------------------------------------------------------------------------
# Key detection via chromagram + Krumhansl-Kessler profile correlation
#
# The old implementation reused the 46 ms BPM frames (~21.7 Hz per FFT bin).
# Below ~400 Hz a bin is wider than a semitone, so every low bin rounded onto a
# fixed pitch class: 43 Hz -> F, 65 -> C, 87 -> F, 109 -> A, 130 -> C, 152 ->
# D#, 174 -> F. Kick drums and bass roots therefore always painted an F major
# triad, and linear magnitudes let loud transients dominate the average. Key
# detection now runs on its own, much finer spectrogram (about 2 Hz per bin
# over C2..C7) and each frame's chroma is normalised before averaging.
# ---------------------------------------------------------------------------

KK_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09,
                     2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
KK_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53,
                     2.54, 4.75, 3.98, 2.69, 3.34, 3.17])

_NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]

# Dedicated key-analysis resolution. A 0.5 s frame at any of these rates gives
# 2 Hz per bin, narrower than the 3.9 Hz semitone at C2. 11025 Hz keeps the
# FFTs small while covering the whole harmony range.
KEY_ANALYSIS_SR = 11025
KEY_FMIN_HZ = 65.0        # C2, the lowest bass root worth weighing
KEY_FMAX_HZ = 2100.0      # ~C7; higher partials add little key information
KEY_WIN_SECONDS = 0.5
KEY_HOP_SECONDS = 0.092
KEY_BLOCK_SAMPLES = 1 << 18   # ~24 s at 11025, bounds memory per block
KEY_DECIMATE_TAPS = 129


def _pitch_class_weights(freqs: np.ndarray, fmin: float, fmax: float) -> np.ndarray:
    """Return a (bins x 12) matrix spreading each bin over its neighbouring notes.

    A bin is given triangular weight between the two nearest semitone centres:
    a bin exactly on a note goes wholly to that note, a bin halfway between two
    notes splits its energy evenly. This keeps total energy and avoids the
    quantisation error of hard rounding whenever a bin is not centred on a
    note (which, with any frequency not exactly on the equal-tempered grid, is
    most of them). The bins here are narrower than a semitone, so the spread is
    leakage correction rather than aliasing.
    """
    weights = np.zeros((len(freqs), 12))
    valid = (freqs >= fmin) & (freqs <= fmax)
    idx = np.nonzero(valid)[0]
    if len(idx) == 0:
        return weights
    midi = 69.0 + 12.0 * np.log2(freqs[idx] / 440.0)
    lower = np.floor(midi).astype(np.int64)
    frac = midi - lower
    weights[idx, lower % 12] += 1.0 - frac
    weights[idx, (lower + 1) % 12] += frac
    return weights


def _chromagram(spec, sr: int, fmin: float = 32.7) -> np.ndarray:
    """Map a coarse FFT spectrogram to a 12-bin chroma (time x 12).

    Kept for the shared framing/resource test and any legacy caller. Key
    detection deliberately does NOT use it: these frames are 46 ms wide, whose
    low bins are wider than a semitone and collapse onto fixed pitch classes.
    """
    n_bins = spec.shape[1]
    win = 2 * (n_bins - 1)
    freqs = np.fft.rfftfreq(win, 1.0 / sr)
    weights = _pitch_class_weights(freqs, fmin, sr / 2.0 - 1.0)
    return spec @ weights


def _key_blocks(x: np.ndarray, sr: int):
    """Yield (block, block_sr) decimated toward KEY_ANALYSIS_SR, in blocks.

    The low-pass filter state carries across blocks, so decimation is
    equivalent to filtering the whole signal once, without a full-length copy.
    """
    factor = int(round(sr / KEY_ANALYSIS_SR))
    if factor < 2:
        step = KEY_BLOCK_SAMPLES
        for start in range(0, len(x), step):
            yield x[start:start + step], sr
        return
    from scipy import signal as _signal

    block_sr = sr / factor
    taps = _signal.firwin(KEY_DECIMATE_TAPS, 0.45 * block_sr, fs=sr)
    state = np.zeros(len(taps) - 1)
    step = KEY_BLOCK_SAMPLES * factor
    for start in range(0, len(x), step):
        chunk, state = _signal.lfilter(taps, 1.0, x[start:start + step], zi=state)
        yield chunk[::factor], block_sr


def _key_spectra(x: np.ndarray, sr: int):
    """Yield (magnitude spectra, sample rate) for key analysis.

    Frames are windowed and stepped globally in hop increments, so a frame that
    spans two decode blocks is still analysed as one frame.
    """
    frame_sr = None
    win = hop = 0
    buffer = np.zeros(0)
    window = None
    for chunk, chunk_sr in _key_blocks(x, sr):
        if frame_sr is None:
            frame_sr = chunk_sr
            win = max(2, int(round(frame_sr * KEY_WIN_SECONDS)))
            hop = max(1, int(round(frame_sr * KEY_HOP_SECONDS)))
            window = np.hanning(win)
        buffer = np.concatenate((buffer, chunk))
        starts = np.arange(0, len(buffer) - win + 1, hop)
        if len(starts):
            segments = buffer[starts[:, None] + np.arange(win)[None, :]] * window
            yield np.abs(np.fft.rfft(segments, axis=1)), frame_sr
            # Drop everything before the next frame start; buffer stays small.
            buffer = buffer[int(starts[-1]) + hop:]


def _correlate_kk(chroma_mean: np.ndarray) -> list[tuple[int, bool, float]]:
    scores = []
    for pc_root in range(12):
        for is_major in (True, False):
            prof = KK_MAJOR if is_major else KK_MINOR
            rotated = np.roll(prof, pc_root)
            corr = np.corrcoef(chroma_mean, rotated)[0, 1]
            scores.append((pc_root, is_major, float(corr) if np.isfinite(corr) else 0.0))
    return sorted(scores, key=lambda s: -s[2])


def detect_key(x: np.ndarray, sr: int) -> dict:
    """Detect tonic + mode from harmonic content, robust to kick/bass energy."""
    x = np.asarray(x, dtype=np.float64)
    if x.ndim > 1:
        x = x.mean(axis=1)
    chroma_sum = np.zeros(12)
    frame_count = 0
    for spec, frame_sr in _key_spectra(x, sr):
        weights = _pitch_class_weights(
            np.fft.rfftfreq(2 * (spec.shape[1] - 1), 1.0 / frame_sr),
            KEY_FMIN_HZ, KEY_FMAX_HZ,
        )
        chroma = np.log1p(spec) @ weights          # compress loud peaks
        norms = chroma.sum(axis=1)
        keep = norms > 1e-12
        if not np.any(keep):
            continue
        # Normalise every frame before averaging: a loud kick or hit contributes
        # one frame's worth, never a magnitude-weighted majority.
        chroma_sum += (chroma[keep] / norms[keep, None]).sum(axis=0)
        frame_count += int(keep.sum())
    if frame_count == 0 or chroma_sum.sum() <= 1e-12:
        raise UserError("audio is too quiet or lacks harmonic content to detect key")
    chroma_mean = chroma_sum / frame_count
    chroma_mean = chroma_mean / chroma_mean.sum()
    ranked = _correlate_kk(chroma_mean)
    pc, is_major, corr = ranked[0]
    margin = ranked[0][2] - ranked[1][2]
    tonic = _NOTE_NAMES[pc]
    return {"tonic": tonic, "mode": "major" if is_major else "minor",
            "confidence": round(float(corr), 3), "margin": round(float(margin), 3),
            "all": ranked[:3]}


@dataclass
class TrackAnalysis:
    bpm: float
    key: dict
    duration: float


def analyze(path: str | Path, sr: int = 22050) -> TrackAnalysis:
    x = decode_mono(path, sr)
    if len(x) / sr < MIN_DURATION_SEC:
        raise UserError(f"audio too short for analysis ({len(x)/sr:.2f}s < {MIN_DURATION_SEC}s minimum)")
    if _rms_db(x) < MIN_SIGNAL_DB:
        raise UserError("audio is silent or too quiet to analyze")
    bpm = detect_bpm(x, sr)
    key = detect_key(x, sr)
    return TrackAnalysis(bpm=bpm, key=key, duration=len(x) / sr)
