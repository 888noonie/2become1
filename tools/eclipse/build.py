"""Build a private offline blind listening page from two aligned WAV exports."""
import argparse
import base64
import json
import re
import subprocess
from pathlib import Path


def take(path):
    report = subprocess.run(
        ["ffmpeg", "-nostdin", "-i", str(path.resolve()), "-af", "ebur128",
         "-f", "null", "-"], capture_output=True, check=True, text=True,
    ).stderr
    levels = re.findall(r"I:\s+(-?\d+\.\d+) LUFS", report)
    if not levels or float(levels[-1]) <= -70:
        raise ValueError(f"No measurable programme in {path}")
    return dict(name=path.stem, level=float(levels[-1]),
                audio=base64.b64encode(path.read_bytes()).decode())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("title")
    parser.add_argument("files", nargs=2, type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    a, b = map(take, args.files)
    if a["audio"] == b["audio"]:
        parser.error("Choose different takes")
    payload = json.dumps([args.title, a, b]).replace("<", r"\u003c")
    template = (Path(__file__).resolve().parents[2] / "src/twobecomeone/studio_static/eclipse.txt").read_text()
    with args.output.open("x", encoding="utf-8") as output:
        output.write(template.replace("null /*DATA*/", payload))
