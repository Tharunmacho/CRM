"""A JSON payload encoded (and compressed) once, so a repeat answer costs a socket write.

FastAPI turns a returned dict into JSON with `jsonable_encoder`, a recursive Python walk: about 1.3 s for the
8 MB desk snapshot of a 4,000-candidate agency, against 0.08 s for `json.dumps` of the same, already
JSON-shaped, data. This helper encodes straight away, compresses in the worker thread (not in the event loop,
which the gzip middleware would block for ~200 ms on that payload) and hands out the finished bytes.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import json
import os
import struct
from typing import Any
import zlib

from fastapi import Request, Response
from fastapi.encoders import jsonable_encoder

MIN_COMPRESS_BYTES = 1024
KEEP_RAW_BELOW = 64 * 1024  # larger payloads keep only the gzip form (a 9 MB desk per user would not fit in memory for a team)
_GZIP_LEVEL = 5


class Encoded:
    """JSON bytes plus their gzip form. Payloads of 1 KB or more are compressed when built (in the caller's worker thread);
    large ones then keep only the compressed bytes and are inflated again on the rare request that does not accept gzip."""

    __slots__ = ("_raw", "_gz", "size", "etag")

    def __init__(self, raw: bytes, etag: str | None = None) -> None:
        self.etag = etag
        self.size = len(raw)
        self._gz = gzip.compress(raw, _GZIP_LEVEL, mtime=0) if self.size >= MIN_COMPRESS_BYTES else None
        self._raw = raw if self._gz is None or self.size < KEEP_RAW_BELOW else None

    @classmethod
    def of(cls, data, *, json_ready: bool = False, revision: bool = False) -> "Encoded":
        """Encode `data`. Pass json_ready=True when it is already plain JSON types (e.g. `model_dump(mode="json")`).

        `revision=True` (a JSON object only) stamps the body with `"revision"`, a short digest of everything else in it,
        and serves the same digest as the ETag: a browser that already holds this exact body sends it back in
        If-None-Match and gets an empty 304 instead of the whole payload. The digest is of the content itself, so it
        can never say "unchanged" about a body that differs, and it differs for every person (their data is in it).
        """
        body = data if json_ready else jsonable_encoder(data)
        raw = json.dumps(body, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
        if not revision:
            return cls(raw)
        digest = hashlib.blake2b(raw, digest_size=12).hexdigest()
        return cls(raw[:-1] + b',"revision":"' + digest.encode() + b'"}', digest)

    @property
    def raw(self) -> bytes:
        return self._raw if self._raw is not None else gzip.decompress(self._gz)

    def response(self, request: Request, headers: dict[str, str] | None = None) -> Response:
        out = dict(headers or {})
        out.setdefault("Cache-Control", "private, no-store")
        if self._gz is not None:
            out["Vary"] = "Accept-Encoding"
        if self.etag is not None:
            out["ETag"] = f'"{self.etag}"'
            if _holds(request.headers.get("if-none-match"), self.etag):
                return Response(status_code=304, headers=out)
        if self._gz is not None:
            if "gzip" in request.headers.get("accept-encoding", ""):
                out["Content-Encoding"] = "gzip"
                return Response(self._gz, media_type="application/json", headers=out)
        return Response(self.raw, media_type="application/json", headers=out)


def _holds(header: str | None, etag: str) -> bool:
    """True when an If-None-Match header names this ETag (weak or strong form, one or several tags; `*` never matches)."""
    if not header:
        return False
    return any(tag.strip().removeprefix("W/").strip('"') == etag for tag in header.split(","))


# ---------------------------------------------------------------- the desk: compressed once, finished per request

class JSONText:
    """JSON that is already written (the desk's largest collections come from PostgreSQL as text): copied as it is."""

    __slots__ = ("text",)

    def __init__(self, text: str) -> None:
        self.text = text


def _json(value: Any) -> str:
    return value.text if isinstance(value, JSONText) else json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


# A desk of 50 MB took a second to gzip on one core. zlib lets go of the GIL while it works, so the body is compressed
# in pieces at once (the way pigz does it): each piece is primed with the 32 KB before it, which is as far back as deflate
# ever looks, and ends on a sync flush, so the pieces join into one ordinary deflate stream that compresses as well as
# the whole would have. The CRC and the content digest are computed beside them.
_PIECE = 4 * 1024 * 1024
_WINDOW = 32 * 1024
_WORKERS = ThreadPoolExecutor(max_workers=max(2, min(4, os.cpu_count() or 2)), thread_name_prefix="frame-deflate")
_GZIP_HEADER = b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff"  # no name, no mtime: the same body always compresses to the same bytes


def _deflate_piece(body: memoryview, start: int, end: int) -> bytes:
    if start:
        compressor = zlib.compressobj(_GZIP_LEVEL, zlib.DEFLATED, -zlib.MAX_WBITS, 8, zlib.Z_DEFAULT_STRATEGY,
                                      bytes(body[max(0, start - _WINDOW):start]))
    else:
        compressor = zlib.compressobj(_GZIP_LEVEL, zlib.DEFLATED, -zlib.MAX_WBITS)
    return compressor.compress(body[start:end]) + compressor.flush(zlib.Z_SYNC_FLUSH)


class Frame:
    """A JSON object compressed once without its closing brace; every response appends its own last keys.

    The desk is the same for every request until something in it changes, except for a few live values (the unread
    mail count) that change far more often than the rest. Those go at the end, compressed per request into the same
    gzip stream, so a new count no longer means rebuilding and recompressing tens of megabytes.
    """

    __slots__ = ("_deflated", "_crc", "_raw", "size", "digest")

    def __init__(self, raw: bytes) -> None:
        body = memoryview(raw)
        crc = _WORKERS.submit(zlib.crc32, body)
        digest = _WORKERS.submit(lambda: hashlib.blake2b(body, digest_size=16).digest())
        pieces = [_WORKERS.submit(_deflate_piece, body, start, min(start + _PIECE, len(raw)))
                  for start in range(0, len(raw), _PIECE)]
        self._deflated = b"".join(piece.result() for piece in pieces)
        self._crc = crc.result()
        self.digest = digest.result()
        self.size = len(raw)
        self._raw = raw if self.size < KEEP_RAW_BELOW else None

    @classmethod
    def of(cls, body: dict[str, Any]) -> "Frame":
        """`body`'s keys in order, each value plain JSON data or `JSONText`."""
        return cls(("{" + ",".join(json.dumps(key) + ":" + _json(value) for key, value in body.items())).encode("utf-8"))

    def response(self, request: Request, tail: dict[str, Any], *, revision: bool = False,
                 headers: dict[str, str] | None = None) -> Response:
        """The whole object: the frame, then `tail`'s keys. `revision=True` adds `"revision"`, a digest of everything
        before it that doubles as the ETag (see `Encoded.of`); it covers the tail too, so a changed live value is never
        answered with 304."""
        end = "".join("," + json.dumps(key) + ":" + _json(value) for key, value in tail.items()).encode("utf-8")
        out = dict(headers or {})
        out.setdefault("Cache-Control", "private, no-store")
        out["Vary"] = "Accept-Encoding"
        if revision:
            etag = hashlib.blake2b(self.digest + end, digest_size=12).hexdigest()
            end += b',"revision":"' + etag.encode() + b'"'
            out["ETag"] = f'"{etag}"'
            if _holds(request.headers.get("if-none-match"), etag):
                return Response(status_code=304, headers=out)
        end += b"}"
        if "gzip" in request.headers.get("accept-encoding", ""):
            out["Content-Encoding"] = "gzip"
            return Response(self._gzip(end), media_type="application/json", headers=out)
        return Response(self.raw + end, media_type="application/json", headers=out)

    @property
    def raw(self) -> bytes:
        """The frame's own bytes (inflated again when only the compressed form was kept)."""
        return self._raw if self._raw is not None else zlib.decompressobj(-zlib.MAX_WBITS).decompress(self._deflated)

    def _gzip(self, end: bytes) -> bytes:
        compressor = zlib.compressobj(_GZIP_LEVEL, zlib.DEFLATED, -zlib.MAX_WBITS)
        closing = compressor.compress(end) + compressor.flush(zlib.Z_FINISH)
        trailer = struct.pack("<II", zlib.crc32(end, self._crc), (self.size + len(end)) & 0xFFFFFFFF)
        return b"".join((_GZIP_HEADER, self._deflated, closing, trailer))
