"""One isolated Codex CLI decision. No Studio tools or repository context."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading

from .producer_brain import ProducerUnavailable

_busy = threading.Lock()


def decide(prompt, schema):
    if not _busy.acquire(blocking=False):
        raise ProducerUnavailable("Astra is finishing another request. Try again shortly.")
    try:
        with tempfile.TemporaryDirectory(prefix="2b1-astra-") as folder:
            spec = Path(folder, "schema.json")
            answer = Path(folder, "answer.json")
            spec.write_text(json.dumps(schema), encoding="utf-8")
            args = ["codex", "exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check",
                    "--sandbox", "read-only", "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0",
                    "--output-schema", str(spec), "--output-last-message", str(answer)]
            for feature in ("shell_tool", "unified_exec", "apps", "hooks", "multi_agent"):
                args.extend(["--disable", feature])
            env = {k: os.environ[k] for k in ("PATH", "HOME", "CODEX_HOME", "LANG") if k in os.environ}
            subprocess.run([*args, "-"], input="You are Astra, a music producer. Use only the supplied "
                           "data. Never call tools or claim to have heard audio.\n" + prompt,
                           cwd=folder, env=env, text=True, check=True, timeout=90,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return answer.read_text(encoding="utf-8")
    except (OSError, subprocess.SubprocessError, UnicodeError) as exc:
        raise ProducerUnavailable("Astra did not return a decision. Check Codex CLI and its login.") from exc
    finally:
        _busy.release()
