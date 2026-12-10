"""New job saves against the guarded disposable PostgreSQL fixture."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from sqlalchemy import func, select

from app.db.models import AuditEntry, Designation, Notification, Order
from test_database_naming import schema_database  # noqa: F401
from test_master_data import desk, post, setup_order  # noqa: F401


def client_job(company, title, **terms):
    return {"title": title, "order": {"companyId": company["id"], "currency": "AED", **terms}}


def competing_posts(desk, first, second):
    ready = Barrier(2)

    def submit(payload):
        ready.wait(timeout=10)
        return desk.client.post("/api/orders/new-job", json=payload)

    with ThreadPoolExecutor(max_workers=2) as pool:
        return list(pool.map(submit, (first, second)))


def test_competing_wizards_create_one_title_job_audit_and_notice(desk):
    client = post(desk, "clients", {"name": "Contact", "staffIds": ["manager"], "company": {"name": "Employer"}})
    company = client["company"]
    results = competing_posts(desk, client_job(company, "Pipe  Fitter"), client_job(company, " pipe FITTER "))
    assert sorted(r.status_code for r in results) == [201, 409]
    assert "already has" in next(r for r in results if r.status_code == 409).json()["detail"]
    saved = next(r for r in results if r.status_code == 201).json()
    with desk.sessions() as db:
        for model in (Designation, Order):
            assert db.scalar(select(func.count()).select_from(model)) == 1
        actions = db.scalars(select(AuditEntry.action).where(AuditEntry.entity_type.in_(("designation", "order")))).all()
        assert sorted(actions) == ["Created designation", "Created order"]
        notices = db.scalars(select(Notification).where(Notification.kind == "job")).all()
        assert [(n.user_id, n.link_to) for n in notices] == [("manager", "/orders/" + saved["id"])]


def test_competing_companies_share_one_new_title(desk):
    first = post(desk, "clients", {"name": "First", "company": {"name": "First Co"}})["company"]
    second = post(desk, "clients", {"name": "Second", "company": {"name": "Second Co"}})["company"]
    results = competing_posts(desk, client_job(first, "Trade Supervisor"), client_job(second, "Trade\u00a0 SUPERVISOR"))
    assert [r.status_code for r in results] == [201, 201]
    assert len({r.json()["designationId"] for r in results}) == 1
    assert {r.json()["companyId"] for r in results} == {first["id"], second["id"]}


def test_live_check_covers_legacy_titles_and_allows_distinct_general_orders(desk):
    _, company, title, first, terms = setup_order(desk)
    other = post(desk, "designations", {"title": "WELDER"})
    path = "/api/orders/new-job"
    wizard = client_job(company, other["title"], designationId=other["id"])
    assert desk.client.put("/api/orders/" + first["id"], json={**terms, "status": "on_hold"}).status_code == 200
    assert desk.client.post(path, json=wizard).status_code == 409
    assert desk.client.put("/api/orders/" + first["id"], json={**terms, "status": "closed"}).status_code == 200
    assert post(desk, "orders/new-job", wizard)["designationId"] == other["id"]
    assert post(desk, "orders", terms)["designationId"] == title["id"]
    assert post(desk, "orders", terms)["designationId"] == title["id"]


@pytest.mark.parametrize("new_title", [False, True])
def test_invalid_order_rolls_back_title_and_audit(desk, new_title):
    _, _, title, order, terms = setup_order(desk)
    title_name = "Pipe fitter" if new_title else title["title"]
    if new_title:
        terms.pop("designationId")
    body = {"title": title_name, "order": {**terms, "status": "filled"}, "expectedOrder": order,
            "requirements": {"description": "New duties"}, "expectedRequirements": {"description": ""}}
    response = desk.client.put("/api/orders/" + order["id"] + "/job-details", json=body)
    assert response.status_code == 409 and "every opening" in response.json()["detail"]
    with desk.sessions() as db:
        assert db.get(Designation, title["id"]).description is None
        assert db.scalar(select(func.count()).select_from(Designation)) == 1
        assert db.get(Order, order["id"]).designation_id == title["id"]
        assert db.scalar(select(func.count()).select_from(AuditEntry).where(AuditEntry.entity_type == "designation")) == 1


def test_failed_wizard_does_not_leave_title_or_audit(desk):
    response = desk.client.post("/api/orders/new-job", json=client_job({"id": "missing"}, "Pipe fitter"))
    assert response.status_code == 404
    with desk.sessions() as db:
        for model in (Designation, Order, AuditEntry, Notification):
            assert db.scalar(select(func.count()).select_from(model)) == 0


def test_details_can_move_to_a_new_title_and_save_order_fields(desk):
    _, _, original, order, terms = setup_order(desk)
    terms.pop("designationId")
    body = {"title": "Pipe fitter", "expectedOrder": order,
            "order": {**terms, "salary": 1500, "educationRequirement": "Trade diploma"},
            "requirements": {"requiredSkills": ["Threading"], "minExperience": 2}}
    response = desk.client.put("/api/orders/" + order["id"] + "/job-details", json=body)
    assert response.status_code == 200, response.text
    saved = response.json()
    assert saved["salary"] == 1500 and saved["educationRequirement"] == "Trade diploma"
    assert saved["designationId"] != original["id"]
    with desk.sessions() as db:
        title = db.get(Designation, saved["designationId"])
        assert (title.title, title.required_skills, title.min_experience) == ("Pipe fitter", ["Threading"], 2)
        assert db.get(Designation, original["id"]).required_skills == []


def test_details_detect_stale_order_and_shared_requirements_independently(desk):
    _, _, title, first, terms = setup_order(desk)
    second = post(desk, "orders", terms)
    first_path = "/api/orders/" + first["id"] + "/job-details"
    second_path = "/api/orders/" + second["id"] + "/job-details"
    body = {"title": title["title"], "order": {**terms, "salary": 1400}, "expectedOrder": first,
            "requirements": {"description": "First duties"}, "expectedRequirements": {"description": ""}}
    saved = desk.client.put(first_path, json=body)
    assert saved.status_code == 200 and saved.json()["salary"] == 1400
    stale_order = desk.client.put(first_path, json={**body, "order": {**terms, "salary": 1800}})
    assert stale_order.status_code == 409 and "job changed" in stale_order.json()["detail"]
    stale_shared = desk.client.put(second_path, json={**body, "expectedOrder": second, "requirements": {"description": "Second duties"}})
    assert stale_shared.status_code == 409 and "requirements changed" in stale_shared.json()["detail"]
    with desk.sessions() as db:
        assert db.get(Order, second["id"]).salary == 1200.50
        assert db.get(Designation, title["id"]).description == "First duties"
    order_only = desk.client.put(second_path, json={"title": title["title"], "order": {**terms, "salary": 1800}, "expectedOrder": second})
    assert order_only.status_code == 200 and order_only.json()["salary"] == 1800
    with desk.sessions() as db:
        assert db.get(Designation, title["id"]).description == "First duties"


def test_created_jobs_carry_the_typed_requirements_once_and_refuse_a_title_changed_meanwhile(desk):
    first = post(desk, "clients", {"name": "First", "company": {"name": "First Co"}})["company"]
    second = post(desk, "clients", {"name": "Second", "company": {"name": "Second Co"}})["company"]
    third = post(desk, "clients", {"name": "Third", "company": {"name": "Third Co"}})["company"]
    wanted = {"description": "Pipe work", "requiredSkills": ["Threading"], "minExperience": 2}
    new = {**client_job(first, "Pipe fitter", openings=4, salary=1500), "requirements": wanted}
    saved = post(desk, "orders/new-job", new)
    assert (saved["openings"], saved["salary"]) == (4, 1500)
    # The second client's job (a retry, or the next client of the same form) finds the title as typed and adds no copy.
    again = post(desk, "orders/new-job", {**new, "order": {**new["order"], "companyId": second["id"]}})
    assert again["designationId"] == saved["designationId"]
    with desk.sessions() as db:
        title = db.get(Designation, saved["designationId"])
        assert (title.description, title.required_skills, title.min_experience) == ("Pipe work", ["Threading"], 2)
        assert db.scalar(select(func.count()).select_from(Designation)) == 1
    stale = {**client_job(third, "Pipe fitter", designationId=saved["designationId"]),
             "requirements": {**wanted, "minExperience": 5}, "expectedRequirements": {"description": "Old duties"}}
    response = desk.client.post("/api/orders/new-job", json=stale)
    assert response.status_code == 409 and "requirements changed" in response.json()["detail"]
    current = {**stale, "expectedRequirements": wanted}
    assert post(desk, "orders/new-job", current)["designationId"] == saved["designationId"]
    with desk.sessions() as db:
        assert db.get(Designation, saved["designationId"]).min_experience == 5
        assert db.scalar(select(func.count()).select_from(Order)) == 3
