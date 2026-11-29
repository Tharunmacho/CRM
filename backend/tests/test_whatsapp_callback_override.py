"""Meta's per-WABA webhook override sends the Care India numbers to https://bot.<domain>/webhook, because the Meta app's default callback
belongs to another CRM. The bare /webhook is the same verified callback as /api/whatsapp/webhook. A signed event for a number this CRM does
not own is acknowledged with 200 (Meta must never retry it) and logged by its ids only (pure unit tests, no database)."""
import hashlib
import hmac
import json
import logging
import os
from pathlib import Path
import subprocess
import sys

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from app.core.config import Settings

BACKEND = Path(__file__).resolve().parents[1]
SECRET = "synthetic-app-secret"


@pytest.fixture(autouse=True)
def no_override_token_in_the_environment(monkeypatch):
    monkeypatch.delenv("WA_VERIFY_TOKEN", raising=False)
    monkeypatch.delenv("WHATSAPP_VERIFY_TOKEN", raising=False)


def settings(**over):
    return Settings(_env_file=None, **{"whatsapp_enabled": True, "whatsapp_phone_number_id": "12345", "whatsapp_business_account_id": "555",
                                       "whatsapp_app_secret": SECRET, "whatsapp_verify_token": "synthetic-verify", **over})


def change(phone=None, field="messages"):
    value = {"metadata": {"phone_number_id": phone, "display_phone_number": "+91 00000 00000"}, "messages": []} if phone else {"event": "x"}
    return {"field": field, "value": value}


def signed(event):
    body = json.dumps(event).encode()
    return body, {"X-Hub-Signature-256": "sha256=" + hmac.new(SECRET.encode(), body, hashlib.sha256).hexdigest()}


def client_for(monkeypatch, profile, routed=None):
    from app.api.routers import whatsapp
    from app.services.whatsapp_chat import payload_dict, payload_list
    monkeypatch.setattr(whatsapp, "get_settings", lambda: profile)
    def receive(db, event, current):   # stands in for the database receipt: counts the changes for `current`'s number
        (routed if routed is not None else []).append(current.whatsapp_phone_number_id)
        return sum(payload_dict(payload_dict(payload_dict(item).get("value")).get("metadata")).get("phone_number_id") == current.whatsapp_phone_number_id
                   for entry in payload_list(event.get("entry")) for item in payload_list(payload_dict(entry).get("changes")))
    monkeypatch.setattr(whatsapp, "receive_chat_payload", receive)
    app = FastAPI()
    app.include_router(whatsapp.router)
    app.include_router(whatsapp.callback_router)
    app.dependency_overrides[whatsapp.get_db] = lambda: object()
    return TestClient(app)


def test_the_bare_webhook_answers_only_a_correct_subscribe_handshake(monkeypatch):
    with client_for(monkeypatch, settings()) as client:
        ok = client.get("/webhook", params={"hub.mode": "subscribe", "hub.verify_token": "synthetic-verify", "hub.challenge": "12345"})
        assert (ok.status_code, ok.text, ok.headers["content-type"].split(";")[0]) == (200, "12345", "text/plain")
        for mode, token in [("subscribe", "wrong"), ("unsubscribe", "synthetic-verify"), ("subscribe", "")]:
            assert client.get("/webhook", params={"hub.mode": mode, "hub.verify_token": token, "hub.challenge": "12345"}).status_code == 403
    with client_for(monkeypatch, settings(whatsapp_enabled=False)) as client:
        params = {"hub.mode": "subscribe", "hub.verify_token": "synthetic-verify", "hub.challenge": "12345"}
        assert client.get("/webhook", params=params).status_code == 403


def test_the_bare_webhook_receives_signed_deliveries_like_the_api_path(monkeypatch):
    routed = []
    body, headers = signed({"object": "whatsapp_business_account", "entry": [{"id": "555", "changes": [change("12345")]}]})
    with client_for(monkeypatch, settings(), routed) as client:
        assert client.post("/webhook", content=body).status_code == 401
        assert not routed
        assert client.post("/webhook", content=body, headers=headers).json() == {"received": 1}
        assert client.post("/api/whatsapp/webhook", content=body, headers=headers).json() == {"received": 1}
    assert routed == ["12345", "12345"]


def test_events_for_numbers_this_crm_does_not_own_are_acknowledged_and_logged(monkeypatch, caplog):
    profile = settings(whatsapp_secondary_phone_number_id="67890", whatsapp_secondary_business_account_id="556",
                       whatsapp_secondary_access_token="access", whatsapp_secondary_app_secret=SECRET, whatsapp_secondary_verify_token="verify")
    body, headers = signed({"object": "whatsapp_business_account", "entry": [
        {"id": "555", "changes": [change("12345"), change(field="message_template_status_update")]},
        {"id": "556", "changes": [change("67890")]},
        {"id": "888", "changes": [change("99999"), change(field="account_update")]},
    ]})
    with caplog.at_level(logging.WARNING), client_for(monkeypatch, profile) as client:
        response = client.post("/webhook", content=body, headers=headers)
    assert (response.status_code, response.json()) == (200, {"received": 2})
    ignored = [record.getMessage() for record in caplog.records if "ignored" in record.getMessage()]
    assert len(ignored) == 2
    assert "888" in ignored[0] and "99999" in ignored[0] and "messages" in ignored[0]
    assert "888" in ignored[1] and "account_update" in ignored[1]
    assert not any(own in line for line in ignored for own in ("12345", "67890", "555", "556"))


def test_a_refused_signature_is_logged_with_the_ids_it_claims(monkeypatch, caplog):
    """Another Meta app's deliveries are signed with its own secret: without this line a 401 to Meta leaves no trace at all."""
    body = json.dumps({"object": "whatsapp_business_account", "entry": [{"id": "556", "changes": [change("67890")]}]}).encode()
    with caplog.at_level(logging.INFO), client_for(monkeypatch, settings()) as client:
        assert client.post("/webhook", content=body, headers={"X-Hub-Signature-256": "sha256=" + "0" * 64}).status_code == 401
        assert client.post("/webhook", content=b"not json").status_code == 401
    refused = [record for record in caplog.records if "signature" in record.getMessage()]
    assert [record.levelno for record in refused] == [logging.WARNING, logging.WARNING]
    assert "WABA 556" in refused[0].getMessage() and "phone number ID 67890" in refused[0].getMessage()
    assert "unreadable" in refused[1].getMessage()


def test_an_accepted_delivery_is_logged_by_its_ids_and_count(monkeypatch, caplog):
    body, headers = signed({"object": "whatsapp_business_account", "entry": [{"id": "555", "changes": [change("12345")]}]})
    with caplog.at_level(logging.INFO), client_for(monkeypatch, settings()) as client:
        assert client.post("/webhook", content=body, headers=headers).json() == {"received": 1}
    accepted = [record.getMessage() for record in caplog.records if "accepted" in record.getMessage()]
    assert accepted == ["WhatsApp webhook: accepted a delivery (WABA 555, phone number ID 12345, field messages); 1 new message(s) stored."]


def test_odd_shaped_events_never_fail_the_delivery(monkeypatch, caplog):
    body, headers = signed({"object": "whatsapp_business_account", "entry": [
        None, "x", {"id": 888, "changes": None}, {"changes": [None, {"value": None}, {"value": {"metadata": "x"}}]},
    ]})
    with caplog.at_level(logging.WARNING), client_for(monkeypatch, settings()) as client:
        response = client.post("/webhook", content=body, headers=headers)
    assert (response.status_code, response.json()) == (200, {"received": 0})


def test_wa_verify_token_is_the_same_verify_token(monkeypatch):
    monkeypatch.setenv("WA_VERIFY_TOKEN", "from-wa")
    assert Settings(_env_file=None).whatsapp_verify_token == "from-wa"
    monkeypatch.setenv("WHATSAPP_VERIFY_TOKEN", "from-whatsapp")
    assert Settings(_env_file=None).whatsapp_verify_token == "from-wa"          # both set: the WA_ name, the one the override setup uses, wins
    monkeypatch.setenv("WA_VERIFY_TOKEN", "  ")
    assert Settings(_env_file=None).whatsapp_verify_token == "from-whatsapp"    # a blank pass-through is not a value
    assert "from-wa" not in repr(Settings(_env_file=None, wa_verify_token="from-wa"))


def test_the_deployed_app_serves_the_bare_webhook_ahead_of_the_spa(tmp_path):
    """A fresh interpreter, a built front end and only WA_VERIFY_TOKEN set: the acceptance test of the override, without a database."""
    static = tmp_path / "static"
    (static / "assets").mkdir(parents=True)
    (static / "index.html").write_text("<!doctype html><title>CRM</title>", encoding="utf-8")
    (tmp_path / "empty.env").write_text("", encoding="utf-8")
    env = {key: value for key, value in os.environ.items() if not key.startswith(("WHATSAPP_", "WA_"))}
    env.update(CRM_ENV_FILE=str(tmp_path / "empty.env"), STATIC_DIR=str(static), STORAGE_DIR=str(tmp_path / "uploads"), REDIS_URL="",
               WHATSAPP_ENABLED="true", WHATSAPP_PHONE_NUMBER_ID="12345", WHATSAPP_APP_SECRET=SECRET, WA_VERIFY_TOKEN="override-token")
    script = """
import json
from fastapi.testclient import TestClient
from app.main import app
client = TestClient(app)
def get(path, token):
    reply = client.get(path, params={"hub.mode": "subscribe", "hub.verify_token": token, "hub.challenge": "12345"})
    return [reply.status_code, reply.text]
print(json.dumps({"ok": get("/webhook", "override-token"), "wrong": get("/webhook", "wrong")[0],
                  "api": get("/api/whatsapp/webhook", "override-token"), "unsigned": client.post("/webhook", content=b"{}").status_code,
                  "spa": client.get("/candidates").text}))
"""
    result = subprocess.run([sys.executable, "-c", script], cwd=BACKEND, env=env, capture_output=True, text=True, timeout=180)
    assert result.returncode == 0, result.stderr[-2000:]
    answers = json.loads(result.stdout.strip().splitlines()[-1])
    assert answers == {"ok": [200, "12345"], "wrong": 403, "api": [200, "12345"], "unsigned": 401, "spa": "<!doctype html><title>CRM</title>"}
