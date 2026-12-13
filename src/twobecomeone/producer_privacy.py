"""Ticket 2E-2: the owner's lyrics privacy setting for the Producer.

Lyrics and timing, never audio, may go to the owner's chosen Producer model,
but only through an explicit setting with three values:

    off          timing only; lyric text is never sent (the default)
    local        lyric text only when the resolved model is local
                 (its name does not end in ``cloud``)
    local-cloud  lyric text to the resolved model, local or cloud, when it
                 passes the deny list (``producer_brain.resolve_model`` refuses
                 a denied model before any request is sent, so a denied model
                 never reaches this decision)

The setting is a small JSON file in the Studio data dir, written atomically.
An unreadable or invalid file means ``off`` and never fails a turn. The old
``TWOBECOMEONE_PRODUCER_HEARD_WORDS=1`` opt-in means ``local`` only while no
file has been saved; a saved value always wins.

:func:`words_allowed` is the ONE decision every route uses. Audio is never
part of it: this module stores and decides about lyric text alone.
"""

from __future__ import annotations

import json
import os
import tempfile
from collections.abc import Mapping
from pathlib import Path
from typing import Any

# The values the owner may choose, in the order the UI offers them.
LYRICS_CHOICES = ("off", "local", "local-cloud")
DEFAULT_LYRICS = "off"
SETTING_FILENAME = "producer_privacy.json"
ENV_HEARD_WORDS = "TWOBECOMEONE_PRODUCER_HEARD_WORDS"
# One small file; anything larger is not this setting and is treated as unreadable.
MAX_FILE_BYTES = 4096

# The reasons every Producer response may report. ``allowed`` and ``no-words``
# are the only two that describe a turn where the setting permitted words.
REASON_SETTING_OFF = "setting-off"
REASON_CLOUD_NOT_ALLOWED = "cloud-not-allowed"
REASON_ALLOWED = "allowed"
REASON_TOOL_ROUTE = "tool-route"
REASON_NO_WORDS = "no-words"


def _path(data_dir: Any) -> Path:
    return Path(data_dir) / SETTING_FILENAME


def _from_env(env: Mapping[str, str] | None) -> dict:
    source = os.environ if env is None else env
    if source.get(ENV_HEARD_WORDS) == "1":
        return {"lyrics": "local", "source": "env"}
    return {"lyrics": DEFAULT_LYRICS, "source": "default"}


def load(data_dir: Any = None, *, env: Mapping[str, str] | None = None) -> dict:
    """The owner's setting as ``{"lyrics": value, "source": ...}``.

    ``data_dir`` None means "no Studio dir is known": only the env fallback
    applies (that is what a direct ``converse``/``run`` call without a service
    gets). A file that is a symlink, unreadable, oversized or not this shape
    means ``off`` with source ``default``; the turn is never failed for it.
    """
    if data_dir is None:
        return _from_env(env)
    path = _path(data_dir)
    if not path.exists():
        return _from_env(env)
    try:
        if path.is_symlink():
            raise OSError("a symlink is not this setting")
        with path.open(encoding="utf-8") as handle:
            data = json.loads(handle.read(MAX_FILE_BYTES + 1))
    except (OSError, ValueError):
        return {"lyrics": DEFAULT_LYRICS, "source": "default"}
    value = data.get("lyrics") if isinstance(data, dict) else None
    if value not in LYRICS_CHOICES:
        return {"lyrics": DEFAULT_LYRICS, "source": "default"}
    return {"lyrics": value, "source": "saved"}


def save(data_dir: Any, value: str) -> dict:
    """Write the setting atomically, and return it as :func:`load` would."""
    if value not in LYRICS_CHOICES:
        raise ValueError("lyrics must be one of " + ", ".join(LYRICS_CHOICES))
    path = _path(data_dir)
    encoded = json.dumps({"lyrics": value}, allow_nan=False)
    tmp: Path | None = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            dir=path.parent, mode="w", encoding="utf-8", delete=False,
        ) as handle:
            tmp = Path(handle.name)
            handle.write(encoded)
        os.replace(tmp, path)
    except OSError:
        if tmp is not None:
            tmp.unlink(missing_ok=True)
        raise
    return {"lyrics": value, "source": "saved"}


def words_allowed(setting: Any, cfg: Mapping[str, Any]) -> tuple[bool, str]:
    """Whether lyric text may go to the resolved model, and why.

    The reason is ``setting-off``, ``cloud-not-allowed`` or ``allowed``. A
    cloud model is one whose name ends in ``cloud`` (``cfg["local"]`` is
    false). The deny list is not re-read here: ``resolve_model`` refuses a
    denied model before any route reaches this decision.
    """
    if setting not in LYRICS_CHOICES or setting == "off":
        return False, REASON_SETTING_OFF
    if setting == "local" and not bool(cfg.get("local")):
        return False, REASON_CLOUD_NOT_ALLOWED
    return True, REASON_ALLOWED


def score_words_reason(reason: str, score: Any) -> str:
    """The ``wordsReason`` for a score summary: allow-list reason plus reality.

    ``allowed`` becomes ``no-words`` when the sanitized score carried no
    phrase text; a refusal keeps its own reason.
    """
    if reason != REASON_ALLOWED:
        return reason
    has_words = (isinstance(score, dict)
                 and any(isinstance(item, dict) and isinstance(item.get("t"), str)
                         and bool(item["t"]) for item in score.get("phrases") or []))
    return REASON_ALLOWED if has_words else REASON_NO_WORDS
