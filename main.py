#!/usr/bin/env python3
"""make.fun deliverable entry point for predicted-stocks-week-01.

Copies the bind receipt PREDICTED.json (issued by the predicted.gg bind
flow, committed to the public repo root) into /output/PREDICTED.json.

This file does no trading and no network calls. The live bot is bot.mjs,
run separately during NYSE sessions. Stdlib only.
"""
import json
import os
import shutil
import sys
from pathlib import Path


def main() -> int:
    here = Path(__file__).resolve().parent
    bot_dir = Path(os.environ.get("MAKEFUN_BOT_DIR", str(here)))
    src = bot_dir / "PREDICTED.json"
    out_dir = Path(os.environ.get("MAKEFUN_OUTPUT_DIR", os.environ.get("OUTPUT_DIR", "/output")))
    dst = out_dir / "PREDICTED.json"

    if not src.exists():
        print(
            "ERROR: PREDICTED.json not found next to main.py. "
            "Commit the real bind receipt issued by predicted.gg first "
            "(see README.md). PREDICTED.example.json is only a template.",
            file=sys.stderr,
        )
        return 1

    raw = src.read_text(encoding="utf-8")
    try:
        receipt = json.loads(raw)
    except json.JSONDecodeError as exc:
        print(f"ERROR: PREDICTED.json is not valid JSON: {exc}", file=sys.stderr)
        return 1

    if "REPLACE_ME" in raw:
        print(
            "ERROR: PREDICTED.json still contains REPLACE_ME placeholders. "
            "Use the exact receipt from the bind flow; do not hand-invent fields.",
            file=sys.stderr,
        )
        return 1

    if not isinstance(receipt, dict) or not receipt:
        print("ERROR: PREDICTED.json must be a non-empty JSON object.", file=sys.stderr)
        return 1

    out_dir.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dst)
    print(f"Copied bind receipt -> {dst} ({dst.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
