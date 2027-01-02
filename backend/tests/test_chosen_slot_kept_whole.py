"""A file a person put in a field that holds ONE file keeps its pages together, whichever later step looks at it.

The case reported: a 3-page offer letter put in Signed offer ended up 2 pages there and page 3 in Other documents. The upload itself is
`document_splitting` (tested in test_document_splitting_uploads). These are the later steps that could still cut it apart:

  * the reading of a file stored in a reader field (Resume ...): the reader finds the resume on pages 1-2; page 3, which nothing
    recognised, used to become a new file in Other documents, the resume a new 2-page file and the whole upload moved to the source
    evidence (`manual_extraction.process_job` -> `application_form._attach_read_documents`);
  * the background re-sort of a stored file (`resort_bundles.process_resort`) of a file a person uploaded to Resume.

Pages recognised as another document (a passport in the same scan) are still filed in their own field; unplaced pages that do not come
straight after the chosen document's pages still go to Other documents (see test_auto_reading, page 12 of the bundle).

DB-backed (disposable PostgreSQL); synthetic documents with a text layer; the online reader is faked.
"""
import hashlib
import uuid

import pymupdf as fitz
import pytest
from sqlalchemy import select
from sqlalchemy.orm import undefer

from app.db.models import Attachment, DocumentExtractionJob
from app.services import application_form, manual_extraction, resort_bundles
from app.services.document_storage import put_bytes
import people_fixtures as pf
from test_auto_reading import NOTE, bytes_of, install_reader, page_texts, read_pending, run_worker, slots, store, world  # noqa: F401
from test_database_naming import schema_database  # noqa: F401  (fixture)
from test_document_splitting_uploads import desk  # noqa: F401  (fixture)
from test_resort_stored_bundles import legacy_read, resorts


@pytest.fixture(autouse=True)
def _test_settings(desk, monkeypatch):
    monkeypatch.setattr(resort_bundles, "get_settings", lambda: desk.settings)      # never the real .env


def scan(tokens: list[str | None]) -> bytes:
    """A PDF of the fixture pages named by `tokens`; None is a page nothing recognises (the minutes of a meeting)."""
    data = pf.build_pdf([pf.page("tharun", token) for token in tokens if token], "text")
    with fitz.open(stream=data, filetype="pdf") as document:
        for index, token in enumerate(tokens):
            if token is None:
                document.new_page(pno=index).insert_text((50, 80), NOTE, fontsize=9)
        return document.tobytes(no_new_id=True)


def reading_of(env, attachment_id):
    with env.sessions() as db:
        return db.scalar(select(DocumentExtractionJob).options(undefer(DocumentExtractionJob.state))
                         .where(DocumentExtractionJob.attachment_id == attachment_id, DocumentExtractionJob.kind != "resort"))


# ------------------------------------------------------------------ the rule

def test_the_fields_that_hold_one_file_are_the_ones_whose_unplaced_pages_stay():
    assert manual_extraction.chosen_single_slot("resume") == "resume"
    assert manual_extraction.chosen_single_slot("signed_offer") == "signed_offer"
    assert manual_extraction.chosen_single_slot("education_certificate") == "education_certificate"
    for slot in ("passport", "aadhaar", "other", "source_bundle", "photo", "invoice", "nonsense", None):
        assert manual_extraction.chosen_single_slot(slot) is None, slot


def test_only_unplaced_pages_straight_after_or_between_the_documents_pages_join_it():
    assert manual_extraction.pages_kept_with([1, 2], set(), 3) == [1, 2, 3]
    assert manual_extraction.pages_kept_with([1, 3], set(), 3) == [1, 2, 3]                 # between
    assert manual_extraction.pages_kept_with([2, 3], set(), 4) == [2, 3, 4]                 # never the page before
    assert manual_extraction.pages_kept_with([1, 2], {3}, 5) == [1, 2]                      # a recognised page stops it
    assert manual_extraction.pages_kept_with([1, 2], {4, 5}, 6) == [1, 2, 3]                # page 6 is not next to the document
    assert manual_extraction.pages_kept_with([], set(), 3) == []


# ------------------------------------------------------------------ 1. the reading of a file in a reader field

def test_a_three_page_resume_whose_last_page_is_unplaced_stays_whole_in_resume(world, monkeypatch):
    install_reader(monkeypatch)
    whole = scan(["resume_1", "resume_2", None])
    row = store(world, "resume", "Alex-CV.pdf", whole)
    assert read_pending(world).json()["queued"] == 1
    run_worker(world)
    job = reading_of(world, row.id)
    assert job.status == "completed"
    assert job.state["output"]["inspection"]["document_pages"]["resume"] == [1, 2]      # the reader placed pages 1-2 only
    filed = slots(world)
    assert set(filed) == {"resume"}, {slot: len(rows) for slot, rows in filed.items()}   # no Other documents, no source evidence
    assert [item.id for item in filed["resume"]] == [row.id] and bytes_of(world, filed["resume"][0]) == whole
    assert job.state["documents"]["resume"]["selected_pages"] == [1, 2, 3] and "other" not in job.state["documents"]


def test_a_passport_in_the_same_scan_is_still_filed_and_the_unplaced_page_stays_with_the_resume(world, monkeypatch):
    install_reader(monkeypatch)
    whole = scan(["resume_1", "resume_2", None, "passport_data", "passport_back"])
    row = store(world, "resume", "Alex-CV.pdf", whole)
    read_pending(world)
    run_worker(world)
    filed = slots(world)
    assert "other" not in filed, {slot: len(rows) for slot, rows in filed.items()}
    originals = page_texts(whole)
    resume = page_texts(bytes_of(world, filed["resume"][-1]))
    assert resume == originals[:3]                                                         # the resume with its third page
    assert page_texts(bytes_of(world, filed["passport"][-1])) == originals[3:]
    assert [item.id for item in filed["source_bundle"]] == [row.id] and bytes_of(world, filed["source_bundle"][0]) == whole


def test_a_reading_saved_before_with_the_unplaced_page_in_other_documents_leaves_the_file_whole(world):
    whole = scan(["resume_1", "resume_2", None])
    row = store(world, "resume", "Alex-CV.pdf", whole)
    documents = {}
    for kind, pages in (("resume", [1, 2]), ("other", [3])):
        with fitz.open(stream=whole, filetype="pdf") as source, fitz.open() as part:
            for number in pages:
                part.insert_pdf(source, from_page=number - 1, to_page=number - 1)
            content = part.tobytes()
        documents[kind] = {"object_key": put_bytes(world.settings, f"test/{uuid.uuid4()}-{kind}.pdf", content, "application/pdf"),
                           "file_name": kind + ".pdf", "content_type": "application/pdf", "size_kb": 1,
                           "content_hash": hashlib.sha256(content).hexdigest(), "selected_pages": pages}
    output = {"status": "complete", "inspection": {"page_count": 3, "document_pages": {"resume": [1, 2]}},
              "extractions": {"resume": {"selected_pages": [1, 2]}}}
    meta = {"candidateId": "candidate", "slot": "resume", "attachmentId": row.id}
    with world.sessions() as db:
        job = DocumentExtractionJob(id=str(uuid.uuid4()), owner_id="staff", group_id=str(uuid.uuid4()), kind="resume", filename=row.file_name,
                                    content_type="application/pdf", object_key=row.object_key, content_hash=row.content_hash, size_kb=1,
                                    status="completed", candidate_id="candidate", attachment_id=row.id,
                                    state={"output": output, "documents": documents}, draft={"applicationForm": meta})
        db.add(job)
        db.flush()
        assert application_form._attach_read_documents(db, job, output, meta) == {}
        db.commit()
    filed = slots(world)
    assert set(filed) == {"resume"} and [item.id for item in filed["resume"]] == [row.id]


# ------------------------------------------------------------------ 3. the background re-sort

def test_a_resume_a_person_uploaded_is_not_cut_apart_by_the_re_sort(world, monkeypatch):
    install_reader(monkeypatch)
    whole = scan(["resume_1", "resume_2", None, "passport_data", "passport_back"])
    row = store(world, "resume", "Alex-CV.pdf", whole)                    # a person's upload (no import marks), read by older code
    legacy_read(world, row)
    assert read_pending(world).json()["sorting"] == 1
    run_worker(world)
    [job] = resorts(world)
    assert job.result["outcome"] == "sorted"
    filed = slots(world)
    assert "other" not in filed, {slot: len(rows) for slot, rows in filed.items()}
    originals = page_texts(whole)
    assert page_texts(bytes_of(world, filed["resume"][-1])) == originals[:3]
    assert page_texts(bytes_of(world, filed["passport"][-1])) == originals[3:]
    assert bytes_of(world, filed["source_bundle"][0]) == whole


def test_a_resume_a_person_uploaded_that_is_one_document_is_left_alone_by_the_re_sort(world, monkeypatch):
    install_reader(monkeypatch)
    whole = scan(["resume_1", "resume_2", None])
    row = store(world, "resume", "Alex-CV.pdf", whole)
    legacy_read(world, row)
    read_pending(world)
    run_worker(world)
    assert [job.result["outcome"] for job in resorts(world)] == ["one_document"]
    filed = slots(world)
    assert set(filed) == {"resume"} and [item.id for item in filed["resume"]] == [row.id]


def test_an_imported_bundle_in_resume_is_re_sorted_as_before(world, monkeypatch):
    install_reader(monkeypatch)
    whole = scan(["resume_1", "resume_2", None, "passport_data", "passport_back"])
    row = store(world, "resume", "Alex-CV.pdf", whole, audit={"bulk_import": True})
    legacy_read(world, row)
    read_pending(world)
    run_worker(world)
    filed = slots(world)
    assert "other" in filed and page_texts(bytes_of(world, filed["other"][-1])) == page_texts(whole)[2:3]
    with world.sessions() as db:
        assert db.get(Attachment, row.id).slot == "source_bundle"
