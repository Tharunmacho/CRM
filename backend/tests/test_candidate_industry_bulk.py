"""A person sets (or clears) the Industry / sector of selected candidates: POST /api/candidates/industry-sector.

The value must be an active option of the industry_sector list; candidates the user may not edit are left alone and listed; the choice is
marked field_sources["industrySector"] = "manual" so the automatic hook never overwrites it. All people are synthetic. Needs TEST_DATABASE_URL.
"""
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.api.routers import data
from app.core.deps import current_user
from app.db import models as m
from app.db.session import get_db
from test_database_naming import _migrate, schema_database  # noqa: F401  (fixture)

URL = "/api/candidates/industry-sector"


@pytest.fixture
def env(schema_database):
    _migrate(schema_database, "head")
    with Session(schema_database, expire_on_commit=False) as db:
        db.add_all([m.User(id="admin", name="Admin", email="admin@example.test", role=m.Role.admin),
                    m.User(id="md", name="Manager", email="md@example.test", role=m.Role.manager),
                    m.User(id="a", name="Asha", email="a@example.test", role=m.Role.staff),
                    m.User(id="b", name="Ravi", email="b@example.test", role=m.Role.staff)])
        db.flush()
        for key, owner in (("c1", "a"), ("c2", "b"), ("c3", None), ("placed", "b"), ("mine-placed", "a")):
            db.add(m.Candidate(id=key, ref=key.upper(), name=f"Person {key}", phone="9000000001", source="walk_in", owner_id=owner,
                               skills=[], designations=[], field_sources={"screening.jobPreference": "manual"}))
        db.add(m.Client(id="client", name="Contact"))
        db.flush()
        db.add(m.Company(id="company", client_id="client", name="Employer"))
        db.add(m.Designation(id="designation", title="Welder"))
        db.flush()
        db.add(m.Order(id="order", ref="ORD-1", company_id="company", designation_id="designation", openings=3))
        db.flush()
        for key in ("placed", "mine-placed"):
            db.add(m.Application(id=f"app-{key}", candidate_id=key, order_id="order", owner_id="b", status=m.ApplicationStatus.active))
        db.commit()
        app = FastAPI()
        app.include_router(data.router)
        app.dependency_overrides[get_db] = lambda: db
        who = {"id": "admin"}
        app.dependency_overrides[current_user] = lambda: db.get(m.User, who["id"])
        with TestClient(app) as client:
            yield SimpleNamespace(db=db, client=client, who=who)


def act_as(env, user_id):
    env.who["id"] = user_id
    env.db.expire_all()


def sector_of(env, candidate_id):
    env.db.expire_all()
    row = env.db.get(m.Candidate, candidate_id)
    return row.industry_sector, (row.field_sources or {}).get("industrySector")


def test_admin_sets_the_sector_and_it_is_marked_as_set_by_a_person(env):
    act_as(env, "md")
    answer = env.client.post(URL, json={"candidateIds": ["c1", "c2", "placed", "c1"], "sector": "MEP"})
    assert answer.status_code == 200, answer.text
    assert answer.json()["updated"] == 3 and answer.json()["refused"] == [] and answer.json()["sector"] == "MEP"
    for key in ("c1", "c2", "placed"):
        assert sector_of(env, key) == ("MEP", "manual")
    assert sector_of(env, "c3") == (None, None)
    # Other provenance in field_sources is kept.
    assert env.db.get(m.Candidate, "c1").field_sources["screening.jobPreference"] == "manual"
    audits = list(env.db.scalars(select(m.AuditEntry).where(m.AuditEntry.action == "Industry / sector set")))
    assert sorted(row.entity_id for row in audits) == ["c1", "c2", "placed"] and audits[0].meta["to"] == "MEP"
    summary = env.db.scalar(select(m.AuditEntry).where(m.AuditEntry.action == "Set industry / sector"))
    assert summary.meta["candidateIds"] == ["c1", "c2", "placed"]


def test_null_clears_and_still_marks_manual(env):
    act_as(env, "admin")
    assert env.client.post(URL, json={"candidateIds": ["c1"], "sector": "Healthcare"}).status_code == 200
    answer = env.client.post(URL, json={"candidateIds": ["c1"], "sector": None})
    assert answer.status_code == 200 and answer.json()["updated"] == 1
    assert sector_of(env, "c1") == (None, "manual")


def test_an_unknown_or_inactive_sector_is_refused(env):
    act_as(env, "admin")
    assert env.client.post(URL, json={"candidateIds": ["c1"], "sector": "Space Travel"}).status_code == 422
    env.db.execute(update(m.FormOption).where(m.FormOption.category == "industry_sector", m.FormOption.value == "MEP").values(is_active=False))
    env.db.commit()
    assert env.client.post(URL, json={"candidateIds": ["c1"], "sector": "MEP"}).status_code == 422
    # The value of another list is not an industry either.
    assert env.client.post(URL, json={"candidateIds": ["c1"], "sector": "English"}).status_code == 422
    assert sector_of(env, "c1") == (None, None)
    assert env.client.post(URL, json={"candidateIds": [], "sector": "Construction"}).status_code == 422
    assert env.client.post(URL, json={"candidateIds": ["c1", "nobody"], "sector": "Construction"}).status_code == 404


def test_a_recruiter_sets_data_bank_candidates_and_their_own_but_not_others_placed_ones(env):
    act_as(env, "a")
    answer = env.client.post(URL, json={"candidateIds": ["c1", "c2", "c3", "placed", "mine-placed"], "sector": "Construction"})
    assert answer.status_code == 200, answer.text
    body = answer.json()
    assert body["updated"] == 4
    assert [row["id"] for row in body["refused"]] == ["placed"] and "Ravi" in body["refused"][0]["reason"]
    for key in ("c1", "c2", "c3", "mine-placed"):
        assert sector_of(env, key) == ("Construction", "manual")
    assert sector_of(env, "placed") == (None, None)
    # Only candidates they may not edit: 403, nothing changes.
    refused = env.client.post(URL, json={"candidateIds": ["placed"], "sector": "MEP"})
    assert refused.status_code == 403 and "Ravi" in refused.json()["detail"]
    assert sector_of(env, "placed") == (None, None)


def test_the_automatic_hook_does_not_overwrite_a_persons_choice(env):
    from app.services import industry_sector
    industry_sector.install()
    act_as(env, "admin")
    assert env.client.post(URL, json={"candidateIds": ["c1"], "sector": "Healthcare"}).status_code == 200
    env.db.expire_all()
    row = env.db.get(m.Candidate, "c1")
    row.designations = ["Electrician"]   # would read as MEP
    env.db.commit()
    assert sector_of(env, "c1") == ("Healthcare", "manual")
