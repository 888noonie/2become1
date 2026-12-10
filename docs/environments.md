# Python environments

The repository has one `uv.lock`, and three useful ways to install from it.
Pick the smallest one that does the job. All commands run from the checkout
or worktree root; `.venv` is created there.

| Environment | Command | Size (measured) | For |
| --- | --- | --- | --- |
| Engineering | `uv sync --frozen --extra web --extra dev` | about 190 MB, no PyTorch | `pytest`, `npm test` (several frontend tests call `.venv/bin/python`), the Studio server without Demucs |
| Production | `uv sync --frozen --extra web --extra dev --extra demucs` | several GB (PyTorch) | the owner's Studio with Demucs separation |
| Speech (future) | not defined yet | — | local speech-to-text and spoken replies; no dependency is added until it is chosen and measured |

The engineering size was measured on 2026-12-10: Python 3.13 from uv's own
interpreter store, `torch` absent.

## Rules

- `uv sync` removes any extra that the command does not name. Syncing the
  owner's checkout without `--extra demucs` uninstalls Demucs there. Use the
  engineering environment only in a worktree, or when Demucs is not needed.
- Frontend tests that reach Python run `.venv/bin/python` relative to the
  worktree root (for example `tests/frontend/chorus-fit-panel.test.js`) with
  `PYTHONPATH=<worktree>/src`. A worktree whose `.venv` is a symlink to a
  checkout that no longer has one fails those tests with `rank_fit failed`.
  That is a missing environment, not a regression.
- Without `--extra demucs`, `auto` separation falls back to ffmpeg
  center/sides, and an explicit `method="demucs"` fails closed. Tests that
  reach `JobEngine.close()` already monkeypatch `demucs_available` to false.
- Full `pytest` runs leave about 3 GB in `/tmp` (a 6.7 GB RAM disk here).
  Prefer targeted test files.

## Recovering a lost environment

1. `df -h /` (the engineering install needs well under 1 GB).
2. In the worktree: remove a dangling `.venv` symlink, then run the
   engineering command above.
3. Check: `.venv/bin/python -c "import twobecomeone, fastapi, pytest"` with
   `PYTHONPATH=src`, and `.venv/bin/python -c "import torch"` fails.
4. Link `node_modules` from a checkout that has it (`npm ci` otherwise), and
   copy the git-ignored `tests/fixtures/*.wav` from a worktree that has them,
   or four `bounce-artifact` tests fail with ENOENT.
5. Run the affected test files before and after the change on the same
   interpreter, so a baseline failure is not counted as a regression.
