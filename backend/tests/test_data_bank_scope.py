"""The Data Bank holds exactly the candidates with no job in progress and no flight: never mapped, unmapped, declined, rejected or
moved to another job. Mapping takes a candidate out at any stage; travelling takes them out for good. Its rows, counts, skill
facets and Excel follow that rule. The list describes the LAST placement and how it ended. The Tasks page, which shares
the search, is not narrowed. Real PostgreSQL (isolated test database only)."""
from datetime import date, datetime, timezone
from io import BytesIO
import json
from urllib.parse import quote
from xml.etree import ElementTree
from zipfile import ZipFile

from sqlalchemy import event, select

from app.db import models as m
from app.services.candidate_search import Search, candidate_skill_facets, export_candidates, placement_ending, pool_counts, search_candidates
from test_candidate_exports import DATA_BANK_HEADERS
from test_candidate_workflows import make_client
from test_daily_work import desk, listing  # noqa: F401  (desk is a fixture)
from test_daily_work import ids as task_ids
from test_daily_work_views import ended_desk
from test_data_bank_search import add, bank  # noqa: F401  (bank is a fixture)
from test_database_naming import schema_database  # noqa: F401  (fixture)

IN_THE_BANK = {'never', 'unmapped', 'declined', 'rejected', 'not-interested', 'twice'}


def placement(db, identifier, candidate, state, stage, reason=None, year=2025):
    db.add(m.Application(id=identifier, candidate_id=candidate, order_id='o-1' if year % 2 else 'o-2', owner_id='asha', current_stage=stage,
                         status=state, closure_reason=reason, created_at=datetime(year, 1, 1, tzinfo=timezone.utc)))


def seed(db):
    """One candidate per way in or out of the Data Bank (o-1 is 'Welder · Al Noor Contracting' in odd years, o-2 'Electrician · Qatar Steelworks')."""
    for identifier, skills in [('never', ['TIG welding']), ('active-1', ['TIG welding']), ('active-7', []), ('unmapped', ['Forklift']),
                               ('declined', []), ('rejected', []), ('not-interested', []), ('travelled', ['Forklift']), ('changed', []),
                               ('remapped', []), ('twice', [])]:
        add(db, identifier, skills=skills, owner_id=None if identifier in ('never', 'active-1') else 'asha',
            work_history=[{'designation': 'Crane Operator', 'period': '2024 - Present'}] if identifier == 'twice' else [])
    active, closed, deployed = m.ApplicationStatus.active, m.ApplicationStatus.closed, m.ApplicationStatus.deployed
    placement(db, 'p-active-1', 'active-1', active, 1)
    placement(db, 'p-active-7', 'active-7', active, 7)
    placement(db, 'p-unmapped', 'unmapped', closed, 2, m.ClosureReason.unmapped)
    placement(db, 'p-declined', 'declined', closed, 6, m.ClosureReason.stage_declined)              # declined after stage 5
    placement(db, 'p-rejected', 'rejected', closed, 4, m.ClosureReason.interview_rejected)          # rejected at the interview
    placement(db, 'p-not-interested', 'not-interested', closed, 3, m.ClosureReason.not_interested)
    placement(db, 'p-travelled', 'travelled', deployed, 13)
    placement(db, 'p-changed-old', 'changed', closed, 1, m.ClosureReason.changed_job, 2024)
    placement(db, 'p-changed-new', 'changed', active, 1, year=2025)                                  # moved to another job: on it now
    placement(db, 'p-remapped-old', 'remapped', closed, 5, m.ClosureReason.offer_declined, 2023)
    placement(db, 'p-remapped-new', 'remapped', active, 2, year=2026)                                # declined once, mapped again
    placement(db, 'p-twice-old', 'twice', closed, 4, m.ClosureReason.interview_rejected, 2023)
    placement(db, 'p-twice-new', 'twice', closed, 2, m.ClosureReason.unmapped, 2024)                 # only the last placement counts
    db.commit()


def bank_ids(db, **filters):
    return {row['id'] for row in search_candidates(db, Search(bank=True, **filters), 0, 50)['items']}


def sheet_rows(payload):
    with ZipFile(BytesIO(payload)) as archive:
        sheet = ElementTree.fromstring(archive.read('xl/worksheets/sheet1.xml'))
    return [[''.join(cell.itertext()) for cell in row.findall('{*}c')] for row in sheet.findall('{*}sheetData/{*}row')]


def test_main_bank_download_has_one_unfiltered_sheet_with_the_ten_profile_fields(bank):
    add(bank, 'complete', name='Asha Rao', passport_no='00123456', dob=date(1991, 4, 7),
        designations=['Fitter', 'Turner'], job_title='Workshop Supervisor', job_title_source='manual',
        total_experience=12, skills=['Lathe', 'Welding'], source='referral', source_detail='  Example Agency  ',
        phone='+919876543210', email='asha@example.test')
    add(bank, 'sparse', name='Ben Roy', source='email', source_detail='email_message:private-id', phone='')
    bank.commit()
    api = make_client(bank, 'admin')
    filters = {'bank': 'true', 'bank_context': 'true', 'sort': 'name', 'direction': 'asc'}
    page = api.get('/api/candidates', params={**filters, 'page_size': 1}).json()
    assert page['total'] == 2 and [row['name'] for row in page['items']] == ['Asha Rao']
    download = api.get('/api/candidates/export', params=filters)
    assert download.status_code == 200
    assert download.headers['content-disposition'] == 'attachment; filename="candidate-data-bank.xlsx"'
    with ZipFile(BytesIO(download.content)) as archive:
        workbook = ElementTree.fromstring(archive.read('xl/workbook.xml'))
        assert [sheet.get('name') for sheet in workbook.findall('{*}sheets/{*}sheet')] == ['Candidates']
        sheet = ElementTree.fromstring(archive.read('xl/worksheets/sheet1.xml'))
        assert sheet.find('{*}autoFilter') is None
    assert sheet_rows(download.content) == [
        DATA_BANK_HEADERS,
        ['Asha Rao', '00123456', '1991-04-07', 'Fitter, Turner', 'Workshop Supervisor', '12', 'Lathe, Welding',
         'Example Agency', '+91 98765 43210', 'asha@example.test'],
        ['Ben Roy', '', '', '', '', '0', '', '', '', ''],
    ]
    empty = api.get('/api/candidates/export', params={**filters, 'skills': 'Carpentry'})
    assert sheet_rows(empty.content) == [DATA_BANK_HEADERS]


def test_the_bank_holds_only_candidates_with_no_job_in_progress_and_no_flight(bank):
    seed(bank)
    assert bank_ids(bank) == IN_THE_BANK
    # Everyone else is untouched: without the flag the search still covers every candidate (Tasks, matching, older callers).
    assert {row['id'] for row in search_candidates(bank, Search(), 0, 50)['items']} == IN_THE_BANK | {'active-1', 'active-7', 'travelled', 'changed', 'remapped'}
    # The bank's pools narrow it further, never widen it.
    assert bank_ids(bank, pool='unassigned') == {'never'}
    assert bank_ids(bank, q='TIG welding') == {'never'}
    assert bank_ids(bank, staff='asha') == IN_THE_BANK - {'never'}


def test_each_row_carries_its_last_job_and_how_it_ended(bank):
    seed(bank)
    rows = {row['id']: row for row in search_candidates(bank, Search(bank=True), 0, 50)['items']}
    assert rows['never']['lastPlacement'] is None
    assert rows['unmapped']['lastPlacement'] == {'job': 'Welder · Al Noor Contracting', 'client': 'Al Noor Contracting', 'outcome': 'Unmapped', 'kind': 'unmapped'}
    assert rows['declined']['lastPlacement'] == {'job': 'Welder · Al Noor Contracting', 'client': 'Al Noor Contracting', 'outcome': 'Declined at 6 · Advance payment', 'kind': 'declined'}
    assert rows['rejected']['lastPlacement']['outcome'] == 'Rejected at 4 · Interview result'
    assert rows['not-interested']['lastPlacement']['outcome'] == 'Not interested'
    assert rows['twice']['lastPlacement'] == {'job': 'Electrician · Qatar Steelworks', 'client': 'Qatar Steelworks', 'outcome': 'Unmapped', 'kind': 'unmapped'}
    # Only the bank's own list carries it.
    assert 'lastPlacement' not in search_candidates(bank, Search(), 0, 50)['items'][0]


def test_outcome_words_follow_the_tasks_closure_families():
    assert placement_ending(m.ClosureReason.changed_job, 1) == ('changed_job', 'Changed job')
    assert placement_ending('offer_declined', 5) == ('declined', 'Declined at 5 · Offer letter')
    assert placement_ending(m.ClosureReason.not_travelling, 13) == ('declined', 'Declined at 13 · Air ticket')
    assert placement_ending(m.ClosureReason.visa_rejected, 10) == ('rejected', 'Rejected at 10 · Visa')
    assert placement_ending(None, 3) == ('closed', 'Closed at 3 · Interview scheduling')


def test_job_and_stage_sort_and_filter_on_the_last_placement(bank):
    seed(bank)
    assert bank_ids(bank, column_filters=json.dumps({'stage': '4'})) == {'rejected'}
    assert bank_ids(bank, column_filters=json.dumps({'stage': '0'})) == {'never'}
    assert bank_ids(bank, column_filters=json.dumps({'order': 'qatar steel'})) == {'twice'}
    by_job = [row['id'] for row in search_candidates(bank, Search(bank=True, sort='order', direction='asc'), 0, 50)['items']]
    assert by_job[0] == 'twice' and by_job[-1] == 'never'      # Electrician before Welder; never mapped (no job) last
    by_stage = [row['id'] for row in search_candidates(bank, Search(bank=True, sort='stage', direction='desc'), 0, 50)['items']]
    assert by_stage[0] == 'declined' and by_stage[-1] == 'never'


def test_last_client_search_filter_and_sort_use_only_the_latest_placement(bank):
    seed(bank)
    al_noor = ['declined', 'not-interested', 'rejected', 'unmapped']  # candidate ID breaks ties in both directions
    assert bank_ids(bank, column_filters=json.dumps({'last_client': 'AL nOoR'})) == set(al_noor)
    assert bank_ids(bank, q='al noor contracting') == set(al_noor)
    assert not bank_ids(bank, column_filters=json.dumps({'last_client': 'Doha Builders'}))
    assert not bank_ids(bank, q='doha builders')
    matches = search_candidates(bank, Search(bank=True, q='qatarsteelworks', rank=True), 0, 50)['items']
    assert [(row['id'], row['matchedIn']) for row in matches] == [('twice', 'details')]
    for direction, expected in [('asc', [*al_noor, 'twice', 'never']), ('desc', ['twice', *al_noor, 'never'])]:
        result = search_candidates(bank, Search(bank=True, sort='last_client', direction=direction), 0, 50)
        assert [row['id'] for row in result['items']] == expected
    current = search_candidates(bank, Search(q='doha builders'), 0, 50)['items']
    assert {row['id'] for row in current} == {'remapped'}


def test_counts_facets_and_export_follow_the_same_rule(bank):
    seed(bank)
    assert pool_counts(bank) == {'all': 6, 'declined': 2, 'rejected': 1, 'not_interested': 0, 'unassigned': 1, 'needs_review': 0}
    assert pool_counts(bank, 'asha')['all'] == 5
    facets = candidate_skill_facets(bank, Search(bank=True))
    assert facets['total'] == 6 and {row['key']: row['count'] for row in facets['skills']} == {'tig welding': 1, 'forklift': 1}
    filters = Search(bank=True, sort='last_client', direction='asc')
    rows = sheet_rows(export_candidates(bank, filters))
    header = rows[0]
    assert [row[0] for row in rows[1:]] == [row['name'] for row in search_candidates(bank, filters, 0, 50)['items']]
    body = {row[header.index('Name')]: row for row in rows[1:]}
    assert set(body) == IN_THE_BANK
    assert body['twice'][header.index('Job Title')] == 'Equipment Operator'
    other_header = sheet_rows(export_candidates(bank, Search()))[0]
    assert 'Last client' not in other_header
    assert other_header[other_header.index('Mapped order') + 1] == 'Stage'


def test_bank_pools_include_initial_calls_and_use_the_same_outcomes_in_counts_lists_and_exports(bank):
    seed(bank)
    add(bank, 'call-rejected', owner_id=None, status=m.CandidateStatus.not_interested, call_interested='rejected')
    add(bank, 'call-declined', status=m.CandidateStatus.not_interested, call_interested='no')
    # Interested again after the placement closed: still in the bank, outside both outcome filters.
    bank.get(m.Application, 'p-rejected').closed_at = datetime(2025, 2, 1, tzinfo=timezone.utc)
    reopened = bank.get(m.Candidate, 'rejected')
    reopened.call_interested, reopened.call_recorded_at = 'yes', datetime(2025, 2, 2, tzinfo=timezone.utc)
    # A later rejection does not put a candidate with an earlier flight back into the bank.
    placement(bank, 'after-flight', 'travelled', m.ApplicationStatus.closed, 4, m.ClosureReason.interview_rejected, 2026)
    bank.commit()
    admin = make_client(bank, 'admin')
    counts = admin.get('/api/candidates/pool-counts').json()
    expected = {'declined': {'declined', 'not-interested', 'call-declined'}, 'rejected': {'call-rejected'}, 'unassigned': {'never', 'call-rejected'}}
    for pool, members in expected.items():
        params = {'bank': 'true', 'bank_context': 'true', 'pool': pool}
        page = admin.get('/api/candidates', params=params).json()
        assert counts[pool] == page['total'] == len(members)
        assert {row['id'] for row in page['items']} == members
        assert admin.get('/api/candidates/skill-facets', params=params).json()['total'] == len(members)
        sheet = admin.get('/api/candidates/export', params=params)
        assert {row[0] for row in sheet_rows(sheet.content)[1:]} == members
    scoped = admin.get('/api/candidates/pool-counts', params={'staff': 'asha'}).json()
    assert (scoped['declined'], scoped['rejected'], scoped['unassigned']) == (3, 0, 0)


def test_endpoints_take_the_bank_flag_and_pool_counts_stay_one_statement(bank):
    seed(bank)
    admin = make_client(bank, 'admin')
    listing_ = admin.get('/api/candidates', params={'bank': 'true', 'page_size': 50})
    assert listing_.status_code == 200, listing_.text
    assert {row['id'] for row in listing_.json()['items']} == IN_THE_BANK and listing_.json()['total'] == 6
    assert admin.get('/api/candidates', params={'page_size': 50}).json()['total'] == 11
    facets = admin.get('/api/candidates/skill-facets', params={'bank': 'true'}).json()
    assert facets['total'] == 6
    sheet = admin.get('/api/candidates/export', params={'bank': 'true'})
    assert sheet.status_code == 200, sheet.text
    assert {row[0] for row in sheet_rows(sheet.content)[1:]} == IN_THE_BANK
    seen = []
    engine = bank.get_bind()
    listen = lambda _conn, _cursor, statement, *_args: seen.append(statement)   # noqa: E731
    event.listen(engine, 'before_cursor_execute', listen)
    try:
        counts = pool_counts(bank)
    finally:
        event.remove(engine, 'before_cursor_execute', listen)
    assert len(seen) == 1 and counts['all'] == 6 and 'unmapped' not in counts


def test_directory_reads_use_the_authenticated_owner_before_filters_and_aggregation(bank):
    bank.add(m.User(id='md', name='Director', email='md@example.test', role=m.Role.manager))
    private_title = 'Orbital Fixture Auditor'
    add(bank, 'mine', owner_id='asha', skills=['Rigging'], job_title='Welder', job_title_source='manual',
        resume_text=f'Previously an {private_title}.')
    add(bank, 'theirs', owner_id='bala', skills=['Inspection'], job_title=private_title, job_title_source='manual')
    add(bank, 'unowned', owner_id=None, skills=['Painting'])
    bank.commit()
    admin, md, asha, bala = [make_client(bank, who) for who in ('admin', 'md', 'asha', 'bala')]
    root = '/api/candidates'
    for supervisor in (admin, md):
        assert supervisor.get(root + '/pool-counts').json()['all'] == 3
        assert supervisor.get(root + '/pool-counts', params={'staff': 'bala'}).json()['all'] == 1
        assert supervisor.get(root + '/job-title-summary').json()['total'] == 3
        assert private_title in supervisor.get(root + '/job-title-options').json()['titles']
        assert [row['id'] for row in supervisor.get(root, params={'staff': 'bala'}).json()['items']] == ['theirs']

    for params in ({}, {'staff': 'bala'}, {'bank': 'true', 'staff': 'bala'}, {'bank_context': 'true', 'staff': 'bala'}):
        response = asha.get(root, params=params)
        assert response.headers["cache-control"] == "private, no-store"
        listing = response.json()
        assert listing['total'] == 1 and [row['id'] for row in listing['items']] == ['mine']
        counts = asha.get(root + '/pool-counts', params={key: value for key, value in params.items() if key != 'bank_context'}).json()
        assert (counts['all'], counts['unassigned']) == (1, 0)
        assert asha.get(root + '/position-groups', params=params).json()['resumes'] == 1
        assert asha.get(root + '/job-title-summary', params=params).json() == {
            'rows': [{'title': 'Welder', 'count': 1}], 'others': 0, 'total': 1}
        facets = asha.get(root + '/skill-facets', params=params).json()
        assert (facets['total'], [skill['label'] for skill in facets['skills']]) == (1, ['Rigging'])
        sheet = sheet_rows(asha.get(root + '/export', params=params).content)
        assert [row[sheet[0].index('Name')] for row in sheet[1:]] == ['mine']

    for bank_flag in ('bank', 'bank_context'):
        # Mixed-mode requests retain bank ownership even when the matching flag is also present.
        facets = asha.get(root + '/skill-facets', params={bank_flag: 'true', 'matchable': 'true', 'staff': 'bala'}).json()
        assert facets['total'] == 1 and facets['skills'][0]['label'] == 'Rigging'

    params = {'bank': 'true', 'bank_context': 'true'}
    assert asha.get(root, params=params).json()['total'] == 3
    assert asha.get(root + '/pool-counts', params={'bank_context': 'true'}).json()['all'] == 3
    scoped = dict(params, staff='bala')
    assert [row['id'] for row in asha.get(root, params=scoped).json()['items']] == ['theirs']
    assert asha.get(root + '/job-title-summary', params=scoped).json()['total'] == 1
    assert asha.get(root + '/position-groups', params=scoped).json()['resumes'] == 1
    assert [skill['label'] for skill in asha.get(root + '/skill-facets', params=scoped).json()['skills']] == ['Inspection']
    sheet = sheet_rows(asha.get(root + '/export', params=scoped).content)
    assert [row[sheet[0].index('Name')] for row in sheet[1:]] == ['theirs']
    assert all(row['id'] == 'mine' for row in asha.get(root, params=dict(params, mine_new='true')).json()['items'])
    assert private_title not in asha.get(root + '/job-title-options').json()['titles']
    assert private_title in bala.get(root + '/job-title-options').json()['titles']


def test_recruiter_can_create_edit_and_delete_shared_bank_profiles_like_an_admin(bank):
    add(bank, 'shared', owner_id='bala')
    add(bank, 'review', owner_id='bala', needs_review=True, status=m.CandidateStatus.needs_review)
    add(bank, 'placed', owner_id='bala')
    add(bank, 'travelled', owner_id='bala')
    placement(bank, 'placed-app', 'placed', m.ApplicationStatus.active, 2)
    placement(bank, 'travelled-app', 'travelled', m.ApplicationStatus.deployed, 13)
    bank.commit()
    client = make_client(bank, 'asha')
    root = '/api/candidates'
    updated = client.patch(root + '/shared', json={'current_city': 'Chennai'})
    assert updated.status_code == 200, updated.text
    # Clearing the review is part of editing, as for an Admin or MD.
    reviewed = client.patch(root + '/review', json={'current_city': 'Chennai', 'mark_reviewed': True})
    assert reviewed.status_code == 200 and reviewed.json()['needsReview'] is False, reviewed.text
    for outside in ('placed', 'travelled'):
        assert client.patch(root + f'/{outside}', json={'current_city': 'Chennai'}).status_code == 403
        assert client.patch(root + f'/{outside}', json={'mark_reviewed': True}).status_code == 403
        assert client.delete(root + f'/{outside}').status_code == 403
    assert client.delete(root + '/shared?withdrawFromOrders=true').status_code == 403
    deleted = client.delete(root + '/shared')
    assert deleted.status_code == 200, deleted.text
    audit = bank.scalar(select(m.AuditEntry).where(m.AuditEntry.action == 'Deleted candidate', m.AuditEntry.entity_id == 'shared'))
    assert audit is not None and audit.actor_id == 'asha'
    created = client.post(root, json={'name': 'Bank Profile Fixture', 'phone': '+919111882769', 'source': 'walk_in'})
    assert created.status_code == 201, created.text
    rows = client.get(root, params={'bank': 'true', 'bank_context': 'true', 'page_size': 100}).json()['items']
    assert {row['id'] for row in rows} == {'review', created.json()['id']}   # 'shared' was deleted; placed and travelled are not in the bank


def test_real_closures_put_candidates_back_and_the_tasks_search_still_finds_mapped_ones(desk):
    """Through the real stage endpoints: c0 declined the offer (stage 5), c1 was rejected at the interview (stage 4), c2 travelled,
    c3 was unmapped, c4 is on the job (moved to stage 3 here); ravi's c10 declined too."""
    apps, _other = ended_desk(desk)
    with desk.sessions() as db:
        db.query(m.Application).filter(m.Application.id == apps['c4']).update({'current_stage': 3})
        db.commit()
    body = listing(desk, 'admin', '/api/candidates?bank=true&page_size=50')
    rows = {row['id']: row['lastPlacement'] for row in body['items']}
    assert set(rows) == {'c0', 'c1', 'c3', 'c10'}
    assert rows['c0'] == {'job': 'Welder · Gulf Builders', 'client': 'Gulf Builders', 'outcome': 'Declined at 5 · Offer letter', 'kind': 'declined'}
    assert rows['c1']['outcome'] == 'Rejected at 4 · Interview result' and rows['c3']['outcome'] == 'Unmapped'
    # The Tasks page is not the Data Bank: its search still finds the candidate on a job (Follow-up) and the one who travelled, and its tabs
    # list the same people as before.
    assert task_ids(listing(desk, 'asha', f"/api/follow-up?q={quote('Candidate 4')}")) == ['c4']
    assert task_ids(listing(desk, 'admin', f"/api/daily-work?view=travelled&staff=asha&q={quote('Candidate 2')}")) == ['c2']
    assert task_ids(listing(desk, 'asha', '/api/daily-work?view=declined')) == ['c0']
    assert task_ids(listing(desk, 'asha', '/api/daily-work?view=rejected')) == ['c1']


def test_a_recruiter_editing_someone_elses_bank_candidate_cannot_change_process_fields(bank):
    """Profile and form fields are open to every recruiter in the Data Bank; the interest level (the call's answer) and the follow-up
    date (a to-do on the owner's list) stay with the candidate's recruiter, an Admin or an MD."""
    from datetime import timedelta
    import pytest
    from fastapi import HTTPException
    from app.api.routers.application_form import FormIn, _body
    from app.services import application_form as service

    class form:   # the service, fed the body exactly as the PUT route builds it
        @staticmethod
        def save_form(db, user, candidate_id, raw):
            return service.save_form(db, user, candidate_id, _body(FormIn.model_validate(raw)))
    add(bank, 'shared', owner_id='bala')
    bank.commit()
    tomorrow = date.today() + timedelta(days=1)
    asha, bala = bank.get(m.User, 'asha'), bank.get(m.User, 'bala')
    form.save_form(bank, asha, 'shared', {'screening': {'nativePlace': 'Thrissur'}})
    for screening in ({'interestLevel': 'interested'}, {'nextFollowUpDate': tomorrow.isoformat()}):
        with pytest.raises(HTTPException) as refused:
            form.save_form(bank, asha, 'shared', {'screening': screening})
        assert refused.value.status_code == 403
        bank.rollback()
    client = make_client(bank, 'asha')
    assert client.patch('/api/candidates/shared', json={'next_follow_up_date': tomorrow.isoformat()}).status_code == 403
    assert client.patch('/api/candidates/shared', json={'interest_level': 'interested'}).status_code == 403
    assert client.patch('/api/candidates/shared', json={'current_city': 'Kochi'}).status_code == 200
    candidate = bank.scalar(select(m.Candidate).where(m.Candidate.id == 'shared').execution_options(populate_existing=True))
    assert candidate.interest_level is None and candidate.next_follow_up_date is None and candidate.native_place == 'Thrissur'
    form.save_form(bank, bala, 'shared', {'screening': {'nextFollowUpDate': tomorrow.isoformat()}})   # the owner may
    assert bank.scalar(select(m.Candidate.next_follow_up_date).where(m.Candidate.id == 'shared')) == tomorrow


def test_industry_sector_filter_matches_the_exact_sector_in_any_case(bank):
    add(bank, 'oil', industry_sector='Oil & Gas')
    add(bank, 'build', industry_sector='Construction')
    add(bank, 'none')
    bank.commit()
    assert bank_ids(bank, column_filters=json.dumps({'industry': 'oil & gas'})) == {'oil'}
    assert bank_ids(bank, column_filters=json.dumps({'industry': 'Construction'})) == {'build'}
    assert bank_ids(bank, column_filters=json.dumps({'industry': 'Gas'})) == set()          # a part of a sector is not that sector
    assert {'oil', 'build', 'none'} <= bank_ids(bank, column_filters=json.dumps({'industry': ''}))
    assert 'none' in bank_ids(bank, column_filters=json.dumps({'industry': '__none__'}))     # "No industry": not filed yet
    assert not {'oil', 'build'} & bank_ids(bank, column_filters=json.dumps({'industry': '__none__'}))
