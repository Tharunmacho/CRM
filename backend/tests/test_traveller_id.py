"""TRAVELLER numbers (CI 01 ... CI 94 ...): the only ID the agency shows. Not stored, not handed out: the candidate's RANK among everyone who
has travelled, by date of travel, worked out when the Travelled list is read.  So with N travelled candidates the numbers are exactly
CI 01 .. CI N (contiguous, nothing above the count), in date order, and they follow every change at once: a placement that is no longer
deployed, a deleted candidate, an edited travel date."""
import json
import random
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import select, text
from sqlalchemy.orm import sessionmaker

from app.db.models import Candidate, Role
from app.services.traveller_id import format_traveller_id, rank_travellers, traveller_numbers
from test_application_workflow import complete, concurrent, mapped, payload, reach, save, subject, version, workflow  # noqa: F401
from test_database_naming import _migrate, schema_database  # noqa: F401


def test_format_is_ci_space_two_digits_and_grows_wider_after_99():
    for serial, expected in ((1, "CI 01"), (2, "CI 02"), (9, "CI 09"), (10, "CI 10"), (42, "CI 42"), (94, "CI 94"), (99, "CI 99"), (100, "CI 100"),
                             (101, "CI 101"), (999, "CI 999"), (1234, "CI 1234")):
        assert format_traveller_id(serial) == expected
    with pytest.raises(ValueError):
        format_traveller_id(0)


def at(day, hour=10):
    return datetime.fromisoformat(f"{day}T{hour:02d}:00:00+00:00")


# ------------------------------------------------------------------------------------------------ the ranking, with no database

def test_the_numbers_are_exactly_one_to_n_in_date_order_whatever_order_the_placements_come_in():
    placements = [("c", "2026-03-01", None, None), ("a", "2025-11-20", None, None), ("d", "2026-12-24", None, None), ("b", "2026-01-05", None, None)]
    assert rank_travellers(placements) == {"a": 1, "b": 2, "c": 3, "d": 4}
    assert rank_travellers(reversed(placements)) == {"a": 1, "b": 2, "c": 3, "d": 4}
    assert rank_travellers([]) == {}


@pytest.mark.parametrize("count", [1, 2, 9, 10, 94, 100, 101])
def test_with_n_travelled_candidates_the_numbers_are_one_to_n_with_no_gap_and_nothing_above_n(count):
    rng = random.Random(count)
    days = [f"2026-{1 + rng.randrange(12):02d}-{1 + rng.randrange(28):02d}" for _ in range(count)]      # many shared days: ties must not skip a number
    numbers = rank_travellers((f"c{index}", day, None, None) for index, day in enumerate(days))
    assert sorted(numbers.values()) == list(range(1, count + 1))
    assert max(numbers.values()) == count
    by_number = [candidate for candidate, _ in sorted(numbers.items(), key=lambda item: item[1])]
    assert [days[int(candidate[1:])] for candidate in by_number] == sorted(days)                       # the earlier the flight, the lower the number


def test_a_candidate_with_several_deployed_placements_is_one_traveller_dated_by_the_earliest():
    numbers = rank_travellers([("a", "2026-05-01", None, None), ("a", "2026-01-01", None, None), ("b", "2026-03-01", None, None)])
    assert numbers == {"a": 1, "b": 2}                    # a flew first (January); two placements of a never cost a second number


def test_a_travel_date_that_is_not_a_real_day_does_not_decide_the_order():
    """The date is free text from the stage form: only a real calendar day counts; otherwise the day the ticket stage was completed (India time),
    and a placement with neither goes after everybody who has a date."""
    placements = [
        ("none", None, None, None),                                      # no date, no completion: last
        ("junk", "2026-02-31", at("2026-01-10"), None),                  # impossible date: dated by its completion day
        ("late", "2026-06-01", None, None),
        ("text", "next week", at("2026-03-01"), None),
        ("early", "2026-01-05", None, None),
    ]
    assert rank_travellers(placements) == {"early": 1, "junk": 2, "text": 3, "late": 4, "none": 5}
    # 2027-03-31 20:00 UTC is already 1 April in India
    assert rank_travellers([("x", None, datetime(2027, 3, 31, 20, 0, tzinfo=timezone.utc), None), ("y", "2027-03-31", None, None)]) == {"y": 1, "x": 2}


def test_two_people_on_the_same_day_keep_the_order_their_old_numbers_gave_them_then_are_ordered_by_a_stable_key():
    same_day = [("p", "2026-04-01", at("2026-03-20"), "CI 07"), ("q", "2026-04-01", at("2026-03-21"), "CI 03"), ("r", "2026-04-01", at("2026-03-19"), None)]
    assert rank_travellers(same_day) == {"q": 1, "p": 2, "r": 3}          # the old numbers first (CI 03 before CI 07), the never-numbered after them
    assert rank_travellers(reversed(same_day)) == rank_travellers(same_day)
    unnumbered = [("m", "2026-04-01", at("2026-03-20"), None), ("k", "2026-04-01", at("2026-03-19"), None), ("n", "2026-04-01", at("2026-03-19"), None)]
    assert rank_travellers(unnumbered) == {"k": 1, "n": 2, "m": 3}        # then the ticket completion time, then the candidate id: always the same answer


def test_removing_a_traveller_renumbers_everybody_after_them_down_by_one():
    everyone = [(key, f"2026-0{month}-10", None, None) for month, key in enumerate("abcde", 1)]
    assert rank_travellers(everyone) == {"a": 1, "b": 2, "c": 3, "d": 4, "e": 5}
    without_c = [placement for placement in everyone if placement[0] != "c"]
    assert rank_travellers(without_c) == {"a": 1, "b": 2, "d": 3, "e": 4}   # no CI 03 gap, and the highest number fell from 5 to 4
    edited = [(key, "2026-01-01" if key == "e" else day, completed, old) for key, day, completed, old in everyone]
    assert rank_travellers(edited) == {"e": 1, "a": 2, "b": 3, "c": 4, "d": 5}   # a travel date edited to an earlier day moves that person up


# ------------------------------------------------------------------------------------------------ against the real tables

def seed(engine):
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO crm_client_contacts (id, name) VALUES ('client', 'Client')"))
        connection.execute(text("INSERT INTO crm_employer_companies (id, client_id, name) VALUES ('company', 'client', 'Company')"))
        connection.execute(text("INSERT INTO crm_job_designations (id, title) VALUES ('job', 'Welder')"))
        for order in ("order", "order-2"):
            connection.execute(text("INSERT INTO crm_job_orders (id, ref, company_id, designation_id, openings) VALUES (:id, :ref, 'company', 'job', 90)"),
                               {"id": order, "ref": order.upper()})


def person(engine, key, day, *, status="deployed", completed="2026-01-01 10:00:00+00", old_number=None, attempt=1, reopened=None, order="order"):
    """A candidate with a placement (`status`) whose air-ticket stage (13) says `day`."""
    with engine.begin() as connection:
        if not connection.execute(text("SELECT 1 FROM crm_candidates WHERE id = :id"), {"id": key}).first():
            connection.execute(text("INSERT INTO crm_candidates (id, ref, name, phone, source, traveller_id) VALUES (:id, :ref, :id, :phone, 'walk_in', :old)"),
                               {"id": key, "ref": f"CND-{key}", "phone": f"9{int.from_bytes(key.encode()[:6], 'big') % 10 ** 9:09d}", "old": old_number})
        connection.execute(text("INSERT INTO crm_applications (id, candidate_id, order_id, current_stage, status) VALUES (:id, :cid, :order, 13, :status)"),
                           {"id": f"app-{key}-{attempt}-{status}", "cid": key, "status": status, "order": order})
        connection.execute(text("INSERT INTO crm_application_stages (id, application_id, stage, attempt, data, completed_at, reopened_reason) "
                                "VALUES (:id, :app, 13, :attempt, CAST(:data AS jsonb), :completed, :reopened)"),
                           {"id": f"stage-{key}-{attempt}-{status}", "app": f"app-{key}-{attempt}-{status}", "attempt": attempt,
                            "data": json.dumps({"travelDate": day} if day else {}), "completed": completed, "reopened": reopened})


def numbers_of(engine):
    with sessionmaker(bind=engine)() as db:
        return traveller_numbers(db)


def test_the_database_numbers_ninety_four_travellers_ci_01_to_ci_94_by_date_of_travel(schema_database):
    _migrate(schema_database, "head")
    seed(schema_database)
    rng = random.Random(94)
    days = {f"t{index:02d}": f"2025-{1 + index % 12:02d}-{1 + rng.randrange(28):02d}" for index in range(94)}
    for key, day in days.items():
        person(schema_database, key, day)
    person(schema_database, "still-active", "2025-01-01", status="active")        # a placement in progress is not a traveller
    found = numbers_of(schema_database)
    assert len(found) == 94 and "still-active" not in found
    assert sorted(found.values()) == [format_traveller_id(n) for n in range(1, 95)]
    assert max(found.values()) == "CI 94"                                         # exactly as many as travelled: nothing above 94
    ordered = [key for key, _ in sorted(found.items(), key=lambda item: item[1])]
    assert [days[key] for key in ordered] == sorted(days.values())


def test_a_placement_that_stops_being_deployed_or_a_deleted_candidate_closes_the_gap_at_once(schema_database):
    _migrate(schema_database, "head")
    seed(schema_database)
    for key, day in (("a", "2026-01-10"), ("b", "2026-02-10"), ("c", "2026-03-10"), ("d", "2026-04-10")):
        person(schema_database, key, day)
    assert numbers_of(schema_database) == {"a": "CI 01", "b": "CI 02", "c": "CI 03", "d": "CI 04"}
    with schema_database.begin() as connection:                                   # b's placement is reversed (no longer deployed)
        connection.execute(text("UPDATE crm_applications SET status = 'active' WHERE candidate_id = 'b'"))
    assert numbers_of(schema_database) == {"a": "CI 01", "c": "CI 02", "d": "CI 03"}
    with schema_database.begin() as connection:                                   # d's candidate is removed altogether
        connection.execute(text("DELETE FROM crm_application_stages WHERE application_id IN (SELECT id FROM crm_applications WHERE candidate_id = 'd')"))
        connection.execute(text("DELETE FROM crm_applications WHERE candidate_id = 'd'"))
        connection.execute(text("DELETE FROM crm_candidates WHERE id = 'd'"))
    assert numbers_of(schema_database) == {"a": "CI 01", "c": "CI 02"}
    with schema_database.begin() as connection:                                   # b flies again later: the next number is one more than the count, not a stale one
        connection.execute(text("UPDATE crm_applications SET status = 'deployed' WHERE candidate_id = 'b'"))
    assert numbers_of(schema_database) == {"a": "CI 01", "b": "CI 02", "c": "CI 03"}


def test_editing_two_travel_dates_renumbers_by_the_new_dates(schema_database):
    _migrate(schema_database, "head")
    seed(schema_database)
    for key, day in (("a", "2026-01-10"), ("b", "2026-02-10"), ("c", "2026-03-10")):
        person(schema_database, key, day)
    with schema_database.begin() as connection:
        connection.execute(text("UPDATE crm_application_stages SET data = jsonb_set(data, '{travelDate}', '\"2025-12-01\"') "
                                "WHERE application_id IN (SELECT id FROM crm_applications WHERE candidate_id = 'c')"))
        connection.execute(text("UPDATE crm_application_stages SET data = jsonb_set(data, '{travelDate}', '\"2026-05-01\"') "
                                "WHERE application_id IN (SELECT id FROM crm_applications WHERE candidate_id = 'a')"))
    assert numbers_of(schema_database) == {"c": "CI 01", "b": "CI 02", "a": "CI 03"}


def test_only_the_latest_air_ticket_record_counts_and_a_reopened_one_has_no_date(schema_database):
    _migrate(schema_database, "head")
    seed(schema_database)
    person(schema_database, "a", "2001-01-01", attempt=1)                         # an old attempt of the ticket stage ...
    with schema_database.begin() as connection:
        connection.execute(text("INSERT INTO crm_application_stages (id, application_id, stage, attempt, data, completed_at) "
                                "VALUES ('latest-a', 'app-a-1-deployed', 13, 2, CAST(:data AS jsonb), '2026-01-02 10:00:00+00')"), {"data": json.dumps({"travelDate": "2026-09-01"})})
    person(schema_database, "b", "2026-06-01")
    assert numbers_of(schema_database) == {"b": "CI 01", "a": "CI 02"}            # ... is not read: a flew on 2026-09-01, after b


def test_a_candidate_with_two_deployed_placements_is_one_traveller(schema_database):
    _migrate(schema_database, "head")
    seed(schema_database)
    person(schema_database, "a", "2026-01-10", attempt=1)
    person(schema_database, "a", "2026-06-10", attempt=2, order="order-2")
    person(schema_database, "b", "2026-03-10")
    assert numbers_of(schema_database) == {"a": "CI 01", "b": "CI 02"}


def test_the_stored_columns_and_counters_are_no_longer_written(schema_database):
    """A candidate is created with no Data Bank ID (the trigger that numbered every insert is gone) and no stored traveller number."""
    _migrate(schema_database, "head")
    with sessionmaker(bind=schema_database)() as db:
        person_row = Candidate(id="new", ref="CND-new", name="new", phone="9000000001", source="walk_in")
        db.add(person_row)
        db.commit()
        assert db.scalar(select(Candidate.care_id).where(Candidate.id == "new")) is None
        assert db.scalar(select(Candidate.traveller_id).where(Candidate.id == "new")) is None
        assert db.scalar(text("SELECT count(*) FROM pg_trigger WHERE tgname = 'crm_candidates_assign_care_id'")) == 0
        assert db.scalar(text("SELECT last_serial FROM crm_candidate_id_counters WHERE series = 'GLOBAL'")) in (0, None)


# ------------------------------------------------------------------------------------------------ the workflow no longer hands numbers out

def travel(env, candidate, order, day):
    app_id = mapped(env, candidate, order)
    reach(env, app_id, 13)
    data = payload(env, app_id, 13)
    data["travelDate"] = day
    complete(env, app_id, data)
    return app_id


def stored(env):
    with env.sessions() as db:
        return {c.id: (c.care_id, c.traveller_id) for c in db.scalars(select(Candidate))}


def numbers(env):
    with env.sessions() as db:
        return traveller_numbers(db)


def test_completing_stage_13_stores_no_number_and_the_numbers_follow_the_travel_dates_not_the_order_of_completion(workflow):
    env = workflow
    travel(env, "candidate", "order", "2027-03-31")
    travel(env, "second-candidate", "order", "2027-04-01")
    travel(env, "third-candidate", "other-order", "2026-11-15")       # completed last, but flew first
    assert numbers(env) == {"third-candidate": "CI 01", "candidate": "CI 02", "second-candidate": "CI 03"}
    assert all(care is None and traveller is None for care, traveller in stored(env).values())      # nothing is generated or stored
    with env.sessions() as db:
        assert db.scalar(text("SELECT last_serial FROM crm_traveller_id_counters WHERE series = 'GLOBAL'")) in (0, None)


def test_a_reopened_placement_drops_out_of_the_numbering_and_comes_back_in_date_order(workflow):
    env = workflow
    first = travel(env, "candidate", "order", "2026-11-15")
    travel(env, "second-candidate", "order", "2026-12-15")
    assert numbers(env) == {"candidate": "CI 01", "second-candidate": "CI 02"}
    env.actor = SimpleNamespace(id="admin", role=Role.admin)
    response = env.client.post(f"/api/applications/{first}/reopen", json={"stage": 13, "reason": "Ticket corrected", "lock_version": version(env, first)})
    assert response.status_code == 200, response.text
    assert numbers(env) == {"second-candidate": "CI 01"}              # no longer travelled: the other traveller is CI 01, not CI 02
    env.actor = SimpleNamespace(id="staff", role=Role.staff)
    draft = env.client.get(f"/api/applications/{first}/draft").json()["draft"]
    complete(env, first, {**draft, "travelDate": "2027-05-01"})        # flies again, later than the other one
    assert numbers(env) == {"second-candidate": "CI 01", "candidate": "CI 02"}


def test_concurrent_completions_get_distinct_contiguous_numbers(workflow):
    env = workflow
    app_ids = [mapped(env, candidate=key) for key in ("candidate", "second-candidate")]
    for app_id in app_ids:
        reach(env, app_id, 13)
        data = payload(env, app_id, 13)
        data["travelDate"] = "2026-11-15"
        assert save(env, app_id, data).status_code == 200
    locks = [version(env, app_id) for app_id in app_ids]

    def finish(index):
        with env.sessions() as db:
            subject.complete_stage(app_ids[index], subject.CompleteIn(lock_version=locks[index]), db, env.actor)

    assert concurrent(lambda: finish(0), lambda: finish(1)) == [200, 200]
    assert sorted(numbers(env).values()) == ["CI 01", "CI 02"]
