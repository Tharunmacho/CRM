"""Client status: the candidates each client approved and where each one is with their papers (disposable PostgreSQL).

Every name, client, number and agency below is invented.
"""
from datetime import date, datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.orm import sessionmaker

from app.db.models import (
    Application, ApplicationStage, ApplicationStatus, Candidate, CandidateStatus, Client, ClosureReason, Company, Designation, Order,
    Role, Source, User,
)
from test_database_naming import _migrate, schema_database

SETTINGS = SimpleNamespace(database_url="postgresql+psycopg://unused@127.0.0.1:1/unused", storage_dir="unused",
                           agency_timezone="Asia/Kolkata", instance_name="test")
with patch("app.core.config.get_settings", return_value=SETTINGS):
    from app.api.routers import reports as subject

COLUMNS = ["S.No", "DOC", "Client", "Candidate", "Passport", "Job title", "Agency", "Status", "Remarks"]

# key, name, company, job, owner, status, current stage, source, agency
PLACEMENTS = [
    ("jaya", "Jayaprakash Test", "acme", "Electrical Foreman", "staff", "active", 11, Source.referral, "FT"),
    ("offer", "Offer Only Person", "acme", "Electrical Foreman", "other", "active", 6, Source.email, None),
    ("fresh", "Fresh Selection", "acme", "Rigger", "staff", "active", 5, Source.walk_in, None),
    ("flown", "Flown Person", "beta", "Welder", "other", "deployed", 13, Source.referral, "Sigma"),
    ("interview", "Interview Pending", "acme", "Rigger", "staff", "active", 4, Source.referral, "FT"),
    ("closed", "Closed After Offer", "beta", "Welder", "staff", "closed", 7, Source.referral, "FT"),
    ("rejected", "Rejected Person", "beta", "Welder", "staff", "closed", 4, Source.referral, "FT"),
]


@pytest.fixture
def env(schema_database):
    _migrate(schema_database, "head")
    sessions = sessionmaker(bind=schema_database, autoflush=False, expire_on_commit=False)
    with sessions() as db:
        db.add_all([User(id=key, name=key.title(), email=f"{key}@example.test", role=role, active=True)
                    for key, role in (("admin", Role.admin), ("manager", Role.manager), ("staff", Role.staff), ("other", Role.staff))])
        db.add(Client(id="client", name="Contact Person"))
        db.flush()
        db.add_all([Company(id="acme", client_id="client", name="Acme Test", country="Kuwait"),
                    Company(id="beta", client_id="client", name="Beta Test", country="UAE")])
        titles: dict[str, Designation] = {}
        for number, (key, name, company, job, owner, status, stage, source, agency) in enumerate(PLACEMENTS, 1):
            if job not in titles:
                titles[job] = Designation(id=f"d-{job}", title=job)
                db.add(titles[job])
                db.flush()
            order_id = f"o-{company}-{job}"
            if db.get(Order, order_id) is None:
                db.add(Order(id=order_id, company_id=company, designation_id=titles[job].id, openings=5))
            db.add(Candidate(id=f"c-{key}", ref=f"CND-{number:05d}", name=name, phone=f"99405027{number:02d}", source=source,
                             source_detail=agency, owner_id=owner, passport_no=f"x35654{number:02d}",
                             passport_expiry=date(2034, 3, 6), dob=date(1990, 12, 24), status=CandidateStatus.in_process))
            db.flush()
            db.add(Application(id=f"a-{key}", candidate_id=f"c-{key}", order_id=order_id, owner_id=owner, current_stage=stage,
                               status=ApplicationStatus(status),
                               closure_reason=ClosureReason.interview_rejected if key == "rejected" else None))
        db.flush()

        def record(key, stage, outcome="Completed", data=None, when=datetime(2026, 10, 22, 4, 30, tzinfo=timezone.utc), attempt=1, reopened=None):
            db.add(ApplicationStage(application_id=f"a-{key}", stage=stage, attempt=attempt, outcome=outcome, data=data or {},
                                    completed_by="admin", completed_at=when, reopened_reason=reopened))

        for key in ("jaya", "offer", "flown"):
            record(key, 4, "Selected", {"result": "selected"})
        record("jaya", 5, "Agreed", {"result": "agreed", "file": {"id": "f1", "name": "offer.pdf"}})
        record("jaya", 7, "Collected", {"collected": "yes"})
        record("jaya", 10, "Arrived", {"arrived": "yes"})
        # an older attempt that was reopened does not count; the newest attempt's day is the offer day
        record("offer", 5, "Agreed", {"result": "agreed"}, when=datetime(2026, 9, 1, tzinfo=timezone.utc), reopened="Wrong letter")
        record("offer", 5, None, {}, when=datetime(2026, 11, 3, 20, 0, tzinfo=timezone.utc), attempt=2)
        record("flown", 5, "Agreed", {"result": "agreed"}, when=datetime(2026, 8, 15, tzinfo=timezone.utc))
        db.commit()
    state = SimpleNamespace(sessions=sessions, actor=SimpleNamespace(id="admin", role=Role.admin))
    app = FastAPI()
    app.include_router(subject.router)

    def database():
        with sessions() as db:
            yield db

    app.dependency_overrides[subject.get_db] = database
    app.dependency_overrides[subject.current_user] = lambda: state.actor
    with TestClient(app) as client:
        state.client = client
        yield state


def get(env, status=200, **params):
    response = env.client.get("/api/reports/client-status", params=params)
    assert response.status_code == status, response.text
    return response.json()


def by_name(body):
    return {row["name"]: row for row in body["rows"]}


def test_selected_candidates_appear_with_their_papers_read_from_the_stages(env):
    body = get(env)
    assert body["columns"] == COLUMNS
    assert [(row["sNo"], row["name"]) for row in body["rows"]] == [
        (1, "Jayaprakash Test"), (2, "Offer Only Person"), (3, "Fresh Selection"), (4, "Flown Person")]
    jaya = by_name(body)["Jayaprakash Test"]
    assert {key: jaya[key] for key in ("position", "passportNo", "passportExpiry", "dob", "contact", "ref", "originalPassport",
                                       "offer", "signedOffer", "visa", "client")} == {
        "position": "Electrical Foreman", "passportNo": "X3565401", "passportExpiry": "06.03.2034", "dob": "24.12.1990",
        "contact": "9940502701", "ref": "FT", "originalPassport": "Recd", "offer": "22.10.26", "signedOffer": "Recd", "visa": "Recd",
        "client": "Acme Test"}
    offer = by_name(body)["Offer Only Person"]
    # the offer day is the agency's day (Asia/Kolkata); a record without the agreement or the signed file is no signed offer;
    # No passport, visa, or recorded agency yet.
    assert (offer["offer"], offer["signedOffer"], offer["originalPassport"], offer["visa"], offer["ref"]) == ("04.11.26", "", "", "", "")
    fresh = by_name(body)["Fresh Selection"]
    assert (fresh["offer"], fresh["signedOffer"], fresh["originalPassport"], fresh["visa"], fresh["ref"]) == ("", "", "", "", "")
    flown = by_name(body)["Flown Person"]
    assert (flown["offer"], flown["originalPassport"], flown["visa"], flown["travelled"]) == ("15.08.26", "Recd", "Recd", True)


def test_before_selection_and_closed_placements_are_not_on_the_sheet(env):
    names = set(by_name(get(env)))
    assert not names & {"Interview Pending", "Closed After Offer", "Rejected Person"}


def test_stage_filter_includes_active_candidates_before_approval(env):
    pending = get(env, stage=4)
    assert [row["name"] for row in pending["rows"]] == ["Interview Pending"]
    assert pending["counts"]["selected"] == pending["total"] == 1
    get(env, status=422, stage=14)


def test_month_uses_the_stage_start_in_the_agency_timezone(env):
    body = get(env, month="2026-11")
    assert [row["name"] for row in body["rows"]] == ["Offer Only Person"]
    assert body["counts"]["selected"] == 1
    assert body["months"] == ["2026-11", "2026-10"]
    get(env, status=422, month="2026-13")


def test_client_status_date_and_missing_filters(env):
    assert set(by_name(get(env, missing="passport"))) == {"Offer Only Person", "Fresh Selection"}
    assert set(by_name(get(env, **{"from": "2026-11-04", "to": "2026-11-04"}, missing="advance"))) == {"Offer Only Person"}
    get(env, status=422, **{"from": "2026-11-05", "to": "2026-11-04"})


def test_counts_and_pickers(env):
    body = get(env)
    assert body["counts"] == {"selected": 4, "offers": 3, "signedOffers": 2, "passports": 2, "visas": 2}
    assert body["clients"] == [{"id": "acme", "name": "Acme Test"}, {"id": "beta", "name": "Beta Test"}]
    assert {(o["id"], o["clientId"]) for o in body["orders"]} == {
        ("o-acme-Electrical Foreman", "acme"), ("o-acme-Rigger", "acme"), ("o-beta-Welder", "beta")}
    assert [r["id"] for r in body["recruiters"]] == ["other", "staff"]


def test_client_order_and_text_filters_renumber_and_recount(env):
    beta = get(env, clientId="beta")
    assert [(r["sNo"], r["name"]) for r in beta["rows"]] == [(1, "Flown Person")]
    assert beta["counts"]["selected"] == 1 and len(beta["clients"]) == 2      # the pickers still offer every client
    foreman = get(env, clientId="acme", orderId="o-acme-Electrical Foreman")
    assert [r["name"] for r in foreman["rows"]] == ["Jayaprakash Test", "Offer Only Person"]
    assert foreman["counts"] == {"selected": 2, "offers": 2, "signedOffers": 1, "passports": 1, "visas": 1}
    assert [r["name"] for r in get(env, q="x3565404")["rows"]] == ["Flown Person"]
    assert [r["name"] for r in get(env, q="sigma")["rows"]] == ["Flown Person"]
    assert [r["name"] for r in get(env, ownerId="other")["rows"]] == ["Offer Only Person", "Flown Person"]


def test_a_recruiter_sees_only_their_own_placements(env):
    env.actor = SimpleNamespace(id="staff", role=Role.staff)
    body = get(env)
    assert [r["name"] for r in body["rows"]] == ["Jayaprakash Test", "Fresh Selection"]
    assert body["recruiters"] == []
    get(env, 403, ownerId="other")
    assert get(env, ownerId="staff")["total"] == 2
    env.actor = SimpleNamespace(id="manager", role=Role.manager)    # the MD has the admin's view
    assert get(env)["total"] == 4


def test_reassigned_placement_follows_the_candidates_current_recruiter(env):
    with env.sessions() as db:
        db.get(Candidate, "c-jaya").owner_id = "admin"
        db.commit()
        assert db.get(Application, "a-jaya").owner_id == "staff"

    assert [row["name"] for row in get(env, ownerId="admin")["rows"]] == ["Jayaprakash Test"]
    assert [row["name"] for row in get(env, ownerId="staff")["rows"]] == ["Fresh Selection"]

    env.actor.id, env.actor.role = "staff", Role.staff
    assert list(by_name(get(env))) == ["Fresh Selection"]


def test_current_process_report_matches_the_tasks_owner_tally(env):
    from app.services import daily_work

    with env.sessions() as db:
        db.add(Candidate(id="unmapped-work", ref="CND-90000", name="Unmapped Work", phone="9000739000",
                         owner_id="staff", source=Source.walk_in, status=CandidateStatus.new))
        db.commit()
        owners = daily_work.recruiter_ids(include_admin=True)
        expected = daily_work.current_process_counts(db, owners, now=datetime.now(timezone.utc))

    report = get(env, process="current")
    assert report["total"] == sum(expected.values())
    assert len({row["candidateId"] for row in report["rows"]}) == report["total"]
    assert all(not row["travelled"] for row in report["rows"])
    for owner_id, total in expected.items():
        assert get(env, process="current", ownerId=owner_id)["total"] == total
    assert by_name(report)["Unmapped Work"]["applicationId"] is None


def test_history_filters_all_stages_and_includes_current_starts(env):
    from app.domain.stages import TOTAL_STAGES, stage_by_no

    completed = datetime(2026, 11, 3, 20, tzinfo=timezone.utc)
    with env.sessions() as db:
        db.add_all([ApplicationStage(application_id="a-closed", stage=stage, completed_at=completed, outcome="Completed")
                    for stage in range(1, TOTAL_STAGES + 1)])
        db.add(Candidate(id="prescreen", ref="CND-90001", name="Standalone Prescreen", phone="9000739001",
                         owner_id="staff", source=Source.walk_in, status=CandidateStatus.new, created_at=completed))
        db.commit()

    dates = {"from": "2026-11-04", "to": "2026-11-04"}
    env.actor = SimpleNamespace(id="manager", role=Role.manager)
    for stage in range(1, TOTAL_STAGES + 1):
        rows = get(env, process="history", stage=stage, q="Closed After Offer", **dates)["rows"]
        assert len(rows) == 1
        assert (rows[0]["stageLabel"], rows[0]["movementDay"], rows[0]["status"], rows[0]["travelled"]) == (
            stage_by_no(stage).title, "2026-11-04", "Completed", False)

    rows = get(env, process="history", **dates)["rows"]
    assert len({row["activityId"] for row in rows}) == len(rows)
    assert {(row["stageNo"], row["status"]) for row in rows if row["applicationId"] == "a-offer"} == {
        (5, "Completed"), (6, "Waiting for advance")}
    prescreen = [row for row in rows if row["candidateId"] == "prescreen"]
    assert len(prescreen) == 1
    assert (prescreen[0]["applicationId"], prescreen[0]["stageNo"]) == (None, 1)
    assert get(env, process="history", q="Closed After Offer", to="2026-11-03")["total"] == 0

    env.actor = SimpleNamespace(id="staff", role=Role.staff)
    get(env, 403, process="history")
    assert get(env, process="current")["total"] > 0


@pytest.mark.parametrize("latest_ticket", ["valid", "undated", "reopened"])
def test_history_travel_date_only_comes_from_the_latest_valid_ticket(env, latest_ticket):
    with env.sessions() as db:
        db.add_all([
            ApplicationStage(application_id="a-flown", stage=13, attempt=1, data={"travelDate": "2026-11-08"},
                             completed_at=datetime(2026, 11, 2, tzinfo=timezone.utc)),
            ApplicationStage(application_id="a-flown", stage=13, attempt=2,
                             data={} if latest_ticket == "undated" else {"travelDate": "2026-11-09"},
                             completed_at=datetime(2026, 11, 3, 20, tzinfo=timezone.utc),
                             reopened_reason="Ticket amended" if latest_ticket == "reopened" else None),
        ])
        db.commit()

    travel = get(env, process="history", travelled="true")["rows"]
    assert [(row["movementDay"], row["status"]) for row in travel] == (
        [("2026-11-09" if latest_ticket == "valid" else None, "Travelled")])
    assert get(env, process="history", travelled="true", to="2026-11-08")["total"] == 0
    stages = get(env, process="history", stage=13, q="Flown Person")["rows"]
    assert stages and all(not row["travelled"] for row in stages)


def test_history_counts_only_dated_milestones_and_credits_recorded_recruiter(env):
    env.actor = SimpleNamespace(id="manager", role=Role.manager)
    with env.sessions() as db:
        offer = db.query(ApplicationStage).filter_by(application_id="a-jaya", stage=5).one()
        offer.completed_by = "manager"
        db.commit()

    report = get(env, process="history", q="Jaya")
    assert report["counts"] == {"selected": 4, "offers": 1, "signedOffers": 1, "passports": 1, "visas": 1}
    mine = get(env, process="history", q="Jaya", ownerId="manager")
    assert mine["counts"]["offers"] == 1
    assert mine["rows"][0]["ownerId"] == "manager"
    assert get(env, process="history", q="Jaya", ownerId="staff")["counts"]["offers"] == 0
