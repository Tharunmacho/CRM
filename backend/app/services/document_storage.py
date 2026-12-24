"""Immutable local/S3 storage behind the same authenticated document endpoints."""
import hashlib
import json
import logging
import os
import shutil
import threading
import time
from types import SimpleNamespace
from pathlib import Path, PurePosixPath
from urllib.parse import urlparse, quote
from uuid import uuid4

from fastapi.responses import FileResponse, StreamingResponse

logger = logging.getLogger(__name__)


def _local(settings, key):
    base = Path(settings.storage_dir).resolve()
    target = (base / key).resolve()
    def comparable(path):
        # Windows can return the extended-length prefix only for a target that
        # appears during a concurrent hard-link publication. Both forms name the
        # same path; normalize the prefix only for the containment comparison.
        raw = str(path)
        if os.name == "nt" and raw.startswith("\\\\?\\UNC\\"):
            raw = "\\\\" + raw[8:]
        elif os.name == "nt" and raw.startswith("\\\\?\\"):
            raw = raw[4:]
        return Path(raw)
    if not comparable(target).is_relative_to(comparable(base)):
        raise ValueError("Invalid storage key")
    return target


_clients: dict = {}
_clients_lock = threading.Lock()


def _s3(settings):
    """One client per (endpoint, region, credentials), shared by every thread of the process.

    A boto3 client is thread safe and keeps its HTTPS connections open. Building a new one for every file (as this did)
    costs the client set-up plus a fresh TCP + TLS handshake to the storage server on EVERY upload and download, which
    over the internet is several round trips of ~100-300 ms before a single byte moves."""
    endpoint = getattr(settings, "s3_endpoint_url", None) or None
    region = getattr(settings, "s3_region", "us-east-1") or "us-east-1"
    access = getattr(settings, "s3_access_key_id", None) or None
    secret = getattr(settings, "s3_secret_access_key", None) or None
    identity = (endpoint, region, access, secret)
    with _clients_lock:
        client = _clients.get(identity)
        if client is None:
            import boto3
            from botocore.config import Config
            client = _clients[identity] = boto3.client("s3", endpoint_url=endpoint, region_name=region,
                aws_access_key_id=access, aws_secret_access_key=secret,
                config=Config(connect_timeout=10, read_timeout=30, retries={"max_attempts": 2}, s3={"addressing_style": "path"},
                              max_pool_connections=16))   # the default 10 would make parallel uploads of one candidate queue up
    return client


def forget_clients() -> None:
    """Drop the shared clients and the measured bucket sizes (tests; also after a configuration change)."""
    with _clients_lock:
        _clients.clear()
    with _usage_lock:
        _usage.clear()
        _measuring.clear()


# ---- More than one bucket --------------------------------------------------------------------------------------------
# Every stored key names its bucket (s3://bucket/path), so a file is always read from the bucket it was written to. New
# files go to the first bucket, in the configured order, that is under its limit; adding a bucket is a settings change.

FULL_AT = 0.95             # a bucket stops taking new files at 95% of its limit, so one large upload cannot overrun it
USAGE_TTL = 600.0          # seconds a measured size is trusted before it is measured again (in the background)

_usage: dict[str, tuple[float, float]] = {}      # bucket -> (bytes stored, when measured)
_measuring: set[str] = set()
_usage_lock = threading.Lock()
_parsed: dict[str, tuple] = {}


def _target(*, bucket, endpoint, region, access, secret, prefix, capacity_gb, primary):
    return SimpleNamespace(s3_bucket=bucket, s3_endpoint_url=endpoint or None, s3_region=region or "us-east-1",
                           s3_access_key_id=access or None, s3_secret_access_key=secret or None,
                           s3_prefix=(prefix or "").strip("/"), capacity_gb=capacity_gb, primary=primary)


def _gb(value, where):
    if value in (None, ""):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"The storage limit for {where} must be a number of GB.") from None
    if number <= 0:
        raise ValueError(f"The storage limit for {where} must be more than 0 GB.")
    return number


def _extras(settings) -> tuple:
    raw = (getattr(settings, "s3_extra_targets", None) or "").strip()
    if not raw:
        return ()
    if raw in _parsed:
        return _parsed[raw]
    try:
        items = json.loads(raw)
    except ValueError:
        raise ValueError("S3_EXTRA_TARGETS is not valid JSON. It must be a list of buckets.") from None
    if not isinstance(items, list) or not all(isinstance(item, dict) for item in items):
        raise ValueError("S3_EXTRA_TARGETS must be a list of buckets, each written as {\"bucket\": ...}.")
    default_prefix = getattr(settings, "s3_prefix", "crm") or ""
    seen = {getattr(settings, "s3_bucket", None)}
    targets = []
    for item in items:
        bucket = str(item.get("bucket") or "").strip()
        if not bucket:
            raise ValueError("Every bucket in S3_EXTRA_TARGETS needs a \"bucket\" name.")
        if bucket in seen:
            raise ValueError(f"The bucket {bucket} is listed twice. Each bucket name may appear once, across every provider.")
        seen.add(bucket)
        targets.append(_target(bucket=bucket, endpoint=item.get("endpoint"), region=item.get("region"),
                               access=item.get("accessKeyId"), secret=item.get("secretAccessKey"),
                               prefix=item.get("prefix", default_prefix), capacity_gb=_gb(item.get("capacityGb"), bucket),
                               primary=False))
    _parsed[raw] = result = tuple(targets)
    return result


def targets(settings) -> list:
    """The configured buckets, the main one first, in the order new files fill them."""
    if getattr(settings, "storage_backend", "local") != "s3" or not getattr(settings, "s3_bucket", None):
        return []
    main = _target(bucket=settings.s3_bucket, endpoint=getattr(settings, "s3_endpoint_url", None),
                   region=getattr(settings, "s3_region", None), access=getattr(settings, "s3_access_key_id", None),
                   secret=getattr(settings, "s3_secret_access_key", None), prefix=getattr(settings, "s3_prefix", "crm"),
                   capacity_gb=_gb(getattr(settings, "s3_capacity_gb", None), settings.s3_bucket), primary=True)
    return [main, *_extras(settings)]


def _client(settings, bucket):
    """The client for the provider that holds ``bucket``; the main configuration for any bucket not listed as an extra."""
    for target in _extras(settings):
        if target.s3_bucket == bucket:
            return _s3(target)
    return _s3(settings)


def measure(settings, target) -> int:
    """Bytes stored under this CRM's prefix in the bucket (one listing; a few requests per thousand files)."""
    client = _client(settings, target.s3_bucket)
    total, token = 0, None
    prefix = f"{target.s3_prefix}/" if target.s3_prefix else ""
    while True:
        page = client.list_objects_v2(Bucket=target.s3_bucket, Prefix=prefix, **({"ContinuationToken": token} if token else {}))
        total += sum(int(item.get("Size") or 0) for item in page.get("Contents") or ())
        if not page.get("IsTruncated"):
            return total
        token = page.get("NextContinuationToken")


def _refresh(settings, target) -> None:
    try:
        size = measure(settings, target)
        with _usage_lock:
            _usage[target.s3_bucket] = (float(size), time.monotonic())
    except Exception:
        logger.warning("Could not measure the size of the bucket %s", target.s3_bucket, exc_info=True)
    finally:
        with _usage_lock:
            _measuring.discard(target.s3_bucket)


def used_bytes(settings, target, *, wait=False):
    """The last measured size, refreshed in the background once it is older than USAGE_TTL. None until first measured
    (unless ``wait``). Never makes an upload wait for a listing."""
    with _usage_lock:
        known = _usage.get(target.s3_bucket)
        stale = known is None or time.monotonic() - known[1] > USAGE_TTL
        start = stale and target.s3_bucket not in _measuring
        if start:
            _measuring.add(target.s3_bucket)
    if start:
        if wait:
            _refresh(settings, target)
        else:
            threading.Thread(target=_refresh, args=(settings, target), daemon=True, name="bucket-size").start()
    elif wait and known is None:
        _refresh(settings, target)
    with _usage_lock:
        known = _usage.get(target.s3_bucket)
    return None if known is None else int(known[0])


def _count(bucket, size) -> None:
    """Add a just-stored file to the bucket's known size, so the limit is respected between measurements."""
    with _usage_lock:
        known = _usage.get(bucket)
        if known is not None:
            _usage[bucket] = (known[0] + size, known[1])


def server_disk(settings) -> dict | None:
    """This machine's disk (the one the upload folder is on): total, used and percent. None if it cannot be read."""
    try:
        place = Path(getattr(settings, "storage_dir", None) or ".")
        while not place.exists() and place != place.parent:
            place = place.parent
        total, used, _free = shutil.disk_usage(place)
    except OSError:
        return None
    return {"totalBytes": total, "usedBytes": used, "percent": round(used * 100 / total, 1) if total else None}


def _disk_full(settings, target) -> bool:
    if not (target.primary and getattr(settings, "s3_shares_server_disk", False)):
        return False
    disk = server_disk(settings)
    limit = float(getattr(settings, "server_disk_full_percent", 90.0) or 90.0)
    return bool(disk and disk["percent"] is not None and disk["percent"] >= limit)


def has_room(target, used, settings=None) -> bool:
    if settings is not None and _disk_full(settings, target):
        return False
    return target.capacity_gb is None or used is None or used < target.capacity_gb * 1e9 * FULL_AT


def write_target(settings):
    """The first bucket with room. When every bucket is at its limit the last one keeps taking files (an upload never
    fails because a soft limit was reached) and the Storage panel shows them all as full."""
    listed = targets(settings)
    for target in listed:
        # A bucket without a limit is never measured on the way to an upload: only its size against a limit matters.
        if has_room(target, used_bytes(settings, target) if target.capacity_gb else None, settings):
            return target
    return listed[-1]


def status(settings, *, wait=True) -> dict:
    """For the Storage panel: this machine's disk, and each bucket's provider, size, limit and whether new files go to it.
    Never any credential."""
    listed = targets(settings)
    sizes = [used_bytes(settings, target, wait=wait) for target in listed]
    receiving = write_target(settings).s3_bucket if listed else None
    rows = []
    for target, used in zip(listed, sizes):
        limit = int(target.capacity_gb * 1e9) if target.capacity_gb else None
        rows.append({"bucket": target.s3_bucket, "provider": urlparse(target.s3_endpoint_url or "https://s3.amazonaws.com").hostname,
                     "main": target.primary, "sharesServerDisk": bool(target.primary and getattr(settings, "s3_shares_server_disk", False)),
                     "usedBytes": used, "limitBytes": limit,
                     "percent": round(used * 100 / limit, 1) if used is not None and limit else None,
                     "full": not has_room(target, used, settings), "receiving": target.s3_bucket == receiving})
    return {"backend": "s3" if listed else "local", "disk": server_disk(settings),
            "diskFullPercent": float(getattr(settings, "server_disk_full_percent", 90.0) or 90.0), "buckets": rows}


def storage_key(settings, key, *, main_only=False):
    if key.startswith("s3://") or getattr(settings, "storage_backend", "local") == "local":
        return key
    if settings.storage_backend != "s3" or not settings.s3_bucket:
        raise ValueError("File storage is not set up on this server. Ask your system administrator to finish the setup.")
    path = PurePosixPath(key)
    if path.is_absolute() or ".." in path.parts or "\\" in key:
        raise ValueError("Invalid storage key")
    target = targets(settings)[0] if main_only else write_target(settings)
    prefix = target.s3_prefix
    return f"s3://{target.s3_bucket}/{prefix + '/' if prefix else ''}{key}"


def _parts(key):
    parsed = urlparse(key)
    if parsed.scheme != "s3" or not parsed.netloc or not parsed.path.lstrip("/"):
        raise ValueError("Invalid S3 object key")
    return parsed.netloc, parsed.path.lstrip("/")


def _same_object(client, bucket, path, digest) -> bool:
    """The object already at this key carries the sha256 this very code stored with it: the same bytes, without downloading them.

    Objects are immutable (``IfNoneMatch``), so the metadata written with the object cannot drift from its content. An object
    without the metadata, or any trouble asking, answers False and the caller compares the downloaded bytes as before."""
    try:
        head = client.head_object(Bucket=bucket, Key=path)
        return (head.get("Metadata") or {}).get("sha256") == digest
    except Exception:
        return False


def put_bytes(settings, key, data, content_type="application/octet-stream"):
    key = storage_key(settings, key)
    digest = hashlib.sha256(data).hexdigest()
    if key.startswith("s3://"):
        from botocore.exceptions import ClientError
        bucket, path = _parts(key)
        client = _client(settings, bucket)
        try:
            client.put_object(Bucket=bucket, Key=path, Body=data, ContentType=content_type,
                              Metadata={"sha256": digest}, IfNoneMatch="*")
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") not in {"PreconditionFailed", "412"}:
                raise
            if not _same_object(client, bucket, path, digest) and hashlib.sha256(read_bytes(settings, key)).hexdigest() != digest:
                raise ValueError("A different document is already saved in this place. Try uploading it again.") from exc
        else:
            _count(bucket, len(data))
    else:
        target = _local(settings, key)
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            if hashlib.sha256(target.read_bytes()).hexdigest() != digest:
                raise ValueError("A different document is already saved in this place. Try uploading it again.")
        else:
            temporary = target.with_suffix(f".{uuid4().hex}.tmp")
            try:
                temporary.write_bytes(data)
                # Hard-link publication does not overwrite a concurrent completed upload.
                try: os.link(temporary, target)
                except FileExistsError:
                    if hashlib.sha256(target.read_bytes()).hexdigest() != digest:
                        raise ValueError("A different document is already saved in this place. Try uploading it again.")
            finally:
                temporary.unlink(missing_ok=True)
    return key


def read_bytes(settings, key):
    if not key.startswith("s3://"):
        return _local(settings, key).read_bytes()
    bucket, path = _parts(key)
    body = _client(settings, bucket).get_object(Bucket=bucket, Key=path)["Body"]
    try:
        return body.read()
    finally:
        body.close()


def exists(settings, key):
    if not key.startswith("s3://"):
        return _local(settings, key).is_file()
    from botocore.exceptions import ClientError
    bucket, path = _parts(key)
    try:
        _client(settings, bucket).head_object(Bucket=bucket, Key=path)
        return True
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") in {"404", "NoSuchKey", "NotFound"}:
            return False
        raise


def delete_bytes(settings, key):
    if key.startswith("s3://"):
        bucket, path = _parts(key)
        _client(settings, bucket).delete_object(Bucket=bucket, Key=path)
    else:
        _local(settings, key).unlink(missing_ok=True)


def file_response(settings, key, filename, content_type, download=False):
    headers = {"X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store"}
    disposition = "attachment" if download else "inline"
    if not key.startswith("s3://"):
        path = _local(settings, key)
        if not path.is_file():
            raise FileNotFoundError("The stored document is unavailable")
        return FileResponse(path, filename=filename, media_type=content_type, content_disposition_type=disposition, headers=headers)
    bucket, path = _parts(key)
    result = _client(settings, bucket).get_object(Bucket=bucket, Key=path)
    body = result["Body"]
    def chunks():
        try:
            yield from body.iter_chunks(chunk_size=65536)
        finally:
            body.close()
    headers["Content-Disposition"] = f"{disposition}; filename*=UTF-8''{quote(filename, safe='')}"
    if result.get("ContentLength") is not None:
        headers["Content-Length"] = str(result["ContentLength"])
    return StreamingResponse(chunks(), media_type=content_type, headers=headers)
