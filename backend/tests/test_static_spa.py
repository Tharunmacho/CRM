"""Public SPA files stay inside their build directory; no DB or providers used."""
import importlib.util
from pathlib import Path
from urllib.parse import quote
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest

from app.core.config import Settings


@pytest.fixture
def web(tmp_path):
    public = tmp_path / "static"
    (public / "assets").mkdir(parents=True)
    (public / "fonts").mkdir()
    (public / "index.html").write_text("<html>Synthetic CRM shell</html>", encoding="utf-8")
    (public / "assets" / "app.js").write_text("window.synthetic = true", encoding="utf-8")
    (public / "fonts" / "poppins.woff2").write_bytes(b"synthetic-font")
    private = tmp_path / "private-probe.txt"
    private.write_text("synthetic-private-evidence", encoding="utf-8")
    settings = Settings(_env_file=None, database_url="postgresql+psycopg://unused@127.0.0.1:1/static_tests",
                        static_dir=str(public), storage_dir=str(tmp_path / "uploads"), redis_url=None)
    # Load a separate actual main module so its static mount uses this fixture;
    # don't replace app.main or change routes used by the other test modules.
    spec = importlib.util.spec_from_file_location("app._static_spa_test", Path(__file__).parents[1] / "app" / "main.py")
    module = importlib.util.module_from_spec(spec)
    with patch("app.core.config.get_settings", return_value=settings):
        spec.loader.exec_module(module)
    # Not entering TestClient's context deliberately avoids startup workers/DB.
    with patch.object(module.engine, "connect", side_effect=AssertionError("Static requests must not open a database connection")):
        client = TestClient(module.app)
        try:
            yield client, public, private
        finally:
            client.close()


@pytest.mark.parametrize("route", ["/", "/dashboard", "/candidates/example", "/attendance?date=2026-10-21"])
def test_spa_navigation_returns_the_public_shell(web, route):
    client, _, _ = web
    response = client.get(route)
    assert response.status_code == 200
    assert response.text == "<html>Synthetic CRM shell</html>"


@pytest.mark.parametrize("route,body", [("/assets/app.js", b"window.synthetic = true"),
                                       ("/fonts/poppins.woff2", b"synthetic-font")])
def test_built_assets_and_public_fonts_are_served(web, route, body):
    response = web[0].get(route)
    assert response.status_code == 200
    assert response.content == body


@pytest.mark.parametrize("route", ["/%2e%2e/private-probe.txt", "/..%2fprivate-probe.txt",
                                    "/fonts/%2e%2e/%2e%2e/private-probe.txt",
                                    "/%2e%2e%5cprivate-probe.txt",
                                    "/assets/%2e%2e/%2e%2e/private-probe.txt"])
def test_encoded_traversal_cannot_return_private_sibling_files(web, route):
    response = web[0].get(route)
    assert response.status_code == 404
    assert b"synthetic-private-evidence" not in response.content


def test_absolute_path_cannot_replace_the_public_root(web):
    client, _, private = web
    # Preserve the encoded leading slash or drive prefix through HTTP routing.
    route = "/" + quote(str(private.resolve()), safe="")
    response = client.get(route)
    assert response.status_code == 404
    assert b"synthetic-private-evidence" not in response.content


@pytest.mark.parametrize("relative", ["leaked.txt", "fonts/leaked.txt", "assets/leaked.txt", "index.html"])
def test_symlinks_cannot_expose_files_outside_the_public_root(web, relative):
    client, public, private = web
    link = public / relative
    if link.exists():
        link.unlink()
    try:
        link.symlink_to(private)
    except OSError as error:
        if getattr(error, "winerror", None) == 1314:
            pytest.skip("Windows requires symlink privilege for this regression")
        raise
    response = client.get("/dashboard" if relative == "index.html" else "/" + relative)
    assert response.status_code == 404
    assert b"synthetic-private-evidence" not in response.content


# ---------------------------------------------------------------- pre-compressed files and conditional requests

BUNDLE = ("export const synthetic = 'bundle';\n" * 80).encode()


def _with_sidecars(public, *, br=b"synthetic-brotli-bytes"):
    import gzip

    asset = public / "assets" / "app-abc123.js"
    asset.write_bytes(BUNDLE)
    (public / "assets" / "app-abc123.js.br").write_bytes(br)
    (public / "assets" / "app-abc123.js.gz").write_bytes(gzip.compress(BUNDLE))
    return asset


def test_brotli_is_preferred_and_sent_as_is_with_the_original_content_type(web):
    client, public, _ = web
    _with_sidecars(public)
    response = client.get("/assets/app-abc123.js", headers={"accept-encoding": "gzip, deflate, br"})
    assert response.status_code == 200
    assert response.headers["content-encoding"] == "br"
    assert response.content == b"synthetic-brotli-bytes"
    assert response.headers["content-type"].startswith(("text/javascript", "application/javascript"))
    assert response.headers["vary"] == "Accept-Encoding"
    assert response.headers["cache-control"] == "public, max-age=31536000, immutable"
    assert int(response.headers["content-length"]) == len(b"synthetic-brotli-bytes")


def test_gzip_copy_is_used_when_the_browser_does_not_take_brotli(web):
    client, public, _ = web
    _with_sidecars(public)
    for accept in ("gzip", "gzip, deflate", "br;q=0, gzip"):
        response = client.get("/assets/app-abc123.js", headers={"accept-encoding": accept})
        assert response.headers["content-encoding"] == "gzip", accept
        assert response.content == BUNDLE  # httpx has already decoded the gzip body


def test_plain_file_is_sent_when_no_compression_is_accepted_and_still_varies(web):
    client, public, _ = web
    _with_sidecars(public)
    response = client.get("/assets/app-abc123.js", headers={"accept-encoding": "identity"})
    assert "content-encoding" not in response.headers
    assert response.content == BUNDLE
    assert response.headers["vary"] == "Accept-Encoding"


def test_each_encoding_has_its_own_etag_and_a_matching_one_gets_an_empty_304(web):
    client, public, _ = web
    _with_sidecars(public)
    first = client.get("/assets/app-abc123.js", headers={"accept-encoding": "br"})
    plain = client.get("/assets/app-abc123.js", headers={"accept-encoding": "identity"})
    assert first.headers["etag"] != plain.headers["etag"]
    again = client.get("/assets/app-abc123.js", headers={"accept-encoding": "br", "if-none-match": first.headers["etag"]})
    assert again.status_code == 304 and again.content == b""
    assert again.headers["etag"] == first.headers["etag"]
    assert again.headers["cache-control"] == "public, max-age=31536000, immutable"
    assert again.headers["vary"] == "Accept-Encoding"
    other = client.get("/assets/app-abc123.js", headers={"accept-encoding": "br", "if-none-match": plain.headers["etag"]})
    assert other.status_code == 200


def test_if_modified_since_is_honoured_only_without_if_none_match(web):
    client, public, _ = web
    _with_sidecars(public)
    first = client.get("/assets/app-abc123.js", headers={"accept-encoding": "identity"})
    since = {"accept-encoding": "identity", "if-modified-since": first.headers["last-modified"]}
    assert client.get("/assets/app-abc123.js", headers=since).status_code == 304
    assert client.get("/assets/app-abc123.js", headers={**since, "if-none-match": '"stale"'}).status_code == 200


def test_a_range_request_is_answered_from_the_plain_file(web):
    client, public, _ = web
    _with_sidecars(public)
    response = client.get("/assets/app-abc123.js", headers={"accept-encoding": "br", "range": "bytes=0-9"})
    assert response.status_code == 206
    assert "content-encoding" not in response.headers
    assert response.content == BUNDLE[:10]


def test_a_rebuilt_file_is_not_answered_from_an_older_copy(web):
    import os

    client, public, _ = web
    asset = _with_sidecars(public)
    old = asset.stat().st_mtime - 60
    for suffix in (".br", ".gz"):
        os.utime(asset.with_name(asset.name + suffix), (old, old))
    response = client.get("/assets/app-abc123.js", headers={"accept-encoding": "br, gzip"})
    assert "content-encoding" not in response.headers or response.headers["content-encoding"] == "gzip"
    assert response.content == BUNDLE and response.content != b"synthetic-brotli-bytes"


def test_a_compressed_copy_that_links_outside_the_build_is_never_served(web):
    client, public, private = web
    asset = public / "assets" / "app-abc123.js"
    asset.write_bytes(BUNDLE)
    try:
        (public / "assets" / "app-abc123.js.br").symlink_to(private)
    except OSError as error:
        if getattr(error, "winerror", None) == 1314:
            pytest.skip("Windows requires symlink privilege for this regression")
        raise
    response = client.get("/assets/app-abc123.js", headers={"accept-encoding": "br"})
    assert response.content == BUNDLE
    assert b"synthetic-private-evidence" not in response.content


def test_a_file_without_copies_is_still_compressed_on_the_fly_for_gzip_browsers(web):
    client, public, _ = web
    (public / "assets" / "lone.js").write_bytes(BUNDLE)
    response = client.get("/assets/lone.js", headers={"accept-encoding": "gzip"})
    assert response.headers["content-encoding"] == "gzip"
    assert response.content == BUNDLE
    assert "vary" in response.headers


def test_a_missing_asset_is_a_404_not_the_html_shell(web):
    client, _, _ = web
    response = client.get("/assets/gone-abc123.js")
    assert response.status_code == 404
    assert b"Synthetic CRM shell" not in response.content


def test_the_shell_is_revalidated_with_an_etag_and_served_compressed(web):
    client, public, _ = web
    page = b"<html>" + b"Synthetic CRM shell " * 60 + b"</html>"
    (public / "index.html").write_bytes(page)
    import gzip

    (public / "index.html.gz").write_bytes(gzip.compress(page))
    first = client.get("/dashboard", headers={"accept-encoding": "gzip"})
    assert first.status_code == 200 and first.content == page
    assert first.headers["content-encoding"] == "gzip"
    assert first.headers["cache-control"] == "no-cache"
    again = client.get("/candidates/42", headers={"accept-encoding": "gzip", "if-none-match": first.headers["etag"]})
    assert again.status_code == 304 and again.content == b""
    assert again.headers["cache-control"] == "no-cache"


def test_public_files_keep_a_day_in_the_cache_and_answer_a_conditional_request(web):
    client, _, _ = web
    first = client.get("/fonts/poppins.woff2")
    assert first.headers["cache-control"].startswith("public, max-age=86400")
    assert "vary" not in first.headers  # no copies, so the reply does not depend on Accept-Encoding
    again = client.get("/fonts/poppins.woff2", headers={"if-none-match": first.headers["etag"]})
    assert again.status_code == 304


def test_head_requests_work_for_the_shell_and_for_assets(web):
    client, public, _ = web
    _with_sidecars(public)
    shell = client.head("/")
    assert shell.status_code == 200 and shell.content == b""
    asset = client.head("/assets/app-abc123.js", headers={"accept-encoding": "br"})
    assert asset.status_code == 200 and asset.headers["content-encoding"] == "br"


def test_fonts_and_images_get_the_types_browsers_require(web):
    client, public, _ = web
    (public / "logo.webp").write_bytes(b"synthetic-image")
    assert client.get("/fonts/poppins.woff2").headers["content-type"] == "font/woff2"
    assert client.get("/logo.webp").headers["content-type"] == "image/webp"
