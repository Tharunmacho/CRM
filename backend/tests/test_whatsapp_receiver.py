"""The separate WhatsApp receiver (Dokploy service "Care India WhatsApp", docker-compose.whatsapp-receiver.yml) serves the CRM's own verified
webhook handlers on the paths Meta has been given: the bare /webhook of the WABA override, /whatsapp/webhook (the second line) and
/whatsapp/webhook/0159 (the primary line). Nothing else of the CRM is exposed (pure unit tests, no database)."""
from pathlib import Path
import subprocess
import sys

from fastapi.testclient import TestClient
import pytest

from app.core.config import Settings

BACKEND = Path(__file__).resolve().parents[1]


@pytest.fixture
def client(monkeypatch):
    monkeypatch.delenv("WA_VERIFY_TOKEN", raising=False)
    from app import whatsapp_receiver
    from app.api.routers import whatsapp
    settings = Settings(_env_file=None, whatsapp_enabled=True, whatsapp_phone_number_id="12345", whatsapp_app_secret="shared",
                        whatsapp_verify_token="first-verify", whatsapp_secondary_phone_number_id="67890",
                        whatsapp_secondary_access_token="access", whatsapp_secondary_app_secret="shared",
                        whatsapp_secondary_verify_token="second-verify", whatsapp_secondary_business_account_id="second",
                        whatsapp_tertiary_phone_number_id="2609", whatsapp_tertiary_access_token="third-access",
                        whatsapp_tertiary_app_secret="third-secret", whatsapp_tertiary_verify_token="third-verify",
                        whatsapp_tertiary_business_account_id="third")
    monkeypatch.setattr(whatsapp, "get_settings", lambda: settings)
    monkeypatch.setitem(whatsapp_receiver.app.dependency_overrides, whatsapp.get_db, lambda: object())
    return TestClient(whatsapp_receiver.app)


def handshake(client, path, token):
    reply = client.get(path, params={"hub.mode": "subscribe", "hub.verify_token": token, "hub.challenge": "12345"})
    return reply.status_code, reply.text


def test_each_path_answers_the_handshake_with_its_own_lines_token(client):
    assert handshake(client, "/webhook", "first-verify") == (200, "12345")
    assert handshake(client, "/whatsapp/webhook/0159", "first-verify") == (200, "12345")
    assert handshake(client, "/whatsapp/webhook", "second-verify") == (200, "12345")
    assert handshake(client, "/api/whatsapp/tertiary/webhook", "third-verify") == (200, "12345")
    assert handshake(client, "/api/whatsapp/tertiary/webhook", "second-verify")[0] == 403
    assert handshake(client, "/webhook", "second-verify")[0] == 403
    assert handshake(client, "/whatsapp/webhook", "first-verify")[0] == 403


def test_unsigned_deliveries_are_refused_on_every_path(client):
    for path in ("/webhook", "/whatsapp/webhook", "/whatsapp/webhook/0159", "/api/whatsapp/tertiary/webhook"):
        assert client.post(path, content=b"{}").status_code == 401


def test_the_receiver_exposes_nothing_else_of_the_crm(client):
    for path in ("/api/docs", "/api/health", "/api/whatsapp/webhook", "/candidates"):
        assert client.get(path).status_code == 404


def test_health_answers_once_the_database_does(client, monkeypatch):
    from app import whatsapp_receiver
    ran = []
    class Database:
        def connect(self): return self
        def __enter__(self): return self
        def __exit__(self, *error): return False
        def execute(self, statement): ran.append(str(statement))
    monkeypatch.setattr(whatsapp_receiver, "engine", Database())
    assert client.get("/health").json() == {"ok": True}
    assert ran == ["select 1"]


def test_the_receiver_starts_where_opencv_cannot_load():
    """Its slim image has opencv installed but not the system graphics libraries it links against, so `import cv2` fails there."""
    probe = """
import sys
class NoGraphicsLibraries:
    def find_spec(self, name, path=None, target=None):
        if name.split(".")[0] == "cv2":
            raise ImportError("libGL.so.1: cannot open shared object file")
sys.meta_path.insert(0, NoGraphicsLibraries())
import app.whatsapp_receiver
print(sorted(route.path for route in app.whatsapp_receiver.app.routes))
"""
    result = subprocess.run([sys.executable, "-c", probe], cwd=BACKEND, capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stderr[-2000:]
    assert result.stdout.strip().splitlines()[-1] == "['/api/whatsapp/tertiary/webhook', '/api/whatsapp/tertiary/webhook', '/health', '/webhook', '/webhook', '/whatsapp/webhook', '/whatsapp/webhook', '/whatsapp/webhook/0159', '/whatsapp/webhook/0159']"
