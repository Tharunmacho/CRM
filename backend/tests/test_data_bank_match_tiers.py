"""A typed search in the candidate list (the Data Bank, Mapped) lists its rows in three tiers, each in the chosen sort: every term on the
candidate's own identity (name, phone/WhatsApp, email, passport), then every term somewhere other than the resume, then rows that needed
the resume text for at least one term ("Found in resume"). The Excel keeps the same order; paging and the total stay exact; the page is
still one statement. Every other caller of the search is unchanged. Real PostgreSQL (isolated test database only)."""
from datetime import datetime, timedelta, timezone

from sqlalchemy import select, text

from app.db.models import Candidate, Source
from app.services.candidate_search import Search, export_candidates, search_candidates
from test_bootstrap_performance import assert_select_budget
from test_data_bank_scope import sheet_rows
from test_data_bank_search import add, bank  # noqa: F401  (bank is a fixture)
from test_database_naming import schema_database  # noqa: F401  (fixture)
from test_email_intake import intake  # noqa: F401  (fixture)
from test_polling_cache import api, statements_for  # noqa: F401  (api is a fixture)

START = datetime(2026, 1, 1, tzinfo=timezone.utc)
# (id, name, added on day, other details). The resume of every one of them mentions Rajesh.
PEOPLE = [
    ('name-old', 'Rajesh Kumar', 1, dict(current_city='Dubai')),
    ('name-new', 'RAJESH Pillai', 5, dict(email='rajesh.dubai@example.test')),
    ('squeezed', 'Raj Esh Nair', 3, dict()),                                   # "rajesh" without the spaces
    ('detail-old', 'Mohan Lal', 2, dict(skills=['Rajesh lathe'])),
    ('detail-new', 'Anil Das', 6, dict(current_city='Rajeshpur, Dubai')),
    ('resume-old', 'R.yuvaraj', 0, dict(current_city='Dubai')),
    ('resume-new', 'Mohammad Aftab Shah', 4, dict()),
    ('stranger', 'Someone Else', 7, dict(resume='No match here')),
]
IDENTITY, DETAILS, RESUME = ['name-new', 'squeezed', 'name-old'], ['detail-new', 'detail-old'], ['resume-new', 'resume-old']


def seed(db):
    for identifier, name, day, saved_details in PEOPLE:
        details = saved_details.copy()
        resume = details.pop('resume', f'Worked with Rajesh Sharma at the plant. {name}')
        add(db, identifier, name=name, created_at=START + timedelta(days=day), resume_text=resume, **details)
    db.execute(text("UPDATE crm_candidates SET resume_tsv = to_tsvector('simple', resume_text)"))
    db.commit()


def page(db, q, page_no=0, size=50, **filters):
    return search_candidates(db, Search(q=q, bank=True, rank=True, **filters), page_no, size)


def order(db, q, **filters):
    return [(row['id'], row['matchedIn']) for row in page(db, q, **filters)['items']]


def test_one_term_lists_identity_then_details_then_resume_each_newest_first(bank):
    seed(bank)
    assert order(bank, 'rajesh') == [*((i, 'identity') for i in IDENTITY), *((i, 'details') for i in DETAILS), *((i, 'resume') for i in RESUME)]
    # Without the tiers (Tasks, matching, every other caller) the same search is one list in the chosen sort, with no matchedIn.
    plain = search_candidates(bank, Search(q='rajesh', bank=True), 0, 50)['items']
    assert [row['id'] for row in plain] == ['detail-new', 'name-new', 'resume-new', 'squeezed', 'detail-old', 'name-old', 'resume-old']
    assert all('matchedIn' not in row for row in plain)
    # No search: no tiers, and every row says so.
    assert {row['matchedIn'] for row in page(bank, '')['items']} == {None}


def test_within_a_tier_the_chosen_sort_holds(bank):
    seed(bank)
    # PostgreSQL's name collation decides where the mixed-case and spaced names sort within each known tier.
    for direction, by_name in [('asc', Candidate.name.asc()), ('desc', Candidate.name.desc())]:
        by_name_ids = bank.scalars(select(Candidate.id).order_by(by_name, Candidate.id)).all()
        expected = [(i, label) for label, members in [('identity', IDENTITY), ('details', DETAILS), ('resume', RESUME)]
                    for i in by_name_ids if i in members]
        assert order(bank, 'rajesh', sort='name', direction=direction) == expected


def test_several_terms_take_the_tier_of_their_weakest_term(bank):
    seed(bank)
    # Both terms on the identity (name and email) is tier 1; a name with a city is tier 2; anything that needed the resume is tier 3.
    assert order(bank, 'rajesh, dubai') == [('name-new', 'identity'), ('detail-new', 'details'), ('name-old', 'details'), ('resume-old', 'resume')]
    assert order(bank, 'rajesh, sharma') == [(i, 'resume') for i in ['detail-new', 'name-new', 'resume-new', 'squeezed', 'detail-old', 'name-old', 'resume-old']]


def test_a_name_match_never_reads_found_in_resume(bank):
    seed(bank)
    for q in ('rajesh', 'RAJESH', 'rajesh kumar', 'raj esh', 'rajeshnair'):
        rows = page(bank, q)['items']
        named = [row for row in rows if q.replace(' ', '').lower() in row['name'].replace(' ', '').lower()]
        assert named and all(row['matchedIn'] == 'identity' for row in named), q


def test_paging_runs_across_the_tiers_with_an_exact_total(bank):
    seed(bank)
    whole = [i for i, _ in order(bank, 'rajesh')]
    pages = [page(bank, 'rajesh', page_no=n, size=3) for n in range(3)]
    assert [p['total'] for p in pages] == [7, 7, 7]
    assert [row['id'] for p in pages for row in p['items']] == whole
    assert [row['matchedIn'] for row in pages[1]['items']] == ['details', 'details', 'resume']
    assert page(bank, 'rajesh', page_no=9, size=3)['page'] == 2            # past the end: the last page, still tiered


def test_the_excel_lists_a_search_in_the_order_of_the_screen(bank):
    seed(bank)
    for filters in (dict(), dict(sort='name', direction='asc')):
        screen = [row['name'] for row in page(bank, 'rajesh', **filters)['items']]
        rows = sheet_rows(export_candidates(bank, Search(q='rajesh', bank=True, rank=True, **filters)))
        assert [row[rows[0].index('Name')] for row in rows[1:]] == screen


def test_the_list_endpoint_is_tiered_and_still_one_statement(intake, api, monkeypatch):
    with intake.sessions() as db:
        db.add_all([Candidate(id='by-name', ref='CND-1', name='Rajesh Kumar', phone='9000000001', source=Source.walk_in, resume_text='Rajesh'),
                    Candidate(id='by-resume', ref='CND-2', name='R.yuvaraj', phone='9000000002', source=Source.walk_in, resume_text='Reported to Rajesh')])
        db.execute(text("UPDATE crm_candidates SET resume_tsv = to_tsvector('simple', resume_text)"))
        db.commit()
    monkeypatch.setenv('CRM_RESPONSE_CACHE', '0')
    response, statements = statements_for(intake, api, '/api/candidates', params={'bank': 'true', 'bank_context': 'true', 'q': 'rajesh', 'sort': 'name', 'direction': 'asc'})
    assert response.status_code == 200, response.text
    assert [(row['id'], row['matchedIn']) for row in response.json()['items']] == [('by-name', 'identity'), ('by-resume', 'resume')]
    assert response.json()['total'] == 2
    assert_select_budget(statements, 2)  # sign-in check + the one page statement (ids, total and tier together)
    plain = api.get('/api/candidates', params={'bank': 'true'}).json()['items']
    assert {row['matchedIn'] for row in plain} == {None}
