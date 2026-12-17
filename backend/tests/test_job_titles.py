"""The one job title per candidate: the pure rules (app/services/job_titles.py). No database."""
from datetime import date
from pathlib import Path
from runpy import run_path

import pytest

from app.services.job_titles import (
    CATALOGUE, MAX_LENGTH, TITLES, Evidence, by_recency, canonical_title, catalogue_title, clean_typed_title, derive_title,
    INTAKE_SPECIALTY_REPAIR_TITLES, most_recent_title, plausible_title,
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
    assert title(resume_experience=resume) == ("TIG Welder", "experience")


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


@pytest.mark.parametrize("source", ["email", "whatsapp"])
def test_electrical_engineer_ocr_spelling_in_employer_rows_and_raw_resume(source):
    from app.db.models import Candidate, Source
    from app.services import form_extraction, job_title_sync

    raw = {"designation": "Driver", "experience": [
        {"company": "Old employer", "title": "Driver", "end": "2024"},
        {"company": "Current employer", "title": "Eletrical Engineer", "start": "2025-05",
         "end": "Present", "duration_human": "1 year 2 months"},
    ]}
    history = form_extraction.resume_values(raw)["work_history"]
    assert history[1]["period"] == "2025-05 - Present (1 year 2 months)"
    frozen = run_path(str(Path(__file__).resolve().parents[1] / "alembic/versions/0072_candidate_job_title.py"))
    for saved_history, resume in ((history, {}), ([], raw)):
        candidate = Candidate(source=Source(source), source_detail="person_review:old", work_history=saved_history,
                              ocr_data={"resume": resume})
        row = dict(source=source, source_detail=candidate.source_detail, work_history=saved_history, primary_resume=resume,
                   additional_resumes=[], preference_mark=None, job_applied=None, designations=[], skills=[])
        expected = ("Electrical Engineer", "experience")
        assert derive_title(job_title_sync._evidence(candidate, None), TODAY) == expected
        assert derive_title(job_title_sync.row_evidence(row), TODAY) == expected
        assert frozen["derive_title"](frozen["_row_evidence"](row), TODAY) == expected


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


@pytest.mark.parametrize("source", ["email", "whatsapp"])
@pytest.mark.parametrize("saved_designation,raw_designation", [("Engineer", "Design Engineer"), ("Design Engineer", "Engineer")])
def test_same_october_employment_preserves_designation_on_save_and_refresh(source, saved_designation, raw_designation):
    from app.db.models import Candidate, Source
    from app.services import form_extraction, job_title_sync

    raw = {"designation": "Software Engineer", "experience": [
        {"company": "Former employer", "title": "Welder", "start": "2011", "end": "Sep 2024"},
        {"company": "Current employer", "title": saved_designation, "designation": raw_designation,
         "start": "Oct 2024", "end": "Present", "duration_human": "2 years 2 months"},
    ]}
    history = form_extraction.resume_values(raw)["work_history"]
    assert (history[-1]["designation"], history[-1]["period"]) == (saved_designation, "Oct 2024 - Present (2 years 2 months)")
    page = "Work history\nEngineer | Oct 2024 - Present"
    candidate = Candidate(source=Source(source), work_history=history, ocr_data={"resume": {**raw, "pages": [{"text": page}]}})
    row = dict(source=source, source_detail=None, work_history=history, primary_resume={**raw, "page_text": page},
               additional_resumes=[], preference_mark="extracted", job_applied="Driver", designations=["Software Engineer"], skills=[])
    for evidence in (job_title_sync._evidence(candidate, None), job_title_sync.row_evidence(row)):
        assert derive_title(evidence, TODAY) == ("Design Engineer", "experience")


@pytest.mark.parametrize("raw,expected,legacy", [
    ("Design Engineer", "Design Engineer", "Engineer"), ("Planning Engineer", "Planning Engineer", "Engineer"),
    ("Design Engineer.", "Design Engineer", "Engineer"), ("Design Engineer – Qatar", "Design Engineer", "Engineer"),
    ("ELETRICAL DESGIN ENGINER", "Electrical Design Engineer", None),
    ("Sr. Electrical Design Engineer", "Electrical Design Engineer", "Electrical Engineer"),
    ("Mechanical Design Engineer", "Mechanical Design Engineer", "Mechanical Engineer"),
    ("Civil Planning Engineer", "Civil Planning Engineer", "Civil Engineer"),
    ("Piping Design Engineer", "Piping Design Engineer", "Engineer"), ("GEOTECHNICAL ENGINEER", "Geotechnical Engineer", "Engineer"),
    ("bim coordination engineer", "BIM Coordination Engineer", "Engineer"), ("QA/QC Engineer", "QA/QC Engineer", "Engineer"),
    ("Crane Operator", "Crane Operator", "Equipment Operator"), ("cnc operator", "CNC Operator", "Machinist"),
    ("Desalination Console Operator", "Desalination Console Operator", "Operator"),
    ("Software Test Engineer", "Software Developer", "Software Developer"), ("Safety Engineer", "Safety Officer", "Safety Officer"),
    ("TIG Welder", "Welder", "Welder"), ("Tandoor Chef", "Chef", "Chef"), ("Sewing Machine Operator", "Tailor", "Tailor"),
])
def test_catalogue_mapping_remains_available_for_preferences_and_inference(raw, expected, legacy):
    assert canonical_title(raw, intake=True) == expected
    assert canonical_title(expected, intake=True) == expected
    if legacy:
        assert title(candidate_source="email", designations=[raw], preference_mark="manual") == (legacy, "preferred")
        if legacy != expected:
            assert legacy in INTAKE_SPECIALTY_REPAIR_TITLES


@pytest.mark.parametrize("source", ["email", "whatsapp", "walk_in"])
@pytest.mark.parametrize(("designation", "expected"), [
    ("TIG Welder", "TIG Welder"),
    ("Senior Pipe Welder (6G)", "Senior Pipe Welder (6G)"),
    ("ELETRICAL DESGIN ENGINER", "Electrical Design Engineer"),
    ("Senior Pipe Fitter", "Senior Pipe Fitter"),
    ("Tandoor Chef", "Tandoor Chef"),
    ("Software Test Engineer", "Software Test Engineer"),
    ("CNC Operator", "CNC Operator"),
    ("Sr. Electrical Design Engineer", "Sr. Electrical Design Engineer"),
    ("QA/QC Engineer", "QA/QC Engineer"),
])
def test_recent_work_preserves_designation_independently_of_category(source, designation, expected):
    history = [
        {"designation": "Painter", "period": "2017 - 2020"},
        {"designation": designation, "category": "Construction", "period": "2021 - Present"},
    ]
    assert title(candidate_source=source, work_history=history) == (expected, "experience")
    if source != "walk_in":
        assert title(channel=source, resume_text=f"Work history\nDesignation: {designation} | 2021 - Present") == (expected, "experience")


def test_recent_designation_refines_a_generic_automatic_preference():
    evidence = dict(designations=["Manager"], work_history=[{"designation": "Operations Manager"}])
    assert title(**evidence) == ("Operations Manager", "experience")
    assert title(**evidence, preference_mark="manual") == ("Manager", "preferred")


def test_dated_specific_work_can_replace_an_unrelated_generic_automatic_preference():
    assert title(designations=["Manager"], work_history=[
        {"designation": "Pipe Fitter", "period": "2024 - Present"},
    ]) == ("Pipe Fitter", "experience")
    assert title(designations=["Manager"], work_history=[{"designation": "Pipe Fitter"}]) == ("Manager", "preferred")


def test_recent_job_title_ignores_category_only_work_history():
    history = [
        {"category": "Construction", "period": "2022 - Present"},
        {"designation": "TIG Welder", "period": "2020 - 2021"},
    ]
    assert title(candidate_source="email", work_history=history) == ("TIG Welder", "experience")


def test_repair_covers_only_old_catalogue_groups_with_new_intake_specialties():
    examples = ["Piping Design Engineer", "Electrical Design Engineer", "Civil Planning Engineer", "Mechanical Design Engineer",
                "Crane Operator", "Lathe Operator", "Desalination Console Operator"]
    assert {canonical_title(raw) for raw in examples} == INTAKE_SPECIALTY_REPAIR_TITLES
    assert all(canonical_title(raw, intake=True) == raw for raw in examples)


@pytest.mark.parametrize("noise", ["Responsible for piping design engineer", "Dear Geotechnical Engineer",
                                   "Example Industries Ltd Engineer", "Assisted the drilling operator", "reports to Engineer",
                                   "Responsible for the Design Engineer – Qatar"])
def test_intake_rejects_noisy_designations_and_unlabelled_prose(noise):
    assert title(candidate_source="email", work_history=[{"designation": noise, "period": "Oct 2024 - Present"}]) == (None, None)
    assert title(channel="whatsapp", resume_text=f"Work history\nRole: {noise} | Oct 2024 - Present") == (None, None)
    assert title(channel="email", resume_text="Discussed the Geotechnical Engineer\nEducation\nGeotechnical Engineer | 2024") == (None, None)


def test_intake_refines_only_matching_roles_and_employment_periods():
    period = {"start": "Oct 2024", "end": "Present"}
    broad = {"company": "Alpha", "title": "Engineer", **period}
    richer = {"company": "Alpha", "title": "Piping Design Engineer", **period}
    assert title(channel="email", work_history=[broad], resume_experience=[richer]) == ("Piping Design Engineer", "experience")
    for other in (dict(richer, company="Beta"), dict(richer, start="Sep 2024"), dict(richer, title="Welder")):
        assert title(channel="email", work_history=[broad], resume_experience=[other]) == ("Engineer", "experience")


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


@pytest.mark.parametrize("source", ["email", "whatsapp"])
def test_first_usable_undated_primary_role_beats_an_older_resume_headline(source):
    frozen = run_path(str(Path(__file__).resolve().parents[1] / "alembic/versions/0072_candidate_job_title.py"))
    roles = [{"title": "N/A"}, {"title": "TIG Welder", "duration": "6 months"}, {"title": "Driver", "period": "12 years"}]
    for evidence, derive, latest_title in ((Evidence, derive_title, "TIG Welder"),
                                          (frozen["Evidence"], frozen["derive_title"], "Welder")):
        for history in ("work_history", "resume_experience"):
            profile = evidence(candidate_source=source, headline="Mason", **{history: roles})
            assert derive(profile, TODAY) == (latest_title, "experience")
            profile.additional_resume_histories = [[{"title": "Painter", "end": "2018"}]]
            assert derive(profile, TODAY) == ("Painter", "experience")


def test_new_cvs_have_their_own_role_limit_when_the_primary_history_is_full():
    from app.services.job_titles import MAX_ADDITIONAL_DOCUMENTS, MAX_HISTORY_ROWS

    old = {"title": "Painter", "end": "2010"}
    outside_limit = {"title": "Driver", "end": "present"}
    last_cv = [old] * (MAX_HISTORY_ROWS - 1) + [{"title": "Mason", "end": "2022"}, outside_limit]
    histories = [[outside_limit]] + [None] * (MAX_ADDITIONAL_DOCUMENTS - 1) + [last_cv]
    assert title(resume_experience=[old] * MAX_HISTORY_ROWS, additional_resume_histories=histories) == ("Mason", "experience")


# ------------------------------------------------------------------------------------------------------ the priorities

@pytest.mark.parametrize("source", ["email", "whatsapp"])
@pytest.mark.parametrize("detail", [None, "person_review:review-1", "Gulf Agency"])
def test_intake_source_without_a_receipt_uses_cv_evidence(source, detail):
    from app.db.models import Candidate, Source
    from app.services import job_title_sync

    candidate = Candidate(source=Source(source), source_detail=detail, designations=["Mason"])
    assert derive_title(job_title_sync._evidence(candidate, None), TODAY) == (None, None)
    candidate.field_sources = {"screening.jobPreference": "manual"}
    assert derive_title(job_title_sync._evidence(candidate, None), TODAY) == ("Mason", "preferred")
    candidate.ocr_data = {"additional_documents": [{"resume": {"experience": [{"title": "Painter", "end": "2024"}]}}]}
    assert derive_title(job_title_sync._evidence(candidate, None), TODAY) == ("Painter", "experience")


def test_the_sources_in_priority_order():
    everything = dict(
        designations=["Mason"], preference_mark="manual", work_history=[{"designation": "Welder", "period": "2020 - Present"}], job_applied="Driver",
        headline="Electrician", resume_text="Position applied for: Painter",
        skills=["Carpentry"],
    )
    expected = [("Mason", "preferred"), ("Welder", "experience"), ("Driver", "resume"), ("Electrician", "resume"),
                ("Painter", "resume")]
    for key, answer in zip(["designations", "work_history", "job_applied", "headline", "resume_text"], expected):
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


@pytest.mark.parametrize("channel", ["email", "whatsapp"])
def test_intake_requires_role_evidence_and_compares_raw_dates_to_structured_history(channel):
    intake = dict(channel=channel, message_text="Application for Welder", message_files=["Electrician CV.pdf"],
                  designations=["Driver"], job_applied="Chef", skills=["Plumbing"],
                  resume_text="Skills\nPlumber\nPlumbing. Plumbing. Plumbing.")
    assert title(**intake) == (None, None)
    intake["resume_text"] = "Job title: Mason\nWork Experience\nWelder at Gulf Steel (2022 - Present)\n2016 to 2020 | Driver"
    assert title(**intake, headline="Driver") == ("Welder", "experience")
    assert title(**intake, work_history=[{"title": "Painter", "period": "2025 - present"}]) == ("Painter", "experience")
    intake["resume_text"] = "Position: Glass Glazier"
    assert title(**intake) == ("Glass Glazier", "resume")
    intake["resume_text"] = "Designation: Chef\nWork Experience\nWelder since Jan 2023\nMason | 2024"
    assert title(**intake) == ("Welder", "experience")
    intake["resume_text"] = "Education\nWelder | 2019 - 2022\nSkills\nPlumber"
    assert title(**intake) == (None, None)


def test_a_merged_raw_cv_with_only_pages_can_supply_the_latest_job():
    from app.db.models import Candidate
    from app.services import job_title_sync

    candidate = Candidate(source_detail="whatsapp_message:first", ocr_data={
        "resume": {"designation": "Driver", "experience": [{"title": "Driver", "end": "2018"}]},
        "additional_documents": [{"passport": {"pages": [{"text": "Role: Chef"}]}}, {"resume": {"pages": [
            {"text": "Work Experience\nPipe Fitter\nJan 2020 - Mar 2024"}]}}],
    })
    assert derive_title(job_title_sync._evidence(candidate, None), TODAY) == ("Pipe Fitter", "experience")


def test_refresh_preserves_designation_from_the_same_projected_rows_as_the_frozen_migration():
    from app.services import job_title_sync

    frozen = run_path(str(Path(__file__).resolve().parents[1] / "alembic/versions/0072_candidate_job_title.py"))
    # The live projection also carries intake origin and the employer used to reconcile dated jobs.
    employer_keys = {f"'{key}'," for key in ("company", "employer", "organization", "organisation", "company_name")}
    tokens = job_title_sync.PROFILE_SQL.split()
    assert all(tokens.count(key) == 2 for key in employer_keys)  # primary and additional resumes
    assert [token for token in tokens if token not in (*employer_keys, "c.intake_origin,")] == frozen["PROFILE_SQL"].split()
    row = dict(source_detail="person_review:old", designations=["Chef"], skills=["Welding"], preference_mark=None,
               work_history=[], job_applied="Driver", primary_resume={}, additional_resumes=[])
    for source in ("email", "whatsapp"):
        for read, derive, latest_title in (
            (job_title_sync.row_evidence, derive_title, "TIG Welder"),
            (frozen["_row_evidence"], frozen["derive_title"], "Welder"),
        ):
            profile = dict(row, source=source)
            assert derive(read(profile), TODAY) == (None, None)
            assert derive(read(dict(profile, preference_mark="manual")), TODAY) == ("Chef", "preferred")
            profile["primary_resume"] = {"designation": "Painter"}
            assert derive(read(profile), TODAY) == ("Painter", "resume")
            profile["additional_resumes"] = [{"page_text": "Work experience: Driver (2018 - 2020); TIG Welder (2022 - Present)"}]
            assert derive(read(profile), TODAY) == (latest_title, "experience")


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
