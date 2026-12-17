"""The Job Title-wise Resume Summary (GET /api/candidates/job-title-summary): resumes per job title for the Data Bank's own search,
Others (no title) and the total, from one grouped statement, kept briefly like the list. Its rows open the list on EXACTLY their title
(the job title filter's quoted form). Real PostgreSQL (isolated test database only)."""
import json

from app.db import models as m
from app.db.models import Candidate, Source
from app.services import response_cache as cache
from app.services.candidate_search import Search, classification_options, export_candidates, job_title_summary, search_candidates
from test_bootstrap_performance import assert_select_budget
from test_candidate_exports import bank_records
from test_data_bank_search import add, bank, map_to  # noqa: F401  (bank is a fixture)
from test_database_naming import schema_database  # noqa: F401  (fixture)
from test_email_intake import intake  # noqa: F401  (fixture)
from test_polling_cache import api, statements_for  # noqa: F401  (api is a fixture)

TITLED = {'chef-1': 'Chef', 'chef-2': 'Chef', 'chef-3': 'chef', 'pastry': 'Pastry Chef', 'welder': 'Welder', 'electrician': 'Electrician', 'blank': '  '}
UNTITLED = {'none-1', 'none-2', 'blank'}
BANK_SUMMARY = {
    'rows': [{'title': 'Chef', 'count': 3}, {'title': 'Electrician', 'count': 1}, {'title': 'Pastry Chef', 'count': 1}, {'title': 'Welder', 'count': 1}],
    'others': 3, 'total': 9,
}


def seed(db):
    """Nine Data Bank candidates (three Chefs, one stored in lower case; a Pastry Chef; three without a title, one of them blank) and two
    who are not in it: a Chef on a job and a Welder who travelled. Titles are typed ("manual"), so no automatic title replaces them."""
    for identifier, title in [*TITLED.items(), ('none-1', None), ('none-2', None), ('active-chef', 'Chef'), ('travelled-welder', 'Welder')]:
        add(db, identifier, job_title=title, job_title_source='manual' if title else None,
            owner_id='bala' if identifier in ('chef-1', 'pastry', 'none-1') else 'asha', source='email' if identifier == 'chef-2' else 'walk_in')
    map_to(db, 'active-chef', 'o-1', stage=4)
    db.add(m.Application(id='app-travelled', candidate_id='travelled-welder', order_id='o-2', owner_id='asha', current_stage=13, status=m.ApplicationStatus.deployed))
    db.commit()


def counts_only(summary):
    return {**summary, "rows": [{"title": row["title"], "count": row["count"]} for row in summary["rows"]]}


def summary(db, **filters):
    return counts_only(job_title_summary(db, Search(bank=True, **filters)))


def listed(db, **filters):
    return {row['id'] for row in search_candidates(db, Search(bank=True, **filters), 0, 50)['items']}


def by_title(column_filter):
    return json.dumps({'job_title': column_filter})


def test_resumes_are_counted_per_title_within_the_bank_most_first_then_a_to_z(bank):
    seed(bank)
    assert summary(bank) == BANK_SUMMARY
    # The total is the list's own total; outside the bank (the Tasks search) the Chef on a job and the Welder who travelled count too.
    assert search_candidates(bank, Search(bank=True), 0, 50)['total'] == BANK_SUMMARY['total']
    everyone = counts_only(job_title_summary(bank, Search()))
    assert everyone['rows'][0] == {'title': 'Chef', 'count': 4} and {'title': 'Welder', 'count': 2} in everyone['rows'] and everyone['total'] == 11


def test_the_summary_follows_the_search_scope_and_every_column_filter(bank):
    seed(bank)
    assert summary(bank, staff='bala') == {'rows': [{'title': 'Chef', 'count': 1}, {'title': 'Pastry Chef', 'count': 1}], 'others': 1, 'total': 3}
    assert summary(bank, column_filters=json.dumps({'source': 'email'})) == {'rows': [{'title': 'Chef', 'count': 1}], 'others': 0, 'total': 1}
    assert summary(bank, q='pastry')['rows'] == [{'title': 'Pastry Chef', 'count': 1}]
    for term, count in [('chef', 4), ('"Chef"', 3), ('""', 3), ('"Driver"', 0)]:
        filters = dict(column_filters=by_title(term))
        assert summary(bank, **filters)['total'] == len(listed(bank, **filters)) == count
    assert summary(bank, column_filters=json.dumps({'job_title': '"Welder"', 'source': 'email'})) == {'rows': [], 'others': 0, 'total': 0}


def test_a_quoted_title_lists_exactly_the_candidates_its_summary_row_counts(bank):
    seed(bank)
    assert listed(bank, column_filters=by_title('"Chef"')) == {'chef-1', 'chef-2', 'chef-3'}      # not the Pastry Chef
    assert listed(bank, column_filters=by_title('"pastry chef"')) == {'pastry'}                   # any case
    assert listed(bank, column_filters=by_title('""')) == UNTITLED                                 # Others: no title, or a blank one
    counts = summary(bank)
    for row in counts['rows']:
        assert search_candidates(bank, Search(bank=True, column_filters=by_title(f'"{row["title"]}"')), 0, 50)['total'] == row['count'], row
    assert search_candidates(bank, Search(bank=True, column_filters=by_title('""')), 0, 50)['total'] == counts['others']
    # The Excel follows the same filter, so the file holds the rows the screen lists.
    rows = bank_records(export_candidates(bank, Search(bank=True, column_filters=by_title('"Chef"'), sort='name', direction='asc')))
    assert [(row['Name'], row['Job Title']) for row in rows] == [('chef-1', 'Chef'), ('chef-2', 'Chef'), ('chef-3', 'chef')]


def test_summary_and_drilldown_share_the_normalized_title_and_keep_its_display_case(bank):
    for identifier, title in [('one', 'HVAC   Engineer'), ('two', 'ＨＶＡＣ\tEngineer'), ('three', 'hvac engineer')]:
        add(bank, identifier, job_title=title, job_title_source='manual')
    add(bank, 'mention', job_title='Cook', job_title_source='manual', resume_text='Assisted an HVAC engineer')
    bank.commit()

    scope = {'bank_context': True, 'q': 'HVAC Engineer'}
    counts = summary(bank, **scope)
    assert counts == {'rows': [{'title': 'HVAC Engineer', 'count': 3}], 'others': 0, 'total': 3}
    for title in (counts['rows'][0]['title'], 'ＨＶＡＣ   engineer'):
        filters = {**scope, 'column_filters': by_title(f'"{title}"')}
        assert listed(bank, **filters) == {'one', 'two', 'three'}


def test_the_endpoint_is_one_statement_kept_briefly_and_follows_candidate_changes(intake, api, monkeypatch):
    with intake.sessions() as db:
        db.add_all([Candidate(id=f'c{n}', ref=f'CND-{n}', name=f'Person {n}', phone=f'90000000{n:02d}', source=Source.walk_in,
                              job_title='Cook' if n % 2 else None, job_title_source='manual' if n % 2 else None) for n in range(6)])
        db.commit()
    path, bank_only = '/api/candidates/job-title-summary', {'bank': 'true'}
    monkeypatch.setenv('CRM_RESPONSE_CACHE', '0')
    response, statements = statements_for(intake, api, path, params=bank_only)
    assert response.status_code == 200, response.text
    assert counts_only(response.json()) == {'rows': [{'title': 'Cook', 'count': 3}], 'others': 3, 'total': 6}
    assert response.headers['cache-control'] == 'private, no-store'
    assert_select_budget(statements, 2)  # sign-in check + the one grouped statement
    bad = api.get(path, params={'column_filters': 'not json'})
    assert bad.status_code == 422 and 'column filters' in bad.json()['detail']

    monkeypatch.setenv('CRM_RESPONSE_CACHE', 'force')
    cache.clear()
    first = api.get(path, params=bank_only).json()
    kept, statements = statements_for(intake, api, path, params=bank_only)
    assert kept.json() == first
    assert_select_budget(statements, 1)
    filtered = {**bank_only, 'column_filters': by_title('"Cook"')}
    assert counts_only(api.get(path, params=filtered).json()) == {'rows': [{'title': 'Cook', 'count': 3}], 'others': 0, 'total': 3}
    kept, statements = statements_for(intake, api, path, params=filtered)
    assert kept.json()['total'] == 3
    assert_select_budget(statements, 1)
    with intake.sessions() as db:
        db.add(Candidate(id='c-new', ref='CND-N', name='New', phone='9000099999', source=Source.walk_in, job_title='Cook', job_title_source='manual'))
        db.commit()
    assert counts_only(api.get(path, params=bank_only).json())['rows'] == [{'title': 'Cook', 'count': 4}]


def test_manual_classification_matches_search_options_and_summary(bank):
    add(bank, "software", job_title="Software Engineer", job_title_source="manual",
        industry_sector="Enterprise Apps", sector="Cloud Platforms", field_sources={"industrySector": "manual"})
    bank.commit()
    scope = dict(column_filters=json.dumps({"industry": "enterprise apps", "sector": "cloud platforms"}))
    assert listed(bank, **scope) == {"software"}
    assert listed(bank, q="Enterprise Apps, Cloud Platforms") == {"software"}
    assert classification_options(bank, Search(bank=True)) == {
        "industries": ["Enterprise Apps"], "sectors": ["Cloud Platforms"],
    }
    counts = job_title_summary(bank, Search(bank=True, **scope))
    assert counts["rows"] == [{"title": "Software Engineer", "count": 1, "category": "Engineering",
                                "industries": ["Enterprise Apps"], "sectors": ["Cloud Platforms"]}]
