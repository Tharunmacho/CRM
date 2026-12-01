"""Add candidate must not end in the browser's bare "Failed to fetch" for a recruiter.

Two server-side causes are covered:
- an unexpected exception answered with a text 500 that carried no CORS headers (the browser hides such a reply and says "Failed to fetch");
- an upload that held the global assignment-cursor lock while it wrote the file to storage, so every recruiter's "Save candidate"
  queued behind other people's uploads until the browser gave up.
"""
import io
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.api.routers import candidates as candidates_route
from app.api.routers import document_jobs
from app.core.deps import current_user
from app.db import models as m
from app.db.session import get_db
from test_candidate_workflows import db  # noqa: F401  (fixture: users admin, a, b = staff)
from test_database_naming import schema_database  # noqa: F401  (fixture)


def staff_client(db, who="a"):
    app = FastAPI()
    app.include_router(candidates_route.router)
    app.include_router(document_jobs.router)
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[current_user] = lambda: db.get(m.User, who)
    return TestClient(app)


def test_an_unexpected_error_is_a_json_answer_that_still_carries_the_cors_headers():
    from app.core.config import get_settings
    from app.main import app

    origin = get_settings().cors_origin_list[0]

    def boom():
        raise RuntimeError("synthetic failure inside a route")

    app.add_api_route("/api/_boom_for_test", boom, methods=["GET"])
    try:
        # No `with`: the startup hook would try to reach a database, and this test needs none.
        response = TestClient(app, raise_server_exceptions=False).get("/api/_boom_for_test", headers={"Origin": origin})
    finally:
        app.router.routes[:] = [route for route in app.router.routes if getattr(route, "path", "") != "/api/_boom_for_test"]
    assert response.status_code == 500
    assert response.headers["access-control-allow-origin"] == origin
    assert response.headers["access-control-allow-credentials"] == "true"
    assert "Please try again" in response.json()["detail"]
    assert "synthetic" not in response.text  # nothing internal leaks to the page


def test_a_recruiter_adds_a_candidate_with_a_first_document_and_owns_it(db, monkeypatch):
    stored = {}
    monkeypatch.setattr(document_jobs, "put_bytes", lambda settings, key, data, content_type="": stored.setdefault(key, data) and key)
    api = staff_client(db, "a")
    group = str(uuid4())
    png = b"\x89PNG\r\n\x1a\n" + b"0" * 64
    uploaded = api.post("/api/ocr/jobs", data={"kind": "photo", "group_id": group}, files={"file": ("photo.png", io.BytesIO(png), "image/png")})
    assert uploaded.status_code == 202, uploaded.text
    created = api.post("/api/candidates", json={"name": "Recruiter Added", "phone": "9000000321", "intake_group_id": group})
    assert created.status_code == 201, created.text
    assert created.json()["ownerId"] == "a"
    # the same upload sent again (a retry after a lost answer) returns the job it already has instead of failing or duplicating
    again = api.post("/api/ocr/jobs", data={"kind": "photo", "group_id": group}, files={"file": ("photo.png", io.BytesIO(png), "image/png")})
    assert again.status_code in (200, 202) and again.json()["id"] == uploaded.json()["id"]
    assert len(stored) == 1


def test_the_file_is_stored_before_the_global_lock_is_taken(db, monkeypatch):
    order = []
    monkeypatch.setattr(document_jobs, "put_bytes", lambda settings, key, data, content_type="": order.append("store") or key)
    real_lock = document_jobs.lock_assignment_cursor
    monkeypatch.setattr(document_jobs, "lock_assignment_cursor", lambda session: order.append("lock") or real_lock(session))
    api = staff_client(db, "a")
    response = api.post("/api/ocr/jobs", data={"kind": "photo", "group_id": str(uuid4())},
                        files={"file": ("p.png", io.BytesIO(b"\x89PNG\r\n\x1a\n" + b"1" * 32), "image/png")})
    assert response.status_code == 202, response.text
    assert order[:2] == ["store", "lock"], order


def test_a_refused_upload_does_not_leave_its_stored_original_behind(db, monkeypatch):
    removed = []
    monkeypatch.setattr(document_jobs, "put_bytes", lambda settings, key, data, content_type="": key)
    monkeypatch.setattr(document_jobs, "delete_bytes", lambda settings, key: removed.append(key))

    def refuse(*args, **kwargs):
        raise HTTPException(409, "This upload was already reviewed.")

    monkeypatch.setattr(document_jobs, "ensure_single_person_source", refuse)
    api = staff_client(db, "a")
    response = api.post("/api/ocr/jobs", data={"kind": "photo", "group_id": str(uuid4())},
                        files={"file": ("p.png", io.BytesIO(b"\x89PNG\r\n\x1a\n" + b"2" * 32), "image/png")})
    assert response.status_code == 409
    assert len(removed) == 1 and removed[0].startswith("manual/a/")
