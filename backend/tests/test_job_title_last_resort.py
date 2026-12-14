"""The last resort: a candidate every rule leaves without a job title still gets one from any usable evidence (the whole resume
text, the job applied for, the orders applied to, the job preferred). The strict rules come first, unchanged."""
from datetime import date

from sqlalchemy import text

from app.db import models as m
from app.services import job_title_sync
from app.services.job_titles import Evidence, derive_title, last_resort_title
from test_candidate_workflows import db  # noqa: F401  (fixture)
from test_database_naming import schema_database  # noqa: F401  (fixture)

TODAY = date(2026, 12, 14)
PROSE = ("Hard-working person with 6 years in the Gulf. I worked as a welder on pipelines, mostly welding of carbon steel "
         "and some grinding. Good at welding in tight spaces. Also some painting.")


def full(**evidence):
    return derive_title(Evidence(**evidence), TODAY, last_resort=True)


def test_a_resume_without_a_title_line_gets_the_trade_it_mentions_most():
    assert full(resume_text=PROSE) == ("Welder", "resume")
    assert derive_title(Evidence(channel="email", resume_text=PROSE), TODAY) == (None, None), "the strict intake rules find nothing"
    assert derive_title(Evidence(resume_text="Did some plumbing and electrical work."), TODAY) == (None, None)
    # One mention is enough; a tie goes to the trade named first; generic words never count.
    assert full(resume_text="I did some plumbing and electrical work and also masonry.") == ("Plumber", "resume")
    assert full(resume_text="Engineer, supervisor, helper and manager. Team player.") == (None, None)
    # Intake (e-mail / WhatsApp) profiles too, and text that is only on the stored OCR pages.
    assert full(channel="email", resume_text=PROSE) == ("Welder", "resume")
    assert full(candidate_source="whatsapp", resume_page_texts=["Personal details", PROSE]) == ("Welder", "resume")


def test_the_job_applied_for_and_the_job_preferred_come_after_the_resume():
    assert full(channel="whatsapp", job_applied="Electrician") == ("Electrician", "resume")
    assert full(job_applied="Electrician") == ("Electrician", "resume")
    assert full(channel="email", job_applied="Electrician", resume_text=PROSE) == ("Welder", "resume")
    assert full(candidate_source="email", designations=["Mason"]) == ("Mason", "preferred")
    assert full(candidate_source="email", job_applied="N/A", applied_orders=["Steel Fixer"], designations=["Mason"]) == ("Steel Fixer", "resume")


def test_nothing_at_all_stays_empty_and_the_rules_still_come_first():
    assert full() == (None, None)
    assert full(channel="email", job_applied="N/A", designations=["", None], resume_text="SECRET RAW DOCUMENT TEXT") == (None, None)
    assert last_resort_title(Evidence(resume_text=12345, resume_page_texts="x", job_applied=7)) is None
    # Skills alone stay the rule they were: intake profiles with nothing but skills are left for review.
    assert full(channel="email", skills=["Welding"]) == (None, None)
    # A profile the rules can read keeps the rules' answer.
    assert full(work_history=[{"designation": "Driver", "period": "2022 - Present"}], resume_text=PROSE) == ("Driver", "experience")
    assert full(resume_text="RAVI KUMAR\nELECTRICIAN\n" + PROSE) == ("Electrician", "resume")


def test_the_startup_fill_titles_existing_rows_from_resume_text_job_applied_and_applied_orders(db):
    db.add(m.Client(id="cl", name="Contact"))
    db.flush()
    db.add_all([m.Company(id="co", client_id="cl", name="Employer"), m.Designation(id="de", title="Scaffolder")])
    db.flush()
    db.add(m.Order(id="o1", company_id="co", designation_id="de", openings=2))
    people = {
        "lr-prose": dict(source=m.Source.whatsapp, resume_text=PROSE),
        "lr-applied": dict(source=m.Source.email, source_claims={"jobApplied": "Electrician"}),
        "lr-order": dict(source=m.Source.email),
        "lr-nothing": dict(source=m.Source.email, resume_text="SECRET RAW DOCUMENT TEXT"),
    }
    for n, (candidate_id, fields) in enumerate(people.items()):
        db.add(m.Candidate(id=candidate_id, ref=f"LR-{n}", name=f"Candidate {n}", phone=f"900000040{n}", **fields))
    db.flush()
    db.add(m.Application(id="lr-app", candidate_id="lr-order", order_id="o1"))
    db.commit()
    # As production has them: never given a title (no source).
    db.execute(text("UPDATE crm_candidates SET job_title = NULL, job_title_source = NULL WHERE id LIKE 'lr-%'"))
    db.commit()

    counts = job_title_sync.refresh_all(db, only_missing=True, repair_generic_intake=True, batch_size=2)
    db.expire_all()
    got = {cid: (db.get(m.Candidate, cid).job_title, db.get(m.Candidate, cid).job_title_source) for cid in people}
    assert got == {"lr-prose": ("Welder", "resume"), "lr-applied": ("Electrician", "resume"),
                   "lr-order": ("Scaffolder", "resume"), "lr-nothing": (None, None)}
    assert counts["updated"] == 3 and counts["skipped"] == 0
    assert job_title_sync.refresh_all(db, only_missing=True)["updated"] == 0, "a second fill changes nothing"


def test_the_save_hook_uses_the_last_resort_for_a_new_candidate(db):
    db.add(m.Candidate(id="lr-new", ref="LR-NEW", name="New", phone="9000000499", source=m.Source.email, resume_text=PROSE))
    db.commit()
    db.expire_all()
    candidate = db.get(m.Candidate, "lr-new")
    assert (candidate.job_title, candidate.job_title_source) == ("Welder", "resume")
