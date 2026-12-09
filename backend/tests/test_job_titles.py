"""The one job title per candidate: the pure rules (app/services/job_titles.py). No database."""
from datetime import date

import pytest

from app.services.job_titles import (
    CATALOGUE, MAX_LENGTH, TITLES, Evidence, by_recency, canonical_title, catalogue_title, clean_typed_title, derive_title,
    most_recent_title, plausible_title,
)

TODAY = date(2026, 12, 9)


def title(**evidence):
    return derive_title(Evidence(**evidence), TODAY)


# ------------------------------------------------------------------------------------------------ the most recent job

def test_software_developer_then_welder_is_a_welder():
    # The user's own case: ten years in software long ago, a welder now. The latest job wins, not the longest one.
    history = [{"company": "Infotech", "designation": "Software Developer", "period": "2008 - 2018"},
               {"company": "Gulf Steel", "designation": "Welder", "period": "2022 - Present"}]
    assert title(work_history=history) == ("Welder", "experience")
    assert title(work_history=list(reversed(history))) == ("Welder", "experience")
    # The same jobs read from a resume (start / end keys) give the same title.
    resume = [{"title": "Software Developer", "start": "Jan 2008", "end": "Dec 2018"}, {"title": "TIG Welder", "start": "2022", "end": "Till date"}]
    assert title(resume_experience=resume) == ("Welder", "experience")


@pytest.mark.parametrize("ongoing", ["Present", "current", "Till Date", "now", "ongoing", "to date"])
def test_an_ongoing_job_ends_today(ongoing):
    history = [{"designation": "Electrician", "period": f"2019 - {ongoing}"}, {"designation": "Plumber", "period": "2015 - 2026"}]
    assert most_recent_title(history, TODAY) == "Electrician"


def test_a_tie_on_the_end_goes_to_the_later_start():
    history = [{"designation": "Helper", "period": "2010 - 2024"}, {"designation": "Mason", "period": "2021 - 2024"}]
    assert most_recent_title(history, TODAY) == "Mason"


def test_dated_jobs_beat_undated_ones_and_with_no_dates_the_first_listed_wins():
    assert most_recent_title([{"designation": "Painter"}, {"designation": "Carpenter", "period": "2012 - 2014"}], TODAY) == "Carpenter"
    # CVs list the latest job first.
    assert most_recent_title([{"designation": "Scaffolder"}, {"designation": "Helper"}], TODAY) == "Scaffolder"


def test_a_latest_job_without_a_usable_title_falls_to_the_next_most_recent():
    history = [{"designation": "", "period": "2023 - Present"}, {"designation": "N/A", "period": "2020 - 2023"},
               {"designation": "Steel Fixer", "period": "2016 - 2020"}, {"designation": "Driver", "period": "2010 - 2016"}]
    assert most_recent_title(history, TODAY) == "Steel Fixer"
    assert [entry["designation"] for entry in by_recency(history, TODAY)][:3] == ["", "N/A", "Steel Fixer"]


def test_newest_role_across_the_saved_history_and_resume_wins():
    assert title(work_history=[{"designation": "Plumber", "period": "2010 - 2012"}],
                 resume_experience=[{"title": "Electrician", "start": "2020", "end": "present"}]) == ("Electrician", "experience")


def test_merged_email_resumes_compete_by_role_dates_on_save():
    from app.db.models import Candidate
    from app.services import job_title_sync
    from app.services.candidate_identity import merge_ocr_data

    candidate = Candidate(source_detail="email_message:first", work_history=[{"designation": "Mason", "period": "2018-2020"}],
                          ocr_data={"resume": {"experience": [{"title": "Driver", "end": "2021"}]}})
    # An undated headline and a later email containing an older job both lose to the dated electrical work.
    for resume in ({"designation": "Chef", "experience": [{"title": "Electrician", "start": "2023", "end": "present"}]},
                   {"experience": [{"title": "Painter", "end": "2019"}]}):
        candidate.ocr_data = merge_ocr_data(candidate.ocr_data, {"resume": resume})
    assert derive_title(job_title_sync._evidence(candidate, None), TODAY) == ("Electrician", "experience")

    candidate.work_history = [{"designation": "Welder", "period": "2025 - present"}]
    assert derive_title(job_title_sync._evidence(candidate, None), TODAY) == ("Welder", "experience")
    candidate.job_title, candidate.job_title_source = "Pipe Fitter", "manual"
    assert job_title_sync._plan(candidate) is None


def test_undated_and_malformed_additional_documents_leave_the_primary_fallback():
    from app.db.models import Candidate
    from app.services import job_title_sync

    candidate = Candidate(source_detail="email_message:first", ocr_data={
        "resume": {"designation": "Mason"},
        "additional_documents": [
            None, {"passport": {"experience": [{"title": "Driver", "end": "present"}]}},
            {"resume": {"experience": {"title": "Welder", "end": "present"}}},
            {"resume": {"designation": "Painter", "experience": [None, {"title": "Chef"}]}},
        ],
    })
    assert derive_title(job_title_sync._evidence(candidate, None), TODAY) == ("Mason", "resume")


def test_new_cvs_have_their_own_role_limit_when_the_primary_history_is_full():
    from app.services.job_titles import MAX_ADDITIONAL_DOCUMENTS, MAX_HISTORY_ROWS

    old = {"title": "Painter", "end": "2010"}
    outside_limit = {"title": "Driver", "end": "present"}
    last_cv = [old] * (MAX_HISTORY_ROWS - 1) + [{"title": "Mason", "end": "2022"}, outside_limit]
    histories = [[outside_limit]] + [None] * (MAX_ADDITIONAL_DOCUMENTS - 1) + [last_cv]
    assert title(resume_experience=[old] * MAX_HISTORY_ROWS, additional_resume_histories=histories) == ("Mason", "experience")


# ------------------------------------------------------------------------------------------------------ the priorities

@pytest.mark.parametrize("detail", [None, "person_review:review-1", "Gulf Agency", "email_message:first"])
def test_email_source_without_a_receipt_uses_dated_experience(detail):
    from app.db.models import Candidate, Source
    from app.services import job_title_sync

    candidate = Candidate(source=Source.email, source_detail=detail, designations=["Mason"],
                          work_history=[{"title": "Driver"}])
    assert derive_title(job_title_sync._evidence(candidate, None), TODAY) == ("Mason", "preferred")
    candidate.ocr_data = {"additional_documents": [{"resume": {"experience": [{"title": "Painter", "end": "2024"}]}}]}
    assert derive_title(job_title_sync._evidence(candidate, None), TODAY) == ("Painter", "experience")
    candidate.field_sources = {"screening.jobPreference": "manual"}
    assert derive_title(job_title_sync._evidence(candidate, None), TODAY) == ("Mason", "preferred")


def test_the_sources_in_priority_order():
    everything = dict(
        designations=["Mason"], preference_mark="manual", work_history=[{"designation": "Welder", "period": "2020 - Present"}], job_applied="Driver",
        headline="Electrician", channel="email", message_text="Application for Plumber", resume_text="Position applied for: Painter",
        skills=["Carpentry"],
    )
    expected = [("Mason", "preferred"), ("Welder", "experience"), ("Driver", "resume"), ("Electrician", "resume"),
                ("Plumber", "email"), ("Painter", "resume")]
    for key, answer in zip(["designations", "work_history", "job_applied", "headline", "message_text", "resume_text"], expected):
        assert title(**everything) == answer, key
        everything.pop(key)
    assert title(**everything) == ("Carpenter", "skills")
    everything.pop("skills")
    assert title(**everything) == (None, None)


def test_a_job_preferred_copied_from_the_resume_headline_does_not_hide_the_latest_job():
    # The resume reader copies the CV's headline into "job preferred". When that headline is an old title, the latest job
    # still wins; a job preferred typed by staff (marked manual) stays first.
    old = dict(designations=["Software Developer"], headline="Software Developer",
               work_history=[{"designation": "Software Developer", "period": "2008 - 2018"}, {"designation": "Welder", "period": "2022 - Present"}])
    assert title(**old) == ("Welder", "experience")
    assert title(**old, preference_mark="extracted") == ("Welder", "experience")
    assert title(**old, preference_mark="manual") == ("Software Developer", "preferred")
    assert title(designations=["Senior Software Developer"], preference_mark="extracted") == ("Software Developer", "resume")


def test_an_email_subject_or_an_attachment_name_gives_the_title():
    assert title(channel="email", message_text="Application for the post of Welder") == ("Welder", "email")
    assert title(channel="email", message_text="Resume", message_files=["scan_1.jpg", "Pipe-Fitter_CV.pdf"]) == ("Fitter", "email")
    # Catalogue titles only: a subject that names no known trade gives nothing (never the plausible-title fallback).
    assert title(channel="email", message_text="Application for the post of Glass Glazier") == (None, None)
    assert title(channel="email", message_text="Fwd: documents", message_files=["Labour Card.pdf"]) == (None, None)


def test_a_whatsapp_caption_or_file_name_gives_the_title():
    assert title(channel="whatsapp", message_files=["Electrician CV.pdf"]) == ("Electrician", "whatsapp")
    assert title(channel="whatsapp", message_text="my cv for steel fixer job", message_files=["IMG_2024.jpg"]) == ("Steel Fixer", "whatsapp")
    # A chat line naming only a generic word ("manager", "helper") is not a title.
    assert title(channel="whatsapp", message_text="I am the manager, sending my brother's CV") == (None, None)


def test_resume_text_labelled_line_headline_then_a_clear_most_frequent_trade():
    assert title(resume_text="CURRICULUM VITAE\nName: Ravi\nPosition Applied For : Mason\n") == ("Mason", "resume")
    assert title(resume_text="RAVI KUMAR\nELECTRICIAN\nPhone 9000000001\n") == ("Electrician", "resume")
    # A headline listing two trades is not clear; the most frequent one then decides.
    assert title(resume_text="RAVI KUMAR\nWelder & Fabricator\nFabricator at ACME. Fabricator at Gulf Steel.") == ("Fabricator", "resume")
    assert title(resume_text="Plumber. Plumber. Mason.") == ("Plumber", "resume")
    frequent = "Worked on plumbing lines. Plumber for villas. Plumber at site. Electrician helper once."
    assert title(resume_text=frequent) == ("Plumber", "resume")
    # Only one mention, or a tie, is not clear enough.
    assert title(resume_text="I did some plumbing and electrical work and also masonry.") == (None, None)


def test_skills_are_the_last_resort_and_generic_words_do_not_count():
    assert title(skills=["MIG welding", "Grinding"]) == ("Welder", "skills")
    assert title(skills=["Team management", "Supervisor"]) == (None, None)


@pytest.mark.parametrize("evidence", [
    dict(work_history="Welder at ACME"), dict(work_history=[1, None, "Welder", {"designation": 5}, ["x"]]),
    dict(work_history={"designation": "Welder"}), dict(resume_experience={"title": "Welder"}), dict(designations={"a": "b"}),
    dict(designations=[None, 3, {"x": 1}]), dict(headline=["", None]), dict(job_applied=7), dict(skills="welding, grinding"),
    dict(channel=5, message_text=["x"]), dict(resume_text=12345), dict(preference_mark=["manual"]),
])
def test_odd_shapes_never_fail(evidence):
    found, source = title(**evidence)
    assert found is None or found in TITLES or isinstance(found, str)
    assert (found is None) == (source is None)


# ------------------------------------------------------------------------------------------------------- the catalogue

@pytest.mark.parametrize(("raw", "expected"), [
    ("Chef", "Chef"), ("Head Chef", "Chef"), ("Sous Chef", "Chef"), ("Commis 1", "Chef"), ("Commis Chef", "Chef"), ("CDP", "Chef"),
    ("C.D.P.", "Chef"), ("Chef de Partie", "Chef"), ("Tandoor Chef", "Chef"), ("Tandoori cook", "Chef"), ("Indian cuisine chef", "Chef"),
    ("Cook", "Cook"), ("Arabic Cook", "Cook"),
    ("TIG Welder", "Welder"), ("MIG welder", "Welder"), ("6G Welder", "Welder"), ("Pipe Welder", "Welder"), ("Welder Grade A", "Welder"),
    ("Pipe Fitter", "Fitter"), ("Steel Fitter", "Fitter"), ("Mechanical Fitter", "Fitter"),
    ("Steel Fixer", "Steel Fixer"), ("Bar Bender", "Steel Fixer"),
    ("Electrician", "Electrician"), ("Wireman", "Electrician"), ("Electrical Technician", "Electrician"), ("Sr. Electrician", "Electrician"),
    ("Heavy Driver", "Driver"), ("Light Vehicle Driver", "Driver"), ("Bus driver", "Driver"),
    ("Mason", "Mason"), ("Scaffolder", "Scaffolder"), ("Security Guard", "Security Guard"),
])
def test_catalogue_collapses_variants(raw, expected):
    assert canonical_title(raw) == expected


def test_catalogue_is_unique_and_titles_map_to_themselves():
    assert len(TITLES) == len(set(TITLES)) == len(CATALOGUE) == 66
    for name in TITLES:
        assert canonical_title(name) == name, name


def test_a_driving_licence_is_not_a_driver_and_a_labour_card_is_not_a_labourer():
    assert catalogue_title("Driving licence") is None
    assert catalogue_title("Labour card") is None and canonical_title("Labour Card") is None


def test_plausible_fallback_is_short_alphabetic_and_not_junk():
    assert canonical_title("glass glazier") == "Glass Glazier"
    assert canonical_title("Tile Setter") == "Mason"     # the catalogue knows this one
    assert canonical_title("Senior Glass Glazier") == "Glass Glazier"
    for junk in ("Resume", "Curriculum Vitae", "Passport copy", "1234", "a b c d e f", "Dubai", "", None, "CV_2024.pdf"):
        assert plausible_title(junk) is None, junk
    assert canonical_title("glass glazier", fallback=False) is None


# ----------------------------------------------------------------------------------------------------------- typed titles

def test_a_typed_title_is_tidied_but_kept_as_typed():
    assert clean_typed_title("  pipe   fitter ") == "Pipe Fitter"
    assert clean_typed_title("WELDER") == "Welder"
    assert clean_typed_title("welder") == "Welder"
    assert clean_typed_title("MEP Supervisor") == "MEP Supervisor"        # mixed case is the person's own spelling
    assert clean_typed_title("mep supervisor", known=["MEP Supervisor"]) == "MEP Supervisor"
    assert clean_typed_title("chef") == "Chef" and clean_typed_title("HEAD CHEF") == "Head Chef"   # typed text is not re-mapped
    assert clean_typed_title("") == clean_typed_title("   ") == clean_typed_title(None) == ""
    assert clean_typed_title("x" * MAX_LENGTH) == "X" + "x" * (MAX_LENGTH - 1)
    with pytest.raises(ValueError):
        clean_typed_title("x" * (MAX_LENGTH + 1))
