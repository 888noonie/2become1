"""Compare aligned WAV endings exactly, starting at two times in seconds."""

import argparse
import math

import numpy as np
from scipy.io import wavfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("parent")
    parser.add_argument("edit")
    parser.add_argument("parent_start", type=float)
    parser.add_argument("edit_start", type=float)
    args = parser.parse_args()
    rate, parent = wavfile.read(args.parent)
    edit_rate, edit = wavfile.read(args.edit)
    if rate != edit_rate or parent.dtype != edit.dtype or parent.shape[1:] != edit.shape[1:]:
        parser.error("Sample rates, sample types and channel layouts must match")
    starts = (args.parent_start, args.edit_start)
    if not all(math.isfinite(t) and t >= 0 for t in starts):
        parser.error("Start times must be finite and nonnegative")
    i, j = (round(t * rate) for t in starts)
    frames = len(parent) - i
    if frames <= 0 or frames != len(edit) - j:
        parser.error("Endings must have equal, nonzero frame counts")
    for offset in range(0, frames, rate):
        a = parent[i + offset : i + offset + rate]
        b = edit[j + offset : j + offset + rate]
        if not np.array_equal(a, b):
            first = offset + int(np.nonzero(a != b)[0][0])
            raise SystemExit(f"First difference at edit frame {j + first}, parent frame {i + first}")
    print(f"Matched {frames} frames at {rate} Hz through the end")


if __name__ == "__main__":
    main()
