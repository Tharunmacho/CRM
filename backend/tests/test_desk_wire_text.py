"""The desk's placements, tasks and remarks are written as JSON by PostgreSQL (desk_snapshot.wire_object).

What the screens receive must not change: every key in the order the wire model writes it, the same values, the same
timestamp text in every session time zone, and in the slim desk exactly the keys `rowDefaults` names left out.
Tasks and remarks are compared byte for byte with `model_dump` + `json.dumps`. A placement's draft and stage data are
jsonb, whose text puts a space after ':' and ','; those are compared after parsing, with key order and number types.
"""

from datetime import timedelta
import json

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.api.routers.data import _SLIM_DEFAULTS, _trim
from app.api.schemas import ApplicationOut, RemarkOut, StageRecordOut, TaskOut
from app.db.models import Application, ApplicationStage, Candidate, Remark, Task, TaskKind
from app.services.desk_snapshot import read_snapshot
from test_bootstrap_performance import STAMP, desk_engine, schema_database  # noqa: F401

ODD_TEXT = 'Quote " backslash \\ slash / tab \t newline \n bell \x07 accents éà 中文 emoji 🙂   end'
ZONES = ("UTC", "Asia/Kolkata", "America/St_Johns", "Europe/London")


@pytest.fixture
def odd_rows(desk_engine):
    with desk_engine.begin() as connection:
        # One insert per row: they set different columns (the rest keep their database defaults).
        connection.execute(Task.__table__.insert().values(
            id="odd-task", kind=TaskKind.stage, title=ODD_TEXT, candidate_id="schema-candidate",
            application_id="schema-application", stage=3, owner_id="schema-user",
            created_at=STAMP + timedelta(microseconds=120000), escalated=True,
            escalated_at=STAMP + timedelta(days=1, microseconds=1), due_at=STAMP + timedelta(days=2)))
        connection.execute(Task.__table__.insert().values(
            id="plain-task", kind=TaskKind.stage, title="Plain", candidate_id="schema-candidate",
            owner_id="schema-staff", created_at=STAMP, escalated=False))
        connection.execute(Remark.__table__.insert().values(
            id="odd-remark", task_id="odd-task", body=ODD_TEXT, author_id="schema-user",
            created_at=STAMP + timedelta(microseconds=5), kind="note"))
        connection.execute(Remark.__table__.insert().values(
            id="plain-remark", task_id="plain-task", body="", author_id="schema-staff", created_at=STAMP))
        connection.execute(Application.__table__.update().where(Application.id == "schema-application").values(
            lock_version=3, owner_id=None,
            draft={"note": ODD_TEXT, "amount": 1500.5, "count": 2, "flags": [True, None, "x"], "nested": {"b": 1, "a": []}}))
        connection.execute(ApplicationStage.__table__.insert(), [
            {"id": "odd-stage", "application_id": "schema-application", "stage": 4, "attempt": 1,
             "data": {"remarks": ODD_TEXT, "amount": 250.75, "empty": {}}, "completed_at": STAMP + timedelta(microseconds=999999)},
        ])


def canon(value) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def same_parsed(left, right, path=""):
    """Equal values with the same key order everywhere, and an int never standing in for a float (or the reverse)."""
    if isinstance(left, dict):
        assert isinstance(right, dict) and list(left) == list(right), (path, list(left), list(right))
        for key in left:
            same_parsed(left[key], right[key], f"{path}.{key}")
    elif isinstance(left, list):
        assert isinstance(right, list) and len(left) == len(right), path
        for index, (a, b) in enumerate(zip(left, right)):
            same_parsed(a, b, f"{path}[{index}]")
    else:
        assert left == right and type(left) is type(right), (path, left, right)


def wire(row, schema):
    return schema.model_validate(row).model_dump(by_alias=True, mode="json")


@pytest.mark.parametrize("zone", ZONES)
@pytest.mark.parametrize("slim", [False, True])
def test_written_rows_are_what_the_wire_models_write(odd_rows, desk_engine, zone, slim):
    engine = create_engine(desk_engine.url, connect_args={"options": f"-c timezone={zone}"})
    try:
        with Session(engine) as db:
            snapshot = read_snapshot(db, "schema-user", compact=slim, slim=slim)
            tasks = {row.id: wire(row, TaskOut) for row in db.scalars(select(Task))}
            remarks = {row.id: wire(row, RemarkOut) for row in db.scalars(select(Remark).where(Remark.deleted_at.is_(None)))}
            applications = {row.id: wire(row, ApplicationOut) for row in db.scalars(select(Application))}
            stages = {}
            for row in db.scalars(select(ApplicationStage).order_by(ApplicationStage.stage, ApplicationStage.attempt, ApplicationStage.id)):
                stages.setdefault(row.application_id, []).append(wire(row, StageRecordOut))
    finally:
        engine.dispose()
    if slim:
        tasks = {key: _trim([row], _SLIM_DEFAULTS["tasks"])[0] for key, row in tasks.items()}

    # Byte for byte, in whatever order PostgreSQL listed them.
    for name, expected in (("tasks", tasks), ("remarks", remarks)):
        listed = [row["id"] for row in json.loads(snapshot[name])]
        assert sorted(listed) == sorted(expected)
        assert snapshot[name] == "[" + ",".join(canon(expected[key]) for key in listed) + "]"
    odd = tasks["odd-task"]
    assert odd["createdAt"].endswith(("Z", "+05:30", "-03:30")) and ".120000" in odd["createdAt"]
    assert ("escalated" in tasks["plain-task"]) is not slim  # false is the slim default: left out

    written = {row["id"]: row for row in json.loads(snapshot["applications"])}
    assert written.keys() == applications.keys()
    for key, expected in applications.items():
        expected["stages"] = stages.get(key, [])
        if slim:
            expected["stages"] = _trim(expected["stages"], _SLIM_DEFAULTS["stages"])
            expected = _trim([expected], _SLIM_DEFAULTS["applications"])[0]
        same_parsed(written[key], expected, key)
    placement = written["schema-application"]
    assert [(stage["stage"], stage["attempt"]) for stage in placement["stages"]] == [(1, 1), (1, 2), (2, 1), (2, 2), (4, 1)]
    assert placement["draft"]["amount"] == 1500.5 and placement["lockVersion"] == 3
    assert ("ownerId" in placement) is not slim


def test_another_recruiters_draft_and_stage_history_never_leave_the_database(odd_rows, desk_engine):
    # schema-staff owns schema-candidate; the placement below is on a candidate schema-user owns.
    with desk_engine.begin() as connection:
        connection.execute(Candidate.__table__.insert().values(
            id="managers-candidate", ref="CND-MANAGER", name="Manager's candidate", phone="+910000000099",
            source="walk_in", owner_id="schema-user"))
        connection.execute(Application.__table__.insert().values(
            id="managers-application", candidate_id="managers-candidate", order_id="schema-order",
            draft={"private": "PRIVATE-DRAFT-MARKER"}, lock_version=2))
        connection.execute(ApplicationStage.__table__.insert().values(
            id="managers-stage", application_id="managers-application", stage=1, attempt=1,
            data={"private": "PRIVATE-STAGE-MARKER"}, completed_at=STAMP))
    for slim in (True, False):
        with Session(desk_engine) as db:
            snapshot = read_snapshot(db, "schema-staff", compact=slim, slim=slim)
        assert "PRIVATE-" not in snapshot["applications"]
        placements = {row["id"]: row for row in json.loads(snapshot["applications"])}
        shared = placements["managers-application"]  # the summary is shared (Data Bank availability)
        assert shared["lockVersion"] == 2 and shared["candidateId"] == "managers-candidate"
        if slim:
            assert "draft" not in shared and "stages" not in shared  # {} and [] are the slim defaults
        else:
            assert shared["draft"] == {} and shared["stages"] == []
        assert [stage["id"] for stage in placements["schema-application"]["stages"]][:1] == ["schema-stage"]  # their own candidate
        assert sorted(row["id"] for row in json.loads(snapshot["tasks"])) == ["plain-task", "schema-task"]
        assert sorted(row["id"] for row in json.loads(snapshot["remarks"])) == ["plain-remark", "schema-remark"]
