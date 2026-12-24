"""More than one bucket: new files go to the first bucket with room, every file opens from the bucket it names."""
import json
from types import SimpleNamespace

import pytest

from app.services import document_storage as storage


class FakeS3:
    """Enough of an S3 client: objects per bucket, listing in pages of two."""
    def __init__(self, name, buckets):
        self.name, self.buckets = name, buckets

    def put_object(self, Bucket, Key, Body, **_):
        self.buckets.setdefault(Bucket, {})[Key] = Body

    def get_object(self, Bucket, Key):
        from io import BytesIO
        from botocore.response import StreamingBody
        data = self.buckets[Bucket][Key]
        return {"Body": StreamingBody(BytesIO(data), len(data)), "ContentLength": len(data)}

    def list_objects_v2(self, Bucket, Prefix="", ContinuationToken=None):
        keys = sorted(k for k in self.buckets.get(Bucket, {}) if k.startswith(Prefix))
        start = int(ContinuationToken or 0)
        page = keys[start:start + 2]
        more = start + 2 < len(keys)
        return {"Contents": [{"Key": k, "Size": len(self.buckets[Bucket][k])} for k in page], "IsTruncated": more,
                **({"NextContinuationToken": str(start + 2)} if more else {})}


@pytest.fixture
def world(monkeypatch, tmp_path):
    storage.forget_clients()
    buckets: dict = {}
    clients = {"https://main.invalid": FakeS3("main", buckets), "https://r2.invalid": FakeS3("r2", buckets)}
    used = []
    def client(conf):
        used.append(conf.s3_endpoint_url)
        return clients[conf.s3_endpoint_url]
    monkeypatch.setattr(storage, "_s3", client)
    extras = [{"bucket": "crm-docs-2", "endpoint": "https://r2.invalid", "region": "auto", "accessKeyId": "k", "secretAccessKey": "s",
               "capacityGb": 1}]
    settings = SimpleNamespace(storage_dir=str(tmp_path), storage_backend="s3", s3_bucket="crm-main", s3_prefix="crm",
                               s3_endpoint_url="https://main.invalid", s3_region="us-east-1", s3_access_key_id="a",
                               s3_secret_access_key="b", s3_capacity_gb=10 / 1e9, s3_extra_targets=json.dumps(extras),
                               s3_shares_server_disk=False, server_disk_full_percent=90.0)
    yield SimpleNamespace(settings=settings, buckets=buckets, used=used)
    storage.forget_clients()


def test_new_files_move_to_the_next_bucket_once_the_first_is_full_and_old_files_still_open(world):
    s = world.settings
    storage.status(s)                                   # measured: the main bucket is empty
    first = storage.put_bytes(s, "aa/one.pdf", b"123456")
    assert first == "s3://crm-main/crm/aa/one.pdf"
    second = storage.put_bytes(s, "aa/two.pdf", b"7890")   # 10 bytes now: at the limit
    assert second.startswith("s3://crm-main/")
    third = storage.put_bytes(s, "aa/three.pdf", b"next")
    assert third == "s3://crm-docs-2/crm/aa/three.pdf"
    assert world.buckets["crm-docs-2"]["crm/aa/three.pdf"] == b"next"
    # Each file is read through the provider of the bucket it names.
    world.used.clear()
    assert storage.read_bytes(s, first) == b"123456" and world.used == ["https://main.invalid"]
    assert storage.read_bytes(s, third) == b"next" and world.used[-1] == "https://r2.invalid"
    report = storage.status(s)
    assert [(b["bucket"], b["full"], b["receiving"]) for b in report["buckets"]] == [("crm-main", True, False), ("crm-docs-2", False, True)]
    assert report["buckets"][0]["usedBytes"] == 10 and report["buckets"][0]["percent"] == 100.0
    assert report["buckets"][1]["provider"] == "r2.invalid"
    assert all("secretAccessKey" not in b and "accessKeyId" not in b for b in report["buckets"])


def test_the_main_bucket_counts_as_full_when_the_server_disk_is(world, monkeypatch):
    s = world.settings
    s.s3_capacity_gb = None
    s.s3_shares_server_disk = True
    monkeypatch.setattr(storage.shutil, "disk_usage", lambda _: (100, 89, 11))
    assert storage.storage_key(s, "aa/x.pdf").startswith("s3://crm-main/")
    monkeypatch.setattr(storage.shutil, "disk_usage", lambda _: (100, 91, 9))
    assert storage.storage_key(s, "aa/x.pdf").startswith("s3://crm-docs-2/")
    assert storage.storage_key(s, "aa/x.pdf", main_only=True).startswith("s3://crm-main/")
    assert storage.status(s)["disk"]["percent"] == 91.0


def test_without_extra_buckets_or_limits_nothing_changes(world):
    s = world.settings
    s.s3_extra_targets, s.s3_capacity_gb = None, None
    world.used.clear()
    assert storage.storage_key(s, "aa/x.pdf") == "s3://crm-main/crm/aa/x.pdf"
    assert world.used == []                              # no listing on the way to an upload


def test_when_every_bucket_is_full_the_last_keeps_taking_files(world):
    s = world.settings
    world.buckets["crm-docs-2"] = {"crm/big": b"x" * 10}
    s.s3_extra_targets = json.dumps([{**json.loads(s.s3_extra_targets)[0], "capacityGb": 5 / 1e9}])
    world.buckets["crm-main"] = {"crm/full": b"y" * 10}
    storage.status(s)
    assert storage.storage_key(s, "aa/x.pdf").startswith("s3://crm-docs-2/")


@pytest.mark.parametrize("raw, message", [
    ("not json", "not valid JSON"),
    ('{"bucket": "x"}', "must be a list"),
    ('[{"endpoint": "https://x"}]', "needs a \\\"bucket\\\" name"),
    ('[{"bucket": "crm-main"}]', "listed twice"),
    ('[{"bucket": "b", "capacityGb": "lots"}]', "number of GB"),
])
def test_a_wrong_bucket_list_explains_itself(world, raw, message):
    s = world.settings
    s.s3_extra_targets = raw
    with pytest.raises(ValueError, match=message):
        storage.storage_key(s, "aa/x.pdf")
