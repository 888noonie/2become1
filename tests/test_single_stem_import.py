"""Single owner-supplied stem import (Phase 3A item 6).

One explicit role, including ``percussion``, is attached without a separation
job or model call. A one-role set is never a complete separated set: the four
Demucs roles remain the only definition of a quad.
"""

from __future__ import annotations

import json
import math
import struct
import wave
from pathlib import Path

import pytest


def stem_wav(path: Path, *, freq: float, duration: float = 4.0, rate: int = 44100,
             channels: int = 2) -> Path:
    frames = int(round(duration * rate))
    data = bytearray()
    for index in range(frames):
        value = int(0.2 * 32767 * math.sin(2 * math.pi * freq * index / rate))
        data += struct.pack("<h", value) * channels
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as out:
        out.setnchannels(channels)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(data)
    return path


def _service(tmp_path: Path):
    from twobecomeone.studio import StudioService
    return StudioService(tmp_path / "data")


def _ingest(service, path: Path):
    with path.open("rb") as handle:
        return service.ingest(handle, path.name, source_kind="local")


def _stage(service, path: Path) -> dict:
    with path.open("rb") as handle:
        key = service.stage_upload(handle, path.name)
    return {"role": "percussion", "staging_key": key, "original_name": path.name}


class TestSingleStemImport:
    def test_explicit_percussion_is_one_lane_and_never_a_quad(self, tmp_path):
        service = _service(tmp_path)
        try:
            track = _ingest(service, stem_wav(tmp_path / "mix.wav", freq=200.0))
            file = stem_wav(tmp_path / "perc.wav", freq=550.0)
            result = service.import_single_stem(track["id"], _stage(service, file))

            assert result["method"] == "imported"
            assert result["single"] is True
            assert result["percussion"] is True
            assert result["roles"] == ["percussion"]
            assert len(result["set_hash"]) == 64

            listing = service.list_stems(track["id"])
            perc = [v for v in listing["variants"] if v["name"] == "percussion"]
            assert len(perc) == 1
            assert perc[0]["method"] == "imported"
            assert perc[0]["device"] == "user"
            assert perc[0]["provenance"]["percussion"]["import_mode"] == "single"
            assert perc[0]["provenance"]["percussion"]["role_source"] == "owner"
            assert perc[0]["source_sha256"] == perc[0]["provenance"]["percussion"]["sha256"]

            card = service.stem_set_info(result["stem_set_id"])
            assert [s["name"] for s in card["stems"]] == ["percussion"]
            assert card["stems"][0]["display_name"] == "percussion"

            # It is not a complete separated set, so no role filter treats it
            # as one and no desk quad exists.
            jobs = service.list_jobs()
            assert (jobs.get("items", []) if isinstance(jobs, dict) else jobs) == []
            with service._connect() as conn:
                assert service._validated_quad_sets(conn).get(track["id"], []) == []
        finally:
            service.close()

    def test_a_drums_file_cannot_become_percussion_without_the_owner_role(self, tmp_path):
        service = _service(tmp_path)
        try:
            track = _ingest(service, stem_wav(tmp_path / "mix.wav", freq=200.0))
            file = stem_wav(tmp_path / "drums.wav", freq=220.0)
            entry = _stage(service, file)
            entry["role"] = "drums"
            result = service.import_single_stem(track["id"], entry)
            assert result["roles"] == ["drums"]
            assert result["percussion"] is False
            names = {v["name"] for v in service.list_stems(track["id"])["variants"]}
            assert "drums" in names
            assert "percussion" not in names
        finally:
            service.close()

    def test_same_single_file_is_a_cache_hit(self, tmp_path):
        service = _service(tmp_path)
        try:
            track = _ingest(service, stem_wav(tmp_path / "mix.wav", freq=200.0))
            file = stem_wav(tmp_path / "perc.wav", freq=550.0)
            first = service.import_single_stem(track["id"], _stage(service, file))
            second = service.import_single_stem(track["id"], _stage(service, file))
            assert second["cached"] is True
            assert second["stem_set_id"] == first["stem_set_id"]
            assert len([p for p in service.stem_dir.iterdir() if p.is_dir()]) == 1
        finally:
            service.close()

    def test_unknown_single_role_is_refused_before_publishing(self, tmp_path):
        from twobecomeone.studio import UserError
        service = _service(tmp_path)
        try:
            track = _ingest(service, stem_wav(tmp_path / "mix.wav", freq=200.0))
            entry = _stage(service, stem_wav(tmp_path / "x.wav", freq=300.0))
            entry["role"] = "horns"
            with pytest.raises(UserError, match="unknown stem role"):
                service.import_single_stem(track["id"], entry)
            assert not [p for p in service.stem_dir.iterdir() if p.is_dir()]
        finally:
            service.close()

    def test_single_http_route_lists_and_serves_audio(self, tmp_path):
        pytest.importorskip("fastapi")
        import httpx
        from twobecomeone.webapp import create_app

        app = create_app(tmp_path / "data")
        transport = httpx.ASGITransport(app=app)
        async def run():
            async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
                mix = stem_wav(tmp_path / "mix.wav", freq=200.0)
                with mix.open("rb") as handle:
                    track = (await client.post(
                        "/api/tracks", files={"file": ("mix.wav", handle, "audio/wav")}
                    )).json()
                perc = stem_wav(tmp_path / "perc.wav", freq=550.0)
                with perc.open("rb") as handle:
                    staged = await client.post(
                        "/api/stems/stage",
                        files={"file": ("perc.wav", handle, "audio/wav")},
                    )
                assert staged.status_code == 201, staged.text
                committed = await client.post(
                    f"/api/tracks/{track['id']}/stem-import/single",
                    json={
                        "role": "percussion",
                        "staging_key": staged.json()["staging_key"],
                        "original_name": "perc.wav",
                    },
                )
                assert committed.status_code == 201, committed.text
                assert committed.json()["percussion"] is True
                listing = (await client.get(f"/api/tracks/{track['id']}/stems")).json()
                perc_variant = next(v for v in listing["variants"] if v["name"] == "percussion")
                audio = await client.get(perc_variant["audio_url"])
                assert audio.status_code == 200
                assert audio.headers["content-type"].startswith("audio/")
                jobs = (await client.get("/api/jobs")).json()
                assert jobs.get("items", []) == []

        import asyncio
        asyncio.run(run())
