"""Shared process checks for the two reviewed writer entry points."""

import json
import subprocess
from queue import Empty


def tell(operator, **message):
    operator.stdin.write(json.dumps(message) + "\n")
    operator.stdin.flush()


def drain(events):
    changes = []
    while True:
        try:
            changes.append(events.get(timeout=0.1)["updated"])
        except Empty:
            return changes


def race_writers(command, env, cwd, operator, events, expected):
    tell(operator, fault="duplicateReceipt")
    assert events.get(timeout=10)["ready"]
    writers = []
    try:
        for _ in range(2):
            writers.append(
                subprocess.Popen(
                    command,
                    cwd=cwd,
                    env=env,
                    text=True,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                )
            )
        # Both requests are identical and pending before clicking one real card.
        messages = [events.get(timeout=20), events.get(timeout=20)]
        event = next(m["requested"] for m in messages if "requested" in m)
        assert (
            next(m["duplicateReceipt"] for m in messages if "duplicateReceipt" in m)
            == event["id"]
        )
        tell(operator, eventId=event["id"], decision="allow")
        outputs = [writer.communicate(timeout=30) for writer in writers]
        assert sorted(w.returncode == 0 for w in writers) == [False, True], outputs
        loser = next(err for w, (_, err) in zip(writers, outputs) if w.returncode)
        assert (
            "writer lock held" in loser or f"Review {event['id']}: {expected}" in loser
        ), loser
        changes = drain(events)
        states = [change["state"] for change in changes]
        assert states == (
            ["allowed", "running", "running", "pushed"]
            if expected == "pushed"
            else ["allowed", "running", "applied"]
        ), states
        claim = changes[1]["claim"]
        assert all(change["claim"] == claim for change in changes[1:])
        tell(operator, fault="reopen", eventId=event["id"])
        snapshot = events.get(timeout=10)
        meta = snapshot["reopened"]["metadata"]
        assert meta["reviewedAction"] == changes[-1]
        pending = event["metadata"]["reviewedAction"]
        assert meta["reviewedAction"]["manifest"] == pending["manifest"]
        assert meta["reviewedAction"]["digest"] == pending["digest"]
        assert snapshot["reopened"]["text"] == event["text"]
        assert meta["deliveryNote"] == "fixture delivered" and snapshot["controls"] == 0
        assert (
            expected.capitalize() in snapshot["status"]
            and meta["reviewedAction"]["decision"]["role"] == "operator"
        )
        return meta["reviewedAction"]
    finally:
        for writer in writers:
            if writer.poll() is None:
                writer.kill()
                writer.communicate()


def decided_writer(command, env, cwd, operator, events):
    proc = subprocess.Popen(
        command,
        cwd=cwd,
        env=env,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        event = events.get(timeout=15)["requested"]
        tell(operator, eventId=event["id"], decision="allow")
        _, err = proc.communicate(timeout=30)
        return event["id"], proc.returncode, err, drain(events)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.communicate()


def lost_finish_reply(command, readback, env, cwd, operator, events, observe, expected):
    before = observe()
    tell(operator, fault="loseFinishReply")
    assert events.get(timeout=5)["ready"]
    event_id, code, err, changes = decided_writer(command, env, cwd, operator, events)
    after = observe()
    assert code != 0 and after != before, err
    assert changes[-1]["state"] == expected
    tell(operator, fault="reopen", eventId=event_id)
    snapshot = events.get(timeout=10)
    assert snapshot["reopened"]["metadata"]["reviewedAction"] == changes[-1]
    assert not snapshot["controls"] and expected.capitalize() in snapshot["status"]
    repeated = subprocess.run(
        readback(event_id), cwd=cwd, env=env, text=True, capture_output=True
    )
    assert repeated.returncode and "No unresolved writer claim" in repeated.stderr
    assert observe() == after


def lost_claim_reply(command, readback, env, cwd, operator, events, observe):
    """Lose the acknowledged claim before the writer can act; reopen and reconcile."""
    before = observe()
    tell(operator, fault="loseClaimReply")
    assert events.get(timeout=5)["ready"]
    for attempt in range(2):
        event_id, code, err, changes = decided_writer(
            command, env, cwd, operator, events
        )
        assert code != 0, err
        if attempt == 0:
            assert [r["state"] for r in changes] == ["allowed", "running"]
            original = event_id
            tell(operator, fault="reopen", eventId=original)
            snapshot = events.get(timeout=10)
            assert snapshot["reopened"]["metadata"]["reviewedAction"] == changes[-1]
            assert not snapshot["controls"] and "unconfirmed" in snapshot["status"]
        else:
            # Even a separately allowed, same-destination command cannot
            # run while the original claim still has an unknown outcome.
            assert [r["state"] for r in changes] == ["allowed"]
            assert f"Reconcile reviewed action {original}" in err, err
        assert observe() == before
    subprocess.run(
        readback(original), cwd=cwd, env=env, check=True, capture_output=True
    )
    result = events.get(timeout=10)["updated"]
    assert (
        result["state"] == "reconciled"
        and result["reconciliation"]["previousState"] == "running"
    )
    assert observe() == before
