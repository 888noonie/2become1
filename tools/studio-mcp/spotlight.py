"""Find opposing movements in two Studio peak envelopes."""
import math
from statistics import median


def envelope(wave, set_id, role):
    if (wave["stem_set_id"], wave["role"]) != (set_id, role):
        raise ValueError("Wrong stem identity")
    peaks = wave["peaks"]
    if len(peaks) != wave["bins"] or not peaks:
        raise ValueError("Incomplete waveform")
    values = []
    for low, high in peaks:
        if not (math.isfinite(low) and math.isfinite(high) and low <= high):
            raise ValueError("Invalid peak")
        values.append(max(abs(low), abs(high)))
    return values


def exchanges(waves, set_id, focus, receding):
    if focus == receding:
        raise ValueError("Choose two distinct roles")
    a, b = [envelope(waves[r], set_id, r) for r in (focus, receding)]
    duration = waves[focus]["duration_sec"]
    if (len(a) != len(b) or not 0 < duration < math.inf
            or duration != waves[receding]["duration_sec"]):
        raise ValueError("Waveform grids differ")
    step = duration / len(a)
    width = round(2 / step)
    if width < 3 or len(a) < 2 * width:
        raise ValueError("Insufficient resolution for two-second comparisons")

    def db(value):
        return 20 * math.log10(max(value, 0.0001))

    def change(values, i):
        return [db(median(values[i-width:i])), db(median(values[i:i+width]))]

    ranked = []
    for i in range(width, len(a) - width + 1):
        x, y = change(a, i), change(b, i)
        rise, fall = x[1] - x[0], y[0] - y[1]
        if min(x[1], y[0]) < -40 or min(rise, fall) < 6:
            continue
        # Reward both movements. Deep silence alone must not win.
        score = min(rise, 18) + min(fall, 18) + (x[1] + y[0]) / 2
        ranked.append((score, i, x, y))

    results = []
    for _, i, x, y in sorted(ranked, reverse=True):
        if any(abs(i * step - hit["seconds"]) < 8 for hit in results):
            continue
        results.append({
            "seconds": round(i * step, 2),
            "medianPeakDbBeforeAfter": {
                focus: [round(v, 1) for v in x],
                receding: [round(v, 1) for v in y],
            },
        })
        if len(results) == 3:
            break
    return {"windowSecondsEachSide": round(width * step, 3), "candidates": results}
