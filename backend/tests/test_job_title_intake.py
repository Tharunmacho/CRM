"""The job title of candidates who arrive by e-mail or WhatsApp, and of candidates whose resume is read later.

Synthetic mailbox, WhatsApp provider and document reader (the fixtures of test_email_intake / test_whatsapp_intake)."""
from copy import deepcopy
import hashlib

import pytest
from sqlalchemy import select, update

from app.db.models import AuditEntry, Candidate, EmailIngestionJob, MailAttachment, MailMessage, ReferenceAgency, Role, Source, User, WhatsAppMessage
from app.services import job_title_sync
from app.services.whatsapp_intake import process_message, receive_payload
from auto_assign import round_robin_on  # noqa: F401  (fixture)
from test_database_naming import schema_database  # noqa: F401  (fixture)
from test_email_intake import ORIGINAL, STAMP, extraction, fake_extraction, intake, pdf, run, subject as email_intake  # noqa: F401
from test_whatsapp_intake import payload, setup  # noqa: F401  (fixture)
from test_workflow_scheduler import workspace  # noqa: F401  (fixture)

pytestmark = pytest.mark.usefixtures("round_robin_on")

SOFTWARE_THEN_WELDER = [{"company": "Infotech", "designation": "Software Developer", "country": "India", "period": "2008 - 2018"},
                        {"company": "Gulf Steel", "designation": "Welder", "country": "UAE", "period": "2022 - Present"}]
# A document that names no job at all leaves the intake for review.
NO_JOB = {"designation": None}


def email_receipt(intake, subject_line, *, uid=41, file_name="misleading-name.jpg", body=None, data=ORIGINAL):
    key = email_intake.store_original(intake.settings, "account-a", str(uid), 0, data)
    with intake.sessions() as db:
        message = MailMessage(account_id="account-a", provider_message_id=f"synthetic:{uid}", received_at=STAMP, subject=subject_line, body=body)
        db.add(message)
        db.flush()
        job = EmailIngestionJob(message_id=message.id, state={})
        db.add_all([MailAttachment(message_id=message.id, file_name=file_name, content_hash=hashlib.sha256(data).hexdigest(),
                                   object_key=key, size_kb=1), job])
        db.commit()
        return job.id


def whatsapp_receipt(sessions, settings, *, message_id, file_name, caption=None):
    body = payload(message_id)
    document = body["entry"][0]["changes"][0]["value"]["messages"][0]["document"]
    document["filename"] = file_name
    if caption is not None:
        document["caption"] = caption
    with sessions() as db:
        assert receive_payload(db, body, settings) == 1
        return db.scalar(select(WhatsAppMessage.id).where(WhatsAppMessage.provider_message_id == message_id))


def read(sessions, message_id, settings, fields, *, page_text=None):
    output = extraction(fields=fields)
    if page_text is not None:
        output["extractions"]["resume"]["raw"]["pages"][0]["text"] = page_text
    process_message(message_id, sessions=sessions, settings=settings, fetch_media=lambda *_: (ORIGINAL, "application/pdf"),
                    extract=lambda *_, **__: deepcopy(output))
    with sessions() as db:
        row = db.get(WhatsAppMessage, message_id)
        assert row.status == "completed", row.last_error
        candidate = db.get(Candidate, row.candidate_id)
        return candidate.id, candidate.job_title, candidate.job_title_source


def test_an_email_subject_alone_leaves_the_title_for_review(intake, monkeypatch):
    job_id = email_receipt(intake, "Application for the post of Welder")
    fake_extraction(monkeypatch, extraction(fields=NO_JOB))
    run(intake, job_id)
    with intake.sessions() as db:
        candidate = db.get(Candidate, db.get(EmailIngestionJob, job_id).candidate_id)
        assert candidate.source_detail.startswith("email_message:") and candidate.designations == []
        assert (candidate.job_title, candidate.job_title_source) == (None, None)


def test_email_resume_title_uses_latest_role_even_when_the_earlier_one_lasted_longer(intake, monkeypatch):
    job_id = email_receipt(intake, "Software Engineer application - Reference - Jothi Travels", file_name="Software_Engineer_CV.pdf")
    history = [
        {"designation": "Software Engineer", "period": "Jan 2020 - Dec 2021"},
        {"designation": "Welder", "period": "Jan 2022 - Dec 2022"},
    ]
    fake_extraction(monkeypatch, extraction(fields={"designation": "Software Engineer", "work_history": history}))
    run(intake, job_id)
    with intake.sessions() as db:
        candidate = db.get(Candidate, db.get(EmailIngestionJob, job_id).candidate_id)
        assert (candidate.job_title, candidate.job_title_source) == ("Welder", "experience")
        assert candidate.source == Source.email
        assert candidate.source_detail == "Jothi Travels"
        assert candidate.intake_origin == f"email_message:{db.get(EmailIngestionJob, job_id).message_id}"
        from app.services.agency_display import agency_display_expression
        from app.services.form_assignment import build_block, read_agencies
        block = build_block(db.get(User, "admin"), candidate, None, None, [], read_agencies(db), [])
        assert block["agency"] == {"id": None, "name": "Jothi Travels"}
        assert db.scalar(select(agency_display_expression(require_assignment=True)).select_from(Candidate)
                         .where(Candidate.id == candidate.id)) == "Jothi Travels"
        from app.services.reporting import Filters, read_reporting_data
        day = candidate.created_at.date()
        assert read_reporting_data(db, Filters(day, day), zone="UTC")["mailSources"] == [
            {"id": db.get(EmailIngestionJob, job_id).message_id, "address": "inbox-a@example.test"},
        ]


def test_an_email_attachment_name_alone_leaves_the_title_for_review(intake, monkeypatch):
    job_id = email_receipt(intake, "Fwd: documents", uid=42, file_name="Steel_Fixer_CV.pdf")
    fake_extraction(monkeypatch, extraction(fields=NO_JOB))
    run(intake, job_id)
    with intake.sessions() as db:
        candidate = db.get(Candidate, db.get(EmailIngestionJob, job_id).candidate_id)
        assert (candidate.job_title, candidate.job_title_source) == (None, None)


def test_later_email_cv_fills_the_existing_candidates_title(intake, monkeypatch):
    with intake.sessions() as db:
        candidate = Candidate(id="late-cv", ref="LATE-CV", name="Alex Example", phone="+919000000001",
                              email="alex@example.test", source=Source.email, source_detail="person_review:first",
                              ocr_data={"resume": {"name": "Alex Example"}}, skills=["Welding"])
        db.add(candidate)
        db.commit()
        assert (candidate.job_title, candidate.job_title_source) == (None, None)
    job_id = email_receipt(intake, "Application for Welder", file_name="Welder_CV.pdf")
    output = extraction(fields=NO_JOB)
    output["extractions"]["resume"]["raw"]["pages"][0]["text"] = "Title: Mason\nWork history\nRigger | 2022 - Present"
    fake_extraction(monkeypatch, output)
    run(intake, job_id)
    with intake.sessions() as db:
        assert db.get(EmailIngestionJob, job_id).candidate_id == "late-cv"
        candidate = db.get(Candidate, "late-cv")
        assert candidate.ocr_data["additional_documents"][0]["resume"]["pages"]
        assert (candidate.job_title, candidate.job_title_source) == ("Rigger", "experience")


def test_a_whatsapp_file_named_electrician_cv_alone_leaves_the_title_for_review(setup):
    sessions, settings = setup
    message_id = whatsapp_receipt(sessions, settings, message_id="wamid.electrician", file_name="Electrician CV.pdf")
    _, title, source = read(sessions, message_id, settings, {**NO_JOB, "phone": "9000000202", "email": "electrician@example.test"})
    assert (title, source) == (None, None)


def test_bare_subject_agency_matches_the_directory_and_keeps_existing_choices(intake, monkeypatch):
    with intake.sessions() as db:
        db.add(ReferenceAgency(id="agency-a", name="A Contact", agency_name="Jothi Travels"))
        db.commit()
    fake_extraction(monkeypatch, extraction())
    job_id = email_receipt(intake, "CV for Welder | jothi travels", body="Reference: Other Agency")
    run(intake, job_id)
    with intake.sessions() as db:
        job = db.get(EmailIngestionJob, job_id)
        candidate = db.get(Candidate, job.candidate_id)
        candidate_id = candidate.id
        assert candidate.source_detail == "Jothi Travels"
        candidate.source_detail = "Staff Agency"
        db.commit()
    next_job = email_receipt(intake, "Agency: New Agency", uid=43, data=pdf("Certificate", "Alex updated resume", "Passport"))
    run(intake, next_job)
    with intake.sessions() as db:
        candidate = db.get(Candidate, candidate_id)
        assert db.get(EmailIngestionJob, next_job).candidate_id == candidate_id
        assert candidate.source_detail == "Staff Agency"
        candidate.source_detail = None
        db.add(AuditEntry(action="Application form: agency changed", target=candidate.name,
                          entity_type="candidate", entity_id=candidate.id, meta={"to": None}))
        db.commit()
    cleared_job = email_receipt(intake, "Agency: Another Agency", uid=44, data=pdf("Certificate", "Alex newest resume", "Passport"))
    run(intake, cleared_job)
    with intake.sessions() as db:
        assert db.get(EmailIngestionJob, cleared_job).candidate_id == candidate_id
        assert db.get(Candidate, candidate_id).source_detail is None


def test_later_email_fills_a_blank_agency_and_keeps_the_first_receipt(intake, monkeypatch):
    fake_extraction(monkeypatch, extraction())
    first_id = email_receipt(intake, "My resume")
    run(intake, first_id)
    later_id = email_receipt(intake, "New resume", uid=42, body="Agency name: North Travel",
                             data=pdf("Certificate", "Alex refreshed resume", "Passport"))
    run(intake, later_id)
    with intake.sessions() as db:
        first = db.get(EmailIngestionJob, first_id)
        later = db.get(EmailIngestionJob, later_id)
        candidate = db.get(Candidate, first.candidate_id)
        assert later.candidate_id == candidate.id
        assert candidate.source_detail == "North Travel"
        assert candidate.intake_origin == f"email_message:{first.message_id}"


def test_reference_extraction_rejects_quoted_placeholders_and_conflicting_names(intake):
    from app.services.intake_reference import reference_from_message
    with intake.sessions() as db:
        assert reference_from_message(db, subject="Application", body="Reference: North Travel") == "North Travel"
        assert reference_from_message(db, subject="Ref: 12345") is None
        assert reference_from_message(db, subject="Reference: available on request") is None
        assert reference_from_message(db, body="My resume is attached.\nOn Monday Sam wrote:\nReference: Old Agency") is None
        assert reference_from_message(db, subject="Reference: One Agency | Agency: Another Agency") is None
        assert reference_from_message(db, subject="Welder resume") is None


def test_whatsapp_caption_fills_agency_without_changing_source_or_title(setup):
    sessions, settings = setup
    message_id = whatsapp_receipt(sessions, settings, message_id="wamid.reference", file_name="resume.pdf",
                                  caption="Resume attached\n*Reference:* North Travel")
    candidate_id, title, evidence = read(
        sessions, message_id, settings, {"phone": "9000000208", "email": "reference@example.test", "work_history": SOFTWARE_THEN_WELDER},
    )
    with sessions() as db:
        candidate = db.get(Candidate, candidate_id)
        assert candidate.source == Source.whatsapp
        assert candidate.source_detail == "North Travel" and candidate.intake_origin == f"whatsapp_message:{message_id}"
        assert (title, evidence) == ("Welder", "experience")


def test_whatsapp_persists_the_latest_dated_role_in_the_resume_text(setup):
    sessions, settings = setup
    message_id = whatsapp_receipt(sessions, settings, message_id="wamid.dated", file_name="Electrician CV.pdf")
    fields = {**NO_JOB, "phone": "9000000203", "email": "dated@example.test"}
    page = "Designation: Chef\nWork history\nTIG Welder | 2021 - Present\nPainter | 2017 - 2019"
    candidate_id, title, source = read(sessions, message_id, settings, fields, page_text=page)
    assert (title, source) == ("TIG Welder", "experience")
    with sessions() as db:
        # Simulate a title stored by the previous catalogue-based parser.
        db.execute(update(Candidate).where(Candidate.id == candidate_id).values(job_title="Welder"))
        db.commit()
        assert job_title_sync.refresh_all(db)["updated"] >= 1
        candidate = db.get(Candidate, candidate_id)
        assert (candidate.job_title, candidate.job_title_source) == ("TIG Welder", "experience")
        assert job_title_sync.refresh_all(db)["updated"] == 0

        assert job_title_sync.set_title(db, candidate, "Welder")
        db.commit()
        job_title_sync.refresh_all(db)
        candidate = db.get(Candidate, candidate_id)
        assert (candidate.job_title, candidate.job_title_source) == ("Welder", "manual")


@pytest.mark.parametrize("channel", ["email", "whatsapp"])
def test_current_design_engineer_is_filterable_on_intake_and_after_bounded_repair(channel, request, monkeypatch):
    from app.services.candidate_search import Search, search_candidates

    fields = {
        "phone": "+919000000209", "email": "design@example.test", "designation": "Engineer",
        "work_history": [
            {"company": "Former employer", "designation": "Planning Engineer", "period": "2018 - Sep 2024"},
            {"company": "Current employer", "designation": "Design Engineer", "period": "Oct 2024 - Present"},
        ],
    }
    page = "Work history\nEngineer | Oct 2024 - Present"
    if channel == "email":
        mailbox = request.getfixturevalue("intake")
        sessions = mailbox.sessions
        receipt = email_receipt(mailbox, "Planning Engineer application")
        output = extraction(fields=fields)
        output["extractions"]["resume"]["raw"]["pages"][0]["text"] = page
        fake_extraction(monkeypatch, output)
        run(mailbox, receipt)
        with sessions() as db:
            candidate_id = db.get(EmailIngestionJob, receipt).candidate_id
    else:
        sessions, settings = request.getfixturevalue("setup")
        receipt = whatsapp_receipt(sessions, settings, message_id="wamid.design", file_name="Planning Engineer.pdf")
        candidate_id, _, _ = read(sessions, receipt, settings, fields, page_text=page)

    filters = Search(column_filters='{"job_title":"design engineer"}')
    with sessions() as db:
        candidate = db.get(Candidate, candidate_id)
        assert (candidate.job_title, candidate.job_title_source) == ("Design Engineer", "experience")
        assert any(row["id"] == candidate_id for row in search_candidates(db, filters, 0, 20)["items"])
        # Recreate the title stored by the older parser, bypassing the ORM save hook.
        db.execute(update(Candidate).where(Candidate.id == candidate_id).values(job_title="Engineer"))
        db.commit()
        assert all(row["id"] != candidate_id for row in search_candidates(db, filters, 0, 20)["items"])
        assert job_title_sync.refresh_all(db, only_missing=True, repair_generic_intake=True)["updated"] >= 1
        db.expire_all()
        matches = search_candidates(db, filters, 0, 20)["items"]
        assert any(row["id"] == candidate_id and row["jobTitle"] == "Design Engineer" for row in matches)
        assert job_title_sync.title_options(db).count("Design Engineer") == 1
        assert job_title_sync.refresh_all(db, only_missing=True, repair_generic_intake=True)["updated"] == 0


def test_a_late_resume_read_moves_the_title_to_the_latest_job(setup):
    sessions, settings = setup
    with sessions() as db:
        db.get(Candidate, "candidate").skills = ["Electrician"]
        db.commit()
    with sessions() as db:
        candidate = db.get(Candidate, "candidate")
        assert (candidate.job_title, candidate.job_title_source) == ("Electrician", "skills")
    # The same person sends a resume later; it is read and fills the empty work history of the existing candidate.
    message_id = whatsapp_receipt(sessions, settings, message_id="wamid.late", file_name="resume.pdf")
    candidate_id, title, source = read(sessions, message_id, settings, {**NO_JOB, "phone": "9000000001", "work_history": SOFTWARE_THEN_WELDER})
    assert candidate_id == "candidate"
    assert (title, source) == ("Welder", "experience")


def test_a_title_typed_before_the_late_resume_read_stays(setup):
    sessions, settings = setup
    with sessions() as db:
        assert job_title_sync.set_title(db, db.get(Candidate, "candidate"), "Pipe Fitter")
        db.commit()
    message_id = whatsapp_receipt(sessions, settings, message_id="wamid.late-typed", file_name="Electrician CV.pdf")
    candidate_id, title, source = read(sessions, message_id, settings, {**NO_JOB, "phone": "9000000001", "work_history": SOFTWARE_THEN_WELDER})
    assert candidate_id == "candidate"
    assert (title, source) == ("Pipe Fitter", "manual")
    with sessions() as db:
        assert db.get(Candidate, "candidate").work_history == SOFTWARE_THEN_WELDER     # the read itself did fill the profile


@pytest.mark.parametrize("channel", ["email", "whatsapp"])
def test_older_resume_received_later_preserves_searchable_current_role_without_placement(channel, request, monkeypatch):
    from app.db.models import Application
    from app.services.candidate_search import Search, search_candidates

    if channel == "email":
        mailbox = request.getfixturevalue("intake")
        sessions = mailbox.sessions
    else:
        sessions, settings = request.getfixturevalue("setup")

    contact = {"name": "Example Person", "phone": "+919000000202", "email": "later@example.test"}
    with sessions() as db:
        db.add(Candidate(id="resume-return", ref="TEST-RETURN", source=Source(channel), **contact,
                         work_history=[{"designation": "Electrical Engineer", "period": "2025-05 - Present (1 year 2 months)"}]))
        db.commit()

    old_cv = "Work history\nWelder | 2017 - 2019"
    if channel == "email":
        receipt = email_receipt(mailbox, "Welder application")
        output = extraction(fields={**contact, **NO_JOB})
        output["extractions"]["resume"]["raw"]["pages"][0]["text"] = old_cv
        fake_extraction(monkeypatch, output)
        run(mailbox, receipt)
        with sessions() as db:
            assert db.get(EmailIngestionJob, receipt).candidate_id == "resume-return"
    else:
        receipt = whatsapp_receipt(sessions, settings, message_id="wamid.older-cv", file_name="welder.pdf")
        candidate_id, _, _ = read(sessions, receipt, settings, {**contact, **NO_JOB}, page_text=old_cv)
        assert candidate_id == "resume-return"

    with sessions() as db:
        assert db.scalar(select(Application.id).where(Application.candidate_id == "resume-return")) is None
        rows = search_candidates(db, Search(q="Electrical Engineer"), 0, 20)["items"]
        assert any(row["id"] == "resume-return" and row["jobTitle"] == "Electrical Engineer" for row in rows)
