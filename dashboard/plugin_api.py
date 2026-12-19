"""Credits plugin backend, mounted at ``/api/plugins/credits/``.

Serve the focused chat's spend from Hermes' own accounting — never by reading
credentials or parsing log files:

* ``GET /usage?session_id=<durable id>`` reads the profile's conversation store
  through ``open_persistence_reader`` and returns the ``session_model_usage``
  rows of exactly that session, plus the rows of its *explicitly declared*
  delegate children (``lineage_kind == DELEGATE``). Nothing is attributed by
  time bracket, and no session is borrowed to run anything under.

The account balance and key quota are NOT read here: the desktop half calls the
gateway's own ``session.account_usage`` RPC, which resolves the session's route
in the owning profile's scope. This router therefore holds no provider
credentials, opens no sockets, and reads no ``.env``.

Results are memoised per ``(profile home, session id)`` for ``CACHE_TTL``
seconds. The cache is process-local, bounded, and never shared between
sessions; the desktop half scopes its own storage the same way.
"""

from __future__ import annotations

import time
from typing import Any, Optional

from fastapi import APIRouter, Query

router = APIRouter()

CACHE_TTL = 20.0
CACHE_MAX = 64
MAX_CHILD_CANDIDATES = 500
_MAX_ROWS = 200

_CACHE: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}


def _cache_get(key: tuple[str, str]) -> Optional[dict[str, Any]]:
    hit = _CACHE.get(key)

    if not hit:
        return None

    at, payload = hit

    if time.monotonic() - at > CACHE_TTL:
        _CACHE.pop(key, None)
        return None

    return {**payload, "cached": True}


def _cache_put(key: tuple[str, str], payload: dict[str, Any]) -> None:
    _CACHE[key] = (time.monotonic(), payload)

    if len(_CACHE) > CACHE_MAX:
        for stale in sorted(_CACHE, key=lambda item: _CACHE[item][0])[: len(_CACHE) - CACHE_MAX]:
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
        "key": "|".join(str(raw.get(part) or "") for part in ("model", "billing_provider", "task")),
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


def assemble(session: Any, usage_rows: list[dict[str, Any]], delegated_ids: set[str]) -> dict[str, Any]:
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
        "totals": _totals(rows),
        "delegated": {
            "sessions": len(delegated_ids),
            "rows": sum(1 for row in rows if row.get("sub")),
        },
        "at": int(time.time() * 1000),
        "cached": False,
        "error": "",
    }


def _delegated_children(store: Any, session_id: str, candidate_ids: list[str]) -> set[str]:
    """Ids of *session_id*'s explicit delegate children, from the store's own lineage.

    Only ``lineage_kind == DELEGATE`` rows count: a branch, a reset or a
    compression continuation is a different conversation, not this chat's
    delegated work. There is no time bracket to get wrong.
    """
    from persistence.conversation.sessions import SessionLineageKind

    children: set[str] = set()

    for candidate in candidate_ids[:MAX_CHILD_CANDIDATES]:
        if not candidate or candidate == session_id:
            continue

        try:
            record = store.sessions.get(candidate)
        except Exception:
            continue

        if record is None:
            continue

        if str(getattr(record, "parent_session_id", "") or "") != session_id:
            continue

        if getattr(record, "lineage_kind", None) is SessionLineageKind.DELEGATE:
            children.add(candidate)

    return children


@router.get("/usage")
def usage(session_id: str = Query("", description="Durable (stored) id of the chat to read")) -> dict[str, Any]:
    """Spend and token counters for one chat, from Hermes' conversation store."""
    wanted = str(session_id or "").strip()

    if not wanted:
        return {"error": "no session id", "rows": [], "totals": _totals([]), "at": int(time.time() * 1000)}

    try:
        from persistence_assembly import open_persistence_reader, profile_scope

        scope = profile_scope()
        key = (str(scope.profile_dir), wanted)
        cached = _cache_get(key)

        if cached is not None:
            return cached

        with open_persistence_reader(scope.profile_dir) as store:
            store.ready()
            session = store.sessions.get(wanted)

            if session is None:
                return {"error": f"unknown session {wanted}", "rows": [], "totals": _totals([]),
                        "at": int(time.time() * 1000)}

            started = float(getattr(session, "started_at", 0) or 0)
            rows = store.usage_analytics.insight_model_usage(started_since=max(0.0, started - 1.0))
            candidates = list(dict.fromkeys(str(row.get("session_id") or "") for row in rows))
            delegated = _delegated_children(store, wanted, candidates)
            payload = assemble(session, rows, delegated)
    except Exception as exc:  # fail open: the pane says why instead of breaking
        return {"error": f"{type(exc).__name__}: {exc}"[:240], "rows": [], "totals": _totals([]),
                "at": int(time.time() * 1000)}

    _cache_put(key, payload)
    return payload
