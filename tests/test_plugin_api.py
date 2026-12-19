"""Unit tests for the credits plugin backend's scoping rules.

No store, no gateway: ``assemble`` is pure, so these pin the two things the
review cared about — the session scope and the explicit delegate lineage.
"""

from __future__ import annotations

import importlib.util
import time
from pathlib import Path
from types import SimpleNamespace

_SPEC = importlib.util.spec_from_file_location(
    "credits_plugin_api", Path(__file__).resolve().parents[1] / "dashboard" / "plugin_api.py"
)
assert _SPEC and _SPEC.loader
api = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(api)

SESSION = "20261219_101010_aaaaaa"
CHILD = "20261219_101020_bbbbbb"
OTHER = "20261219_090000_cccccc"


def _session(**over):
    base = dict(
        session_id=SESSION, title="A chat", model="deepseek/v4", started_at=1000.0,
        parent_session_id=None, api_call_count=0, input_tokens=0, output_tokens=0,
        cache_read_tokens=0, estimated_cost_usd=0, actual_cost_usd=0, cost_status="",
    )
    base.update(over)
    return SimpleNamespace(**base)


def _usage(session_id, model="deepseek/v4", calls=2, estimated=0.5, actual=0.0, provider="Morph"):
    return {
        "session_id": session_id, "model": model, "billing_provider": provider,
        "billing_base_url": "", "billing_mode": "", "task": "",
        "api_call_count": calls, "input_tokens": 1000, "output_tokens": 200,
        "cache_read_tokens": 500, "cache_write_tokens": 0, "reasoning_tokens": 0,
        "estimated_cost_usd": estimated, "actual_cost_usd": actual,
        "cost_status": "estimated" if actual <= 0 else "actual", "cost_source": "test",
    }


def test_only_the_requested_session_is_included():
    payload = api.assemble(_session(), [_usage(SESSION), _usage(OTHER)], set())

    assert [row["session"] for row in payload["rows"]] == [SESSION]
    assert payload["totals"]["calls"] == 2
    assert payload["delegated"]["sessions"] == 0


def test_explicit_delegate_children_roll_up():
    rows = [_usage(SESSION, calls=1, estimated=0.1), _usage(CHILD, calls=3, estimated=0.3)]
    payload = api.assemble(_session(), rows, {CHILD})

    assert payload["delegated"]["sessions"] == 1
    assert payload["totals"]["calls"] == 4
    assert payload["totals"]["delegated_calls"] == 3
    assert payload["totals"]["delegated_cost"] == 0.3
    assert next(row for row in payload["rows"] if row["session"] == CHILD)["sub"] is True


def test_actual_cost_beats_estimate():
    payload = api.assemble(_session(), [_usage(SESSION, estimated=0.9, actual=0.42)], set())
    row = payload["rows"][0]

    assert row["cost"] == 0.42
    assert row["est"] is False
    assert payload["totals"]["estimated"] is False


def test_zero_call_rows_are_dropped():
    payload = api.assemble(_session(), [_usage(SESSION, calls=0)], set())

    assert payload["rows"] == []


def test_session_aggregate_fallback_for_a_store_without_model_rows():
    session = _session(api_call_count=7, input_tokens=70, output_tokens=7, estimated_cost_usd=0.7)
    payload = api.assemble(session, [], set())

    assert payload["rows"][0]["calls"] == 7
    assert payload["rows"][0]["cost"] == 0.7
    assert payload["totals"]["calls"] == 7


def test_cache_is_keyed_by_profile_home_and_session():
    api._CACHE.clear()
    payload = {"rows": [], "at": 1}

    api._cache_put(("profile-a", SESSION), payload)

    assert api._cache_get(("profile-a", SESSION))["cached"] is True
    assert api._cache_get(("profile-b", SESSION)) is None
    assert api._cache_get(("profile-a", OTHER)) is None


def test_expired_cache_entry_is_dropped():
    api._CACHE.clear()
    api._CACHE[("profile-a", SESSION)] = (time.monotonic() - api.CACHE_TTL - 1, {"rows": []})

    assert api._cache_get(("profile-a", SESSION)) is None
    assert ("profile-a", SESSION) not in api._CACHE


def test_rows_that_differ_only_by_route_are_distinct():
    a = _usage(SESSION)
    b = dict(_usage(SESSION), billing_base_url="https://openrouter.ai/api/v1/", billing_mode="chat")
    payload = api.assemble(_session(), [a, b], set())

    assert len({row["key"] for row in payload["rows"]}) == 2


def test_capped_rows_are_reported_while_totals_keep_counting():
    rows = [_usage(SESSION, model=f"m{index}", calls=1) for index in range(api._MAX_ROWS + 5)]
    payload = api.assemble(_session(), rows, set())

    assert len(payload["rows"]) == api._MAX_ROWS
    assert payload["truncated"] == 5
    assert payload["totals"]["calls"] == api._MAX_ROWS + 5


def test_a_malformed_profile_never_becomes_a_path():
    import pytest

    try:
        import persistence_assembly  # noqa: F401
    except Exception:
        pytest.skip("hermes is not importable here")

    ambient = api._scope_for("")
    assert api._scope_for("../../etc").profile_dir == ambient.profile_dir
    assert api._scope_for("not a profile").profile_dir == ambient.profile_dir
    assert api._scope_for(ambient.name).profile_dir == ambient.profile_dir


def test_delegate_chain_rolls_up_grandchildren_only_through_delegate_edges():
    import pytest

    try:
        from persistence.conversation.sessions import SessionLineageKind as Kind
    except Exception:
        pytest.skip("hermes is not importable here")

    GRAND = "20261219_101030_dddddd"
    BRANCHED = "20261219_101040_eeeeee"
    records = {
        CHILD: SimpleNamespace(parent_session_id=SESSION, lineage_kind=Kind.DELEGATE),
        GRAND: SimpleNamespace(parent_session_id=CHILD, lineage_kind=Kind.DELEGATE),
        BRANCHED: SimpleNamespace(parent_session_id=SESSION, lineage_kind=Kind.BRANCH),
        OTHER: SimpleNamespace(parent_session_id=SESSION, lineage_kind=None),
    }
    store = SimpleNamespace(sessions=SimpleNamespace(get=lambda sid: records.get(sid)))

    delegated, truncated = api._delegated_children(store, SESSION, [CHILD, GRAND, BRANCHED, OTHER])

    assert delegated == {CHILD, GRAND}
    assert truncated is False


def test_delegate_candidates_are_bounded_and_say_so():
    import pytest

    try:
        from persistence.conversation.sessions import SessionLineageKind as Kind
    except Exception:
        pytest.skip("hermes is not importable here")

    record = SimpleNamespace(parent_session_id=SESSION, lineage_kind=Kind.DELEGATE)
    store = SimpleNamespace(sessions=SimpleNamespace(get=lambda sid: record))
    candidates = [f"20261219_1010{index:02d}_aaaaaa" for index in range(api.MAX_CHILD_CANDIDATES + 3)]

    delegated, truncated = api._delegated_children(store, SESSION, candidates)

    assert truncated is True
    assert len(delegated) == api.MAX_CHILD_CANDIDATES
