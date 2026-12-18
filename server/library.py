"""Reading queue / saved articles persistence for pagevoice.

Allows saving pages from the Brave extension ("Send to Phone / Queue"),
from the iPhone / Travellers Hub mobile web reader, or via iOS Share Sheet,
and keeps reading position (`current_index`, `voice`, `speed`) synced across
desktop and mobile devices.

Layout on disk (under PAGEVOICE_DATA, default ~/.pagevoice):
  library/
    index.json          # metadata list (fast listing)
    <item_id>.json      # full item payload including paragraphs
"""
from __future__ import annotations

import json
import os
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DATA_DIR = Path(os.environ.get("PAGEVOICE_DATA", Path.home() / ".pagevoice"))
LIB_DIR = DATA_DIR / "library"
INDEX_PATH = LIB_DIR / "index.json"
MAX_ITEMS = 80

_lock = threading.Lock()


def _ensure() -> None:
    LIB_DIR.mkdir(parents=True, exist_ok=True)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _load_index() -> list[dict[str, Any]]:
    _ensure()
    if INDEX_PATH.exists():
        try:
            data = json.loads(INDEX_PATH.read_text())
            if isinstance(data, list):
                return data
        except Exception:
            pass
    return []


def _save_index(items: list[dict[str, Any]]) -> None:
    _ensure()
    INDEX_PATH.write_text(json.dumps(items, indent=2))


def _item_path(item_id: str) -> Path:
    safe = "".join(c for c in item_id if c.isalnum() or c in ("-", "_"))[:48]
    return LIB_DIR / f"{safe}.json"


def _summary(item: dict[str, Any]) -> dict[str, Any]:
    paras = item.get("paragraphs") or []
    idx = max(0, min(int(item.get("current_index", 0)), max(0, len(paras) - 1)))
    preview = paras[idx][:160] if paras else ""
    return {
        "id": item["id"],
        "title": item.get("title") or "Untitled",
        "url": item.get("url") or "",
        "source": item.get("source") or "web",
        "paragraph_count": len(paras),
        "current_index": idx,
        "voice": item.get("voice") or "",
        "speed": float(item.get("speed") or 1.0),
        "preview": preview,
        "created_at": item.get("created_at") or _now_iso(),
        "updated_at": item.get("updated_at") or _now_iso(),
    }


def list_items(limit: int = 50) -> list[dict[str, Any]]:
    with _lock:
        items = _load_index()
        items.sort(key=lambda x: x.get("updated_at", ""), reverse=True)
        return items[:limit]


def get_item(item_id: str) -> dict[str, Any] | None:
    with _lock:
        p = _item_path(item_id)
        if not p.exists():
            return None
        try:
            return json.loads(p.read_text())
        except Exception:
            return None


def save_item(
    title: str,
    paragraphs: list[str],
    url: str = "",
    current_index: int = 0,
    voice: str = "",
    speed: float = 1.0,
    source: str = "web",
) -> dict[str, Any]:
    clean_paras = [str(p).strip() for p in paragraphs if str(p).strip()]
    if not clean_paras:
        raise ValueError("paragraphs cannot be empty")

    now = _now_iso()
    clean_url = (url or "").strip()

    with _lock:
        index = _load_index()
        # Deduplicate by non-empty URL so re-saving updates position + paragraphs cleanly
        existing_id = None
        if clean_url:
            for entry in index:
                if entry.get("url") == clean_url:
                    existing_id = entry["id"]
                    break

        item_id = existing_id or f"pv_{uuid.uuid4().hex[:10]}"
        created_at = now
        if existing_id:
            prev = _item_path(existing_id)
            if prev.exists():
                try:
                    created_at = json.loads(prev.read_text()).get("created_at", now)
                except Exception:
                    pass

        clamped_idx = max(0, min(int(current_index), len(clean_paras) - 1))
        full_item: dict[str, Any] = {
            "id": item_id,
            "title": (title or "Untitled").strip()[:200],
            "url": clean_url,
            "source": source,
            "paragraphs": clean_paras,
            "current_index": clamped_idx,
            "voice": voice,
            "speed": float(speed or 1.0),
            "created_at": created_at,
            "updated_at": now,
        }
        _item_path(item_id).write_text(json.dumps(full_item, indent=2))

        summary = _summary(full_item)
        index = [x for x in index if x.get("id") != item_id]
        index.insert(0, summary)

        # Cap library size by pruning oldest items
        if len(index) > MAX_ITEMS:
            for stale in index[MAX_ITEMS:]:
                _item_path(stale["id"]).unlink(missing_ok=True)
            index = index[:MAX_ITEMS]

        _save_index(index)
        return full_item


def update_progress(
    item_id: str,
    current_index: int | None = None,
    voice: str | None = None,
    speed: float | None = None,
) -> dict[str, Any] | None:
    with _lock:
        p = _item_path(item_id)
        if not p.exists():
            return None
        item = json.loads(p.read_text())
        paras = item.get("paragraphs") or []
        if current_index is not None and paras:
            item["current_index"] = max(0, min(int(current_index), len(paras) - 1))
        if voice is not None:
            item["voice"] = voice
        if speed is not None:
            item["speed"] = float(speed)
        item["updated_at"] = _now_iso()
        p.write_text(json.dumps(item, indent=2))

        summary = _summary(item)
        index = [x for x in _load_index() if x.get("id") != item_id]
        index.insert(0, summary)
        _save_index(index)
        return summary


def delete_item(item_id: str) -> bool:
    with _lock:
        index = _load_index()
        new_index = [x for x in index if x.get("id") != item_id]
        p = _item_path(item_id)
        existed = p.exists() or len(new_index) != len(index)
        p.unlink(missing_ok=True)
        if existed:
            _save_index(new_index)
        return existed
