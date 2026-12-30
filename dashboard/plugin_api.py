"""Credits plugin backend, mounted at ``/api/plugins/credits/``.

Serve the focused chat's spend from Hermes' own accounting — never by reading
credentials or parsing log files:

* ``GET /usage?session_id=<durable id>&profile=<owner profile>`` reads that
  profile's conversation store through ``open_persistence_reader`` and returns
  the ``insight_model_usage`` rows of exactly that session, plus the rows of its
  *explicitly declared* delegate descendants (a chain of ``lineage_kind ==
  DELEGATE`` edges). Nothing is attributed by time bracket, and no session is
  borrowed to run anything under.

The account balance and key quota are NOT read here: the desktop half calls the
gateway's own ``session.account_usage`` RPC, which resolves the session's route
in the owning profile's scope. This router therefore holds no provider
credentials, opens no sockets, and reads no ``.env``.

Results are memoised per ``(profile home, session id)`` for ``CACHE_TTL``
seconds. The cache is process-local, bounded, guarded by a lock (the route runs
in a threadpool), and never shared between sessions; the desktop half scopes its
own storage the same way.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from typing import Any, Optional

from fastapi import APIRouter, Query

router = APIRouter()

# Below the renderer's 15 s poll, so a poll tick actually re-reads the store.
CACHE_TTL = 10.0
CACHE_MAX = 64
MAX_CHILD_CANDIDATES = 500
# A delegate chain is a chat → subagent → (maybe) its own subagent. Bounded so a
# corrupt lineage cannot walk forever.
MAX_LINEAGE_DEPTH = 8
# How long a read waits for a store another connection holds before giving up.
READ_PATIENCE_S = 2.0
_PROFILE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_MAX_ROWS = 200

_CACHE: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}
_LOCK = threading.Lock()


def _cache_get(key: tuple[str, str]) -> Optional[dict[str, Any]]:
    with _LOCK:
        hit = _CACHE.get(key)

        if not hit:
            return None

        at, payload = hit

        if time.monotonic() - at > CACHE_TTL:
            _CACHE.pop(key, None)
            return None

        return {**payload, "cached": True}


def _cache_put(key: tuple[str, str], payload: dict[str, Any]) -> None:
    with _LOCK:
        _CACHE[key] = (time.monotonic(), payload)

        overflow = len(_CACHE) - CACHE_MAX

        if overflow > 0:
            for stale in sorted(_CACHE, key=lambda item: _CACHE[item][0])[:overflow]:
                _CACHE.pop(stale, None)


def _number(value: Any) -> float:
    try:
        return float(value or 0.0)
    except (TypeError, ValueError):
        return 0.0


def _row(session_id: str, raw: dict[str, Any], *, delegated: bool) -> Optional[dict[str, Any]]:
    """One usage row in the shape the pane renders, or None for a row with no calls."""
    calls = int(_number(raw.get("api_call_count")))

    if calls <= 0:
        return None

    tokens_in = int(_number(raw.get("input_tokens")))
    tokens_out = int(_number(raw.get("output_tokens")))
    cache_read = int(_number(raw.get("cache_read_tokens")))
    estimated = _number(raw.get("estimated_cost_usd"))
    actual = _number(raw.get("actual_cost_usd"))
    # Billed beats estimated, the same precedence the store's own readers use.
    cost = actual if actual > 0 else estimated
    percent = round(min(100.0, cache_read / tokens_in * 100)) if tokens_in > 0 else None
    item = {
        # Every column the row is keyed by: two rows that differ only in base URL
        # or billing mode are distinct rows, and the renderer keys React children
        # on this string.
        "key": "|".join(
            str(raw.get(part) or "")
            for part in ("model", "billing_provider", "billing_base_url", "billing_mode", "task")
        ),
        "session": session_id,
        "model": str(raw.get("model") or "unknown"),
        "provider": str(raw.get("billing_provider") or ""),
        "task": str(raw.get("task") or ""),
        "calls": calls,
        "in": tokens_in,
        "out": tokens_out,
        "cache_read": cache_read,
        "cache_pct": percent,
        "cost": round(cost, 6) if cost > 0 else None,
        "est": bool(cost > 0 and actual <= 0),
        "cost_status": str(raw.get("cost_status") or ""),
    }

    if delegated:
        item["sub"] = True

    return item


def _totals(rows: list[dict[str, Any]]) -> dict[str, Any]:
    priced = [row for row in rows if isinstance(row.get("cost"), (int, float))]
    sub = [row for row in priced if row.get("sub")]
    return {
        "calls": sum(row["calls"] for row in rows),
        "cost": round(sum(row["cost"] for row in priced), 6),
        "estimated": any(row.get("est") for row in priced),
        "unpriced": sum(1 for row in rows if not isinstance(row.get("cost"), (int, float))),
        "delegated_calls": sum(row["calls"] for row in sub),
        "delegated_cost": round(sum(row["cost"] for row in sub), 6),
    }


def assemble(session: Any, usage_rows: list[dict[str, Any]], delegated_ids: set[str],
             *, delegated_truncated: bool = False) -> dict[str, Any]:
    """Build the pane payload for *session* from its usage rows.

    Pure on purpose: the route handler does the store reads, this function does
    the scoping, so the tests can pin both without a database.
    """
    want = str(getattr(session, "session_id", "") or "")
    rows: list[dict[str, Any]] = []

    for raw in usage_rows:
        sid = str(raw.get("session_id") or "")

        if sid != want and sid not in delegated_ids:
            continue

        item = _row(sid, raw, delegated=sid in delegated_ids)

        if item:
            rows.append(item)

    if not rows and want:
        # A store from before per-model rows: the session row still carries the
        # aggregate, so the pane falls back to that instead of showing nothing.
        aggregate = {
            "model": getattr(session, "model", "") or "",
            "billing_provider": getattr(session, "billing_provider", "") or "",
            "task": "",
            "api_call_count": getattr(session, "api_call_count", 0) or 0,
            "input_tokens": getattr(session, "input_tokens", 0) or 0,
            "output_tokens": getattr(session, "output_tokens", 0) or 0,
            "cache_read_tokens": getattr(session, "cache_read_tokens", 0) or 0,
            "estimated_cost_usd": getattr(session, "estimated_cost_usd", 0) or 0,
            "actual_cost_usd": getattr(session, "actual_cost_usd", 0) or 0,
            "cost_status": getattr(session, "cost_status", "") or "",
        }
        item = _row(want, aggregate, delegated=False)

        if item:
            rows.append(item)

    rows.sort(key=lambda row: (row["cost"] is None, -(row["cost"] or 0)))

    return {
        "session": {
            "id": want,
            "title": str(getattr(session, "title", "") or ""),
            "model": str(getattr(session, "model", "") or ""),
            "started_at": float(getattr(session, "started_at", 0) or 0),
            "parent": str(getattr(session, "parent_session_id", "") or ""),
        },
        "rows": rows[:_MAX_ROWS],
        # Totals cover EVERY matched row, so the pane can say what it is not showing.
        "truncated": max(0, len(rows) - _MAX_ROWS),
        "totals": _totals(rows),
        "delegated": {
            "sessions": len(delegated_ids),
            "rows": sum(1 for row in rows if row.get("sub")),
            "truncated": delegated_truncated,
        },
        "at": int(time.time() * 1000),
        "cached": False,
        "error": "",
    }


def _delegated_children(store: Any, session_id: str,
                        candidate_ids: list[str]) -> tuple[set[str], bool]:
    """Ids among *candidate_ids* that descend from *session_id* through delegate edges.

    A row counts only when every link from it up to ``session_id`` is
    ``lineage_kind == DELEGATE``: a branch, a reset or a compression
    continuation is a different conversation, not this chat's delegated work.
    Walking upward from the candidates the usage read already returned keeps one
    store read per unique ancestor, and it catches a subagent's own subagents.
    There is no time bracket to get wrong.
    """
    from persistence.conversation.sessions import SessionLineageKind

    candidates = [str(cid) for cid in candidate_ids if cid and cid != session_id]
    truncated = len(candidates) > MAX_CHILD_CANDIDATES
    records: dict[str, Any] = {}
    children: set[str] = set()

    def record(sid: str) -> Any:
        if sid not in records:
            try:
                records[sid] = store.sessions.get(sid)
            except Exception:
                records[sid] = None
        return records[sid]

    for candidate in candidates[:MAX_CHILD_CANDIDATES]:
        current = candidate

        for _ in range(MAX_LINEAGE_DEPTH):
            row = record(current)

            if row is None:
                break

            parent = str(getattr(row, "parent_session_id", "") or "")

            if not parent:
                break

            if getattr(row, "lineage_kind", None) is not SessionLineageKind.DELEGATE:
                break

            if parent == session_id:
                children.add(candidate)
                break

            current = parent

    return children, truncated


def _scope_for(profile: str):
    """The store scope this read names.

    Ambient by default, so a desktop bound to one profile keeps reading it; a
    chat owned by a *different* profile switches scope only when the renderer
    names it and the name is a plain profile name. An unnamed or malformed value
    is ignored rather than trusted into a path.
    """
    from persistence_assembly import profile_scope

    ambient = profile_scope()
    wanted = (profile or "").strip()

    if not wanted or wanted == ambient.name or not _PROFILE_RE.match(wanted):
        return ambient

    return profile_scope(wanted)


@router.get("/usage")
def usage(
    session_id: str = Query("", description="Durable (stored) id of the chat to read"),
    profile: str = Query("", description="Owner profile of that chat, when it is not this process's"),
) -> dict[str, Any]:
    """Spend and token counters for one chat, from Hermes' conversation store."""
    wanted = str(session_id or "").strip()

    if not wanted:
        return {"error": "no session id", "rows": [], "totals": _totals([]), "at": int(time.time() * 1000)}

    try:
        from persistence_assembly import open_persistence_reader

        scope = _scope_for(profile)
        key = (str(scope.profile_dir), wanted)
        cached = _cache_get(key)

        if cached is not None:
            return cached

        with open_persistence_reader(scope.profile_dir, patience_s=READ_PATIENCE_S) as store:
            store.ready()
            session = store.sessions.get(wanted)

            if session is None:
                return {"error": f"unknown session {wanted}", "rows": [], "totals": _totals([]),
                        "at": int(time.time() * 1000)}

            started = float(getattr(session, "started_at", 0) or 0)
            rows = store.usage_analytics.insight_model_usage(started_since=max(0.0, started - 1.0))
            candidates = list(dict.fromkeys(str(row.get("session_id") or "") for row in rows))
            delegated, delegated_truncated = _delegated_children(store, wanted, candidates)
            payload = assemble(session, rows, delegated, delegated_truncated=delegated_truncated)
    except Exception:  # fail open: the pane stays usable instead of breaking
        logging.getLogger(__name__).exception("credits: session spend read failed")
        return {"error": "could not read session usage", "rows": [], "totals": _totals([]),
                "at": int(time.time() * 1000)}

    _cache_put(key, payload)
    return payload
