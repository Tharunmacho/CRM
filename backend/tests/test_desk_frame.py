"""The desk frame (encoded_response.Frame): compressed once, in pieces side by side, and finished per request.

A frame larger than one piece must still be a single ordinary gzip stream that decodes to the exact JSON object, with
each request's own last keys (the unread badge) appended, and its revision must cover those keys: a new badge is never
answered with 304.
"""

import gzip
import json
import random

from starlette.requests import Request

from app.services.encoded_response import _PIECE, Frame, JSONText


def request(**headers: str) -> Request:
    return Request({"type": "http", "method": "GET", "path": "/", "query_string": b"",
                    "headers": [(name.replace("_", "-").encode(), value.encode()) for name, value in headers.items()]})


def big_body() -> dict:
    rng = random.Random(9)
    rows = [{"id": f"row-{n}", "text": f"{rng.getrandbits(128):032x} é 中 \"quoted\" {n}", "n": rng.random(), "flag": n % 3 == 0}
            for n in range(120_000)]
    written = json.dumps([{"id": f"w-{n}", "v": n} for n in range(20_000)], separators=(",", ":"))
    return {"me": {"id": "u1"}, "rows": rows, "written": JSONText(written), "empty": []}


def test_a_frame_of_several_pieces_is_one_gzip_stream_that_decodes_to_the_object_and_its_tail():
    body = big_body()
    frame = Frame.of(body)
    assert frame.size > 2 * _PIECE  # three pieces, compressed side by side
    expected = {key: json.loads(value.text) if isinstance(value, JSONText) else value for key, value in body.items()}
    expected["inboxUnread"] = {"total": 3, "accounts": {"a": 3}}

    packed = frame.response(request(accept_encoding="gzip, deflate"), {"inboxUnread": {"total": 3, "accounts": {"a": 3}}})
    assert packed.status_code == 200 and packed.headers["content-encoding"] == "gzip"
    assert packed.headers["cache-control"] == "private, no-store" and packed.headers["vary"] == "Accept-Encoding"
    decoded = json.loads(gzip.decompress(packed.body))
    assert decoded == expected and list(decoded) == list(expected)

    plain = frame.response(request(), {"inboxUnread": {"total": 3, "accounts": {"a": 3}}})
    assert "content-encoding" not in plain.headers
    assert plain.body == gzip.decompress(packed.body)
    # Priming each piece with the 32 KB before it keeps the ratio of one stream.
    assert len(packed.body) <= len(gzip.compress(plain.body, 5)) * 1.01


def test_the_revision_covers_the_tail_so_a_new_badge_is_never_answered_304():
    frame = Frame.of({"me": {"id": "u1"}, "rows": [1, 2, 3]})
    first = frame.response(request(), {"inboxUnread": {"total": 1}}, revision=True)
    tag = first.headers["etag"]
    assert json.loads(first.body)["revision"] == tag.strip('"')
    assert list(json.loads(first.body)) == ["me", "rows", "inboxUnread", "revision"]

    same = frame.response(request(if_none_match=tag), {"inboxUnread": {"total": 1}}, revision=True)
    assert same.status_code == 304 and same.body == b"" and same.headers["etag"] == tag
    assert "content-encoding" not in same.headers

    moved = frame.response(request(if_none_match=tag), {"inboxUnread": {"total": 2}}, revision=True)
    assert moved.status_code == 200 and moved.headers["etag"] != tag
    assert json.loads(moved.body)["inboxUnread"] == {"total": 2}

    someone_else = Frame.of({"me": {"id": "u2"}, "rows": [1, 2, 3]})
    assert someone_else.response(request(if_none_match=tag), {"inboxUnread": {"total": 1}}, revision=True).status_code == 200
