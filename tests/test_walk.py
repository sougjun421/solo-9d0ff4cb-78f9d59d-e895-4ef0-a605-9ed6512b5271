"""Tests for the atomic one-shot walk (``Store.walk_order``).

Covers the three regressions called out for this delivery:

1. needs must be recomputed from *actual* holdings, not stale page figures
   (another tab's acquisition changes free capacity between click and write);
2. a sample reload bumps an epoch and must stop a stale walk before it can
   finish same-id builds of the new sample;
3. each build's top-up and finish is one atomic write inside one
   transaction, so any failure leaves every original holding untouched.
"""

from __future__ import annotations

import threading

import pytest

from build_pool.app import create_app
from build_pool.store import PoolError, Store


@pytest.fixture()
def store(tmp_path):
    return Store(tmp_path / "pool.sqlite3")


def running(state):
    return [b for b in state["builds"] if b["status"] == "running"]


def click_snapshot(state):
    """What the browser captures when the walk button is clicked."""
    return state["epoch"], [b["id"] for b in state["builds"] if b["status"] == "running"]


def test_walk_completes_every_listed_build_and_releases_all(store):
    state = store.seed_sample()
    epoch, ids = click_snapshot(state)
    assert ids == [1, 2, 3]
    new_state, report = store.walk_order(epoch, ids)
    assert report["aborted"] is False
    assert [c["id"] for c in report["completed"]] == [1, 2, 3]
    assert report["skipped"] == []
    assert running(new_state) == []
    assert new_state["used"] == {"slots": 0, "licenses": 0}
    # Every build is marked finished with zero holdings.
    for b in new_state["builds"]:
        assert b["status"] == "finished"
        assert b["alloc_slots"] == 0 and b["alloc_licenses"] == 0
    # The report names exactly what was topped up and returned.
    dsp = next(c for c in report["completed"] if c["id"] == 1)
    assert (dsp["topped_up_slots"], dsp["topped_up_licenses"]) == (2, 2)
    assert (dsp["returned_slots"], dsp["returned_licenses"]) == (4, 3)


def test_walk_uses_actual_holdings_not_stale_figures(store):
    """Another tab acquires resources between page render and the walk.

    The walk must recompute needs from current allocations and still finish
    every build atomically, rather than applying the stale rendered needs.
    """
    state = store.seed_sample()
    epoch, ids = click_snapshot(state)
    dsp = next(b for b in state["builds"] if b["name"] == "fpga-dsp-core")
    # Stale page would think dsp still needs 2/2; it now needs only 1/1.
    store.acquire(dsp["id"], 1, 1)
    mid = store.snapshot()
    assert mid["epoch"] == epoch  # ordinary mutations do not bump the epoch

    new_state, report = store.walk_order(epoch, ids)
    dsp_done = next(c for c in report["completed"] if c["id"] == dsp["id"])
    assert (dsp_done["topped_up_slots"], dsp_done["topped_up_licenses"]) == (1, 1)
    assert (dsp_done["returned_slots"], dsp_done["returned_licenses"]) == (4, 3)
    assert new_state["used"] == {"slots": 0, "licenses": 0}
    assert running(new_state) == []


def test_walk_only_touches_builds_in_the_click_time_list(store):
    """A build started after the click must not be finished by the old walk."""
    state = store.seed_sample()
    epoch, ids = click_snapshot(state)
    later = store.start_build("fpga-latecomer", 1, 1)
    late = next(b for b in later["builds"] if b["name"] == "fpga-latecomer")

    new_state, report = store.walk_order(epoch, ids)
    assert [c["id"] for c in report["completed"]] == ids
    late_row = next(b for b in new_state["builds"] if b["id"] == late["id"])
    assert late_row["status"] == "running"
    assert late_row["alloc_slots"] == 0 and late_row["alloc_licenses"] == 0


def test_walk_aborts_after_reset_and_keeps_new_sample_intact(store):
    state = store.seed_sample()
    stale_epoch, stale_ids = click_snapshot(state)
    # Reload the sample: ids restart at 1 but the epoch moves on.
    fresh = store.seed_sample()
    assert fresh["epoch"] == stale_epoch + 1
    assert [b["id"] for b in running(fresh)] == stale_ids

    before = store.snapshot()
    with pytest.raises(PoolError) as excinfo:
        store.walk_order(stale_epoch, stale_ids)
    assert "重载" in excinfo.value.message or "版本" in excinfo.value.message

    after = store.snapshot()
    # The new sample is byte-for-byte unchanged.
    assert after["epoch"] == before["epoch"]
    assert after["builds"] == before["builds"]
    assert after["used"] == before["used"]
    assert after["capacity"] == before["capacity"]
    # The abort is audited but nothing else was written.
    assert after["history"][0]["accepted"] is False
    assert after["history"][0]["kind"] == "walk"


def test_walk_skips_builds_finished_elsewhere_without_touching_them(store):
    state = store.seed_sample()
    epoch, ids = click_snapshot(state)
    # Another tab finishes build #2 before the walk transaction runs.
    store.finish(2)
    new_state, report = store.walk_order(epoch, ids)
    assert [c["id"] for c in report["completed"]] == [1, 3]
    assert len(report["skipped"]) == 1
    assert report["skipped"][0]["id"] == 2
    assert running(new_state) == []
    assert new_state["used"] == {"slots": 0, "licenses": 0}


def test_walk_rolls_back_everything_when_a_write_fails(store):
    """If a build's top-up+finish write fails, the whole transaction rolls
    back and every build keeps its original holdings."""
    import sqlite3
    from unittest import mock

    state = store.seed_sample()
    epoch, ids = click_snapshot(state)
    before = store.snapshot()

    class FlakyConnection:
        def __init__(self, real):
            self._real = real
            self.updates = 0

        def execute(self, sql, *params):
            if sql.lstrip().startswith("UPDATE builds"):
                self.updates += 1
                if self.updates == 2:
                    raise sqlite3.OperationalError("simulated write failure")
            return self._real.execute(sql, *params)

        def __getattr__(self, name):
            return getattr(self._real, name)

        def __setattr__(self, name, value):
            if name in ("_real", "updates"):
                object.__setattr__(self, name, value)
            else:
                setattr(self._real, name, value)

    real_connect = sqlite3.connect

    def flaky_connect(*args, **kwargs):
        return FlakyConnection(real_connect(*args, **kwargs))

    with mock.patch.object(sqlite3, "connect", flaky_connect):
        with pytest.raises(sqlite3.Error):
            store.walk_order(epoch, ids)

    after = store.snapshot()
    assert after["builds"] == before["builds"]
    assert after["used"] == before["used"]
    assert after["capacity"] == before["capacity"]
    assert all(b["status"] == "running" for b in running(after))
    # A retry on the healthy store then succeeds and releases everything.
    new_state, report = store.walk_order(epoch, ids)
    assert len(report["completed"]) == 3
    assert new_state["used"] == {"slots": 0, "licenses": 0}


def test_walk_validates_arguments(store):
    state = store.seed_sample()
    epoch, ids = click_snapshot(state)
    for bad_epoch, bad_ids in (
        (epoch, []),
        (epoch, None),
        ("1", ids),
        (epoch, [1, 1]),
        (epoch, ["1"]),
    ):
        with pytest.raises(PoolError):
            store.walk_order(bad_epoch, bad_ids)


def test_walk_unknown_build_aborts_without_change(store):
    state = store.seed_sample()
    epoch, _ = click_snapshot(state)
    before = store.snapshot()
    with pytest.raises(PoolError):
        store.walk_order(epoch, [9999])
    after = store.snapshot()
    assert after["builds"] == before["builds"]
    assert after["used"] == before["used"]


def test_epoch_bumps_only_on_sample_reload(store):
    state = store.seed_sample()
    start_epoch = state["epoch"]
    bid = state["builds"][0]["id"]
    assert store.acquire(bid, 1, 0)["epoch"] == start_epoch
    assert store.shrink(7, 5)["epoch"] == start_epoch
    assert store.finish(bid)["epoch"] == start_epoch
    assert store.seed_sample()["epoch"] == start_epoch + 1


def test_fresh_database_auto_seed_starts_at_epoch_one(tmp_path):
    db = tmp_path / "fresh.sqlite3"
    fresh_store = Store(db)
    assert fresh_store.seed_if_empty() is True
    assert fresh_store.snapshot()["epoch"] == 1
    # An explicit reload then moves to generation 2.
    assert fresh_store.seed_sample()["epoch"] == 2


def test_legacy_database_without_epoch_column_is_migrated(tmp_path):
    import sqlite3

    db = tmp_path / "legacy.sqlite3"
    # Hand-build a database in the pre-epoch schema.
    conn = sqlite3.connect(db)
    conn.execute(
        "CREATE TABLE pool (id INTEGER PRIMARY KEY CHECK (id = 1), "
        "slots INTEGER NOT NULL, licenses INTEGER NOT NULL)"
    )
    conn.execute("INSERT INTO pool VALUES (1, 8, 6)")
    conn.execute(
        "CREATE TABLE builds (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, "
        "peak_slots INTEGER, peak_licenses INTEGER, alloc_slots INTEGER DEFAULT 0, "
        "alloc_licenses INTEGER DEFAULT 0, status TEXT DEFAULT 'running', "
        "created_at TEXT, finished_at TEXT)"
    )
    conn.execute(
        "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, "
        "kind TEXT, message TEXT, accepted INTEGER, order_json TEXT)"
    )
    conn.execute(
        "INSERT INTO builds (name, peak_slots, peak_licenses, alloc_slots, "
        "alloc_licenses, status, created_at) VALUES "
        "('legacy-a', 2, 2, 1, 1, 'running', '2026-01-01T00:00:00+00:00')"
    )
    conn.commit()
    conn.close()

    store = Store(db)
    state = store.snapshot()
    assert state["epoch"] == 1
    new_state, report = store.walk_order(
        state["epoch"], [b["id"] for b in state["builds"] if b["status"] == "running"]
    )
    assert len(report["completed"]) == 1
    assert new_state["used"] == {"slots": 0, "licenses": 0}


# ------------------------------------------------------------- concurrency


def test_walk_racing_reset_exactly_one_side_wins(tmp_path):
    """Walk and reset over one database: either the walk finishes the old
    sample or the reset wins first and the walk aborts, never both applied.
    """
    db = str(tmp_path / "race.sqlite3")
    app_a = create_app({"DATABASE": db, "TESTING": True})
    app_b = create_app({"DATABASE": db, "TESTING": True})
    store = Store(db)
    state = store.seed_sample()
    epoch = state["epoch"]
    ids = [b["id"] for b in state["builds"] if b["status"] == "running"]

    results = {}

    def do_walk():
        with app_a.test_client() as c:
            r = c.post("/api/walk", json={"epoch": epoch, "build_ids": ids})
            results["walk"] = (r.status_code, r.get_json())

    def do_reset():
        with app_b.test_client() as c:
            r = c.post("/api/demo/reset", json={})
            results["reset"] = (r.status_code, r.get_json())

    threads = [threading.Thread(target=do_walk), threading.Thread(target=do_reset)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    walk_status, walk_body = results["walk"]
    final = store.snapshot()
    assert final["safe"] is True
    assert final["used"]["slots"] <= final["capacity"]["slots"]

    if walk_status == 200:
        # Walk won first: reset afterwards still leaves a pristine sample.
        assert walk_body["ok"] is True
        assert final["epoch"] == epoch + 1
        assert len(running(final)) == 3
        assert final["used"] == {"slots": 4, "licenses": 4}
    else:
        # Reset won first: the stale walk aborted and the sample is untouched.
        assert walk_status == 409
        assert walk_body["ok"] is False
        assert final["epoch"] == epoch + 1
        assert len(running(final)) == 3
        assert final["used"] == {"slots": 4, "licenses": 4}
        assert all(b["status"] == "running" for b in final["builds"])
