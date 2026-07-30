#!/usr/bin/env python3
"""Warm Parakeet worker for AJ Draw.

This script intentionally runs inside the isolated Parakeet environment that
Transcribe Anything manages. Requests and responses are newline-delimited JSON
on stdio so Electron never exposes a shell or filesystem path to the renderer.
"""

from __future__ import annotations

import json
import sys
from typing import Any

from parakeet_mlx import from_pretrained


def emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def main() -> int:
    try:
        model = from_pretrained("mlx-community/parakeet-tdt-0.6b-v2")
    except Exception as error:  # pragma: no cover - surfaced to Electron
        emit({"type": "fatal", "error": str(error)})
        return 1

    emit({"type": "ready"})
    for raw_line in sys.stdin:
        request: Any = None
        try:
            request = json.loads(raw_line)
            request_id = str(request["id"])
            wav_path = str(request["wavPath"])
            result = model.transcribe(
                wav_path,
                chunk_duration=30.0,
                overlap_duration=0.0,
            )
            emit({"type": "result", "id": request_id, "text": result.text.strip()})
        except Exception as error:  # keep the warm worker available after one bad utterance
            emit({
                "type": "error",
                "id": str(request.get("id", "")) if isinstance(request, dict) else "",
                "error": str(error),
            })
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
