"""Serve a scratch three-recording library and a deterministic Ollama tool turn."""
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import uvicorn

from twobecomeone import listening

from tests.test_abracadabra_server import (
    QUAD, _add_stem_set, _three_parts, _track, calls, says, tool,
)
from twobecomeone.studio import StudioService
from twobecomeone.webapp import create_app


def main():
    root = Path(sys.argv[1])
    data = root / "data"
    service = StudioService(data)
    try:
        for letter, freq in zip("XYZ", (220, 330, 440), strict=True):
            track = _track(service, root, f"Recording {letter}", bpm=120,
                           tonic="A", mode="minor", freq=freq, seconds=24)
            roles = ("drums", "bass", "other") if letter == "Z" and "--instrumental" in sys.argv else QUAD
            stem_set = _add_stem_set(service, track, "imported", roles)
            for role in roles:
                path = service.stem_dir / stem_set / f"{role}.wav"
                path.write_bytes((root / f"recording-{letter.lower()}.wav").read_bytes())
            analysis = listening.for_track(service, track["id"], compute=True)
            sections = [
                {"startSec": start, "endSec": end, "label": label}
                for start, end, label in ((0, 8, "verse"), (8, 16, "chorus"), (16, 24, "chorus"))
            ]
            store = listening.ListeningStore(data / "listening")
            store.save_corrections(analysis["contentSha256"], sections)
    finally:
        service.close()

    if "--live-model" in sys.argv:
        os.environ.update(TWOBECOMEONE_PRODUCER_URL="http://127.0.0.1:11434",
                          TWOBECOMEONE_PRODUCER_AGENT="1")
        uvicorn.run(create_app(data), host="127.0.0.1", port=int(sys.argv[2]))
        return

    model = "fixture-model"
    answers = iter((
        calls(*(tool("search_library", query=f"Recording {letter}") for letter in "XYZ")),
        calls(*(tool("stem_passages", source=f"S{i}", role=role, section=section)
                for i, (role, section) in enumerate((("vocals", "s3"), ("drums", "s1"), ("bass", "s1")), 1))),
        calls(tool("place_passages", parts=[dict(part, speed="fit") for part in _three_parts()],
                   why="Three fitted passages at bar nine.")),
        says("Ready to compare."),
    ) if "--freeform" in sys.argv else (calls(tool("propose_requested_mix")),))

    song = iter((
        calls(tool("search_library", query="Recording Y")),
        calls(tool("stem_passages", source="S2", role="drums", section="s1")),
        calls(tool("draft_song", bpm=123, parts=[
            {"passport": "P1", "lane": "B4", "bar": 1, "lengthBars": 4, "repeat": 4},
            {"passport": "P1", "lane": "B2", "bar": 21, "lengthBars": 4, "repeat": 3},
        ], why="A four-bar break and return.")),
        calls(tool("finish_song", revision=1)),
    ))

    class Daemon(BaseHTTPRequestHandler):
        def respond(self, value):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(value).encode())

        def do_GET(self):
            self.respond({"models": [{"name": model}]})

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/api/chat":
                names = [t["function"]["name"] for t in payload.get("tools", [])]
                self.respond({"message": next(song if "draft_song" in names else answers, says("Done."))})
            else:
                self.respond({"capabilities": ["completion", "tools"]})

    with ThreadingHTTPServer(("127.0.0.1", 0), Daemon) as daemon:
        Thread(target=daemon.serve_forever, daemon=True).start()
        os.environ.update(TWOBECOMEONE_PRODUCER_URL=f"http://127.0.0.1:{daemon.server_port}",
                          TWOBECOMEONE_PRODUCER_AGENT="1", TWOBECOMEONE_PRODUCER_MODEL=model)
        uvicorn.run(create_app(data), host="127.0.0.1", port=int(sys.argv[2]))


if __name__ == "__main__":
    main()
