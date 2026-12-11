"""Manual identity, correction, bounded search and export on a guarded test database."""
from datetime import date, datetime, timezone
from io import BytesIO
import re
from types import SimpleNamespace
from zipfile import ZipFile

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.routers import candidates as route
from app.core.deps import current_user
from app.db.session import get_db
from app.db import models as m
from app.services.candidate_identity import normalize_phone, enrich_empty, identity_matches
from app.services.candidate_search import Search, search_candidates
from test_database_naming import schema_database, _migrate
from auto_assign import round_robin_on  # noqa: F401  (fixture: these tests exercise the round-robin, which is opt-in)
import pytest as _pytest

pytestmark = _pytest.mark.usefixtures("round_robin_on")


@pytest.fixture
def db(schema_database):
    _migrate(schema_database, 'head')
    with Session(schema_database, expire_on_commit=False) as db:
        db.add_all([m.User(id='admin', name='Admin', email='admin@example.test', role=m.Role.admin),
                    m.User(id='a', name='A', email='a@example.test', role=m.Role.staff, receives_auto_assign=True),
                    m.User(id='b', name='B', email='b@example.test', role=m.Role.staff, receives_auto_assign=True)])
        db.commit()
        yield db


def make_client(db, who='admin'):
    app = FastAPI(); app.include_router(route.router)
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[current_user] = lambda: db.get(m.User, who)
    return TestClient(app)


def create(db, **values):
    return route.create_candidate(route.CandidateIn(name='Synthetic candidate', phone='9000000001', **values), db, db.get(m.User, 'admin'))


def test_phone_and_whatsapp_are_stored_canonical_and_duplicates_still_match(db):
    first = route.create_candidate(route.CandidateIn(name='Asha', phone='098765 43210', whatsapp='+91 98765 43210'), db, db.get(m.User, 'admin'))
    row = db.get(m.Candidate, first.id)
    assert (row.phone, row.whatsapp) == ('+919876543210', '+919876543210')
    # the same person typed another way is still found (matching compares digits)
    assert [c.id for c, _ in identity_matches(db, {'phone': '9876543210'})] == [row.id]
    assert [c.id for c, _ in identity_matches(db, {'phone': '+91-98765-43210'})] == [row.id]
    # an unreadable value is kept exactly as typed
    second = route.create_candidate(route.CandidateIn(name='Ravi', phone='98765 43211 ext 4'), db, db.get(m.User, 'admin'))
    assert db.get(m.Candidate, second.id).phone == '98765 43211 ext 4'


def test_phone_normalization_does_not_collapse_foreign_country_codes():
    assert normalize_phone('+91 90000 00001') == normalize_phone('0091-9000000001') == normalize_phone('09000000001') == '9000000001'
    assert normalize_phone('+44 90000 00001') != normalize_phone('+91 90000 00001')
    assert normalize_phone('12') == ''


def test_empty_enrichment_preserves_human_zero_and_original_evidence():
    candidate = SimpleNamespace(name='Reviewed human name', total_experience=0, email=None, skills=[], ocr_data={'resume': {'name': 'First'}})
    changed = enrich_empty(candidate, {'name': 'OCR name', 'total_experience': 9, 'email': ' TEST@EXAMPLE.TEST ', 'skills': [' Welding ', 'welding']}, {'resume': {'name': 'Second'}})
    assert candidate.name == 'Reviewed human name' and candidate.total_experience == 0
    assert changed == ['email', 'skills']
    assert candidate.skills == ['Welding'] and candidate.email == 'test@example.test'
    assert candidate.ocr_data == {'resume': {'name': 'First'}, 'additional_documents': [{'resume': {'name': 'Second'}}]}


def test_manual_assignment_snapshot_due_time_notifications_and_sequence(db):
    response = create(db)
    candidate = db.get(m.Candidate, response.id)
    task = db.get(m.Task, response.task_id)
    assert candidate.owner_id == candidate.intake_owner_id == 'a'
    assert candidate.created_by == 'admin'
    assert (task.due_at - task.sla_started_at).total_seconds() == 48 * 3600
    assert task.owner_id == 'a'
    assert candidate.ref.startswith('CND-') and len(candidate.ref) == 36      # an opaque internal key, never shown
    assert not hasattr(response, 'care_id') and not hasattr(response, 'ref')
    assert candidate.care_id is None and candidate.traveller_id is None      # no generated ID
    # Only the new owner is told: the admin who made the candidate is not notified of their own action and gets no copy.
    assert set(db.scalars(select(m.Notification.user_id))) == {'a'}


def test_no_eligible_manual_candidate_is_persisted_for_review(db):
    db.add(m.User(id='manager', name='Manager', email='manager@example.test', role=m.Role.manager))
    for user in db.scalars(select(m.User).where(m.User.role == 'staff')):
        user.on_leave = True
    db.commit()
    created = create(db)
    candidate = db.get(m.Candidate, created.id)
    assert candidate.needs_review and candidate.status == m.CandidateStatus.needs_review
    assert candidate.owner_id is None and created.task_id is None
    assert db.scalar(select(func.count()).select_from(m.Task)) == 0
    # The admin who made it is not told of their own action; the manager hears that it is waiting for a recruiter.
    [notice] = db.scalars(select(m.Notification)).all()
    assert notice.user_id == 'manager' and notice.title == 'Candidate waiting for a recruiter'


def test_approved_leave_excludes_round_robin_without_changing_manual_leave(db):
    from datetime import timedelta
    from zoneinfo import ZoneInfo
    from app.core.config import get_settings
    today = datetime.now(timezone.utc).astimezone(ZoneInfo(get_settings().agency_timezone)).date()
    db.add(m.AttendanceCalendarDay(user_id='a', attendance_date=today, status='PL', reason='Approved leave', actor_id='admin'))
    db.add(m.AttendanceCalendarDay(user_id='b', attendance_date=today + timedelta(days=1), status='UL', reason='Tomorrow only', actor_id='admin'))
    db.commit()
    candidate = db.get(m.Candidate, create(db).id)
    assert candidate.owner_id == 'b'
    assert db.get(m.User, 'a').on_leave is False
    assert db.get(m.User, 'b').on_leave is False


def _rr_pick(db, n=1):
    picked = []
    for _ in range(n):
        picked.append(route.next_owner(db).id)
    db.commit()
    return picked


def test_round_robin_continues_after_pointer_user_became_ineligible(db):
    db.add(m.User(id='c', name='C', email='c@example.test', role=m.Role.staff, receives_auto_assign=True))
    db.commit()
    assert _rr_pick(db, 2) == ['a', 'b']
    # b (the pointer) goes on leave: the next candidate goes to c, not back to a.
    db.get(m.User, 'b').on_leave = True
    db.commit()
    assert _rr_pick(db) == ['c']
    # b is back; strict rotation resumes a, b, c.
    db.get(m.User, 'b').on_leave = False
    db.commit()
    assert _rr_pick(db, 3) == ['a', 'b', 'c']


@pytest.mark.parametrize('change', [{'receives_auto_assign': False}, {'active': False}])
def test_round_robin_pointer_user_switched_off_or_deactivated_does_not_double_up_first_user(db, change):
    db.add(m.User(id='c', name='C', email='c@example.test', role=m.Role.staff, receives_auto_assign=True))
    db.commit()
    assert _rr_pick(db, 2) == ['a', 'b']
    for key, value in change.items():
        setattr(db.get(m.User, 'b'), key, value)
    db.commit()
    assert _rr_pick(db, 3) == ['c', 'a', 'c']


def test_round_robin_wraps_past_ineligible_tail_and_handles_unknown_pointer(db):
    db.add(m.User(id='c', name='C', email='c@example.test', role=m.Role.staff, receives_auto_assign=True))
    db.commit()
    assert _rr_pick(db, 3) == ['a', 'b', 'c']
    db.get(m.User, 'c').on_leave = True       # pointer on the last user, who is now out
    db.commit()
    assert _rr_pick(db) == ['a']
    pointer = db.get(m.AssignmentPointer, 1)
    pointer.last_user_id = None               # no position known: start at the first eligible user
    db.commit()
    assert _rr_pick(db) == ['a']


@pytest.mark.parametrize('fields', [{'phone': '+91 90000 00001'}, {'phone': '9000000009', 'email': ' PERSON@EXAMPLE.TEST '}, {'phone': '9000000009', 'passport_no': ' p 123 4567 '}])
def test_duplicate_or_identity_without_date_of_birth(db, fields):
    original = create(db, email='person@example.test', passport_no='P1234567')
    response = make_client(db).post('/api/candidates', json={'name': 'Duplicate', **fields})
    assert response.status_code == 409
    assert response.json()['detail']['candidate']['id'] == original.id
    assert db.scalar(select(func.count()).select_from(m.Candidate)) == 1


def test_manual_creation_persists_phone_normalization_used_by_duplicate_lookup(db):
    first = make_client(db).post('/api/candidates', json={
        'name': 'Synthetic candidate', 'phone': '\uff19\uff10\uff10\uff10\uff10\uff10\uff10\uff10\uff10\uff11',
        'whatsapp': '\uff19\uff10\uff10\uff10\uff10\uff10\uff10\uff10\uff10\uff12',
    })
    assert first.status_code == 201, first.text
    assert 'ref' not in first.json() and 'careId' not in first.json()
    candidate = db.get(m.Candidate, first.json()['id'])
    assert candidate.phone == "+919000000001" and candidate.whatsapp == "+919000000002"  # canonical form; matching still compares digits
    duplicate = make_client(db).post('/api/candidates', json={'name': 'Same number', 'phone': '9000000001'})
    assert duplicate.status_code == 409, duplicate.text
    assert db.scalar(select(func.count()).select_from(m.Candidate)) == 1


def test_explicit_merge_fills_empty_fields_and_preserves_workflow(db):
    original = create(db)
    candidate = db.get(m.Candidate, original.id)
    candidate.skills = ['Human skill']; candidate.total_experience = 0
    db.commit()
    client = make_client(db, 'a')
    merged = client.post(f'/api/candidates/{original.id}/merge', json={'name': 'Other OCR name', 'phone': '+919000000001', 'email': 'new@example.test', 'total_experience': 9, 'skills': ['New skill']})
    assert merged.status_code == 200
    db.refresh(candidate)
    assert candidate.name == 'Synthetic candidate' and candidate.skills == ['Human skill'] and candidate.total_experience == 0
    assert candidate.email == 'new@example.test' and candidate.owner_id == 'a'
    assert db.scalar(select(func.count()).select_from(m.Task)) == 1
    # Shared profile editing does not give another recruiter permission to merge candidates.
    assert make_client(db, 'b').post(f'/api/candidates/{original.id}/merge', json={'name': 'No', 'phone': '9000000001'}).status_code == 403


def test_only_the_owner_a_manager_or_an_admin_can_combine_a_duplicate(db):
    original = create(db)
    candidate = db.get(m.Candidate, original.id)
    candidate.name, candidate.status, candidate.needs_review = 'Human name', m.CandidateStatus.needs_review, True
    candidate.skills = ['Human skill']
    db.commit()
    owner, status, tasks = candidate.owner_id, candidate.status, db.scalar(select(func.count()).select_from(m.Task))
    assert owner == 'a'
    body = {'name': 'Typed by B', 'phone': '9000000001', 'email': 'filled@example.test', 'skills': ['Other skill']}
    refused = make_client(db, 'b').post(f'/api/candidates/{original.id}/merge', json=body)
    assert refused.status_code == 403, refused.text
    assert 'assigned to A' in refused.json()['detail'] and 'Only they' in refused.json()['detail']
    db.expire_all()
    candidate = db.get(m.Candidate, original.id)
    assert candidate.email is None and candidate.name == 'Human name'
    assert not db.scalar(select(m.AuditEntry.id).where(m.AuditEntry.action == 'Merged candidate entry'))
    # The owner combines; the owner, status and populated details stay.
    response = make_client(db, 'a').post(f'/api/candidates/{original.id}/merge', json=body)
    assert response.status_code == 200, response.text
    db.expire_all()
    candidate = db.get(m.Candidate, original.id)
    assert candidate.owner_id == owner == response.json()['ownerId'] and candidate.status == status and candidate.needs_review
    assert candidate.name == 'Human name' and candidate.skills == ['Human skill'] and candidate.email == 'filled@example.test'
    assert db.scalar(select(func.count()).select_from(m.Task)) == tasks
    audit = db.scalar(select(m.AuditEntry).where(m.AuditEntry.action == 'Merged candidate entry'))
    assert audit.actor_id == 'a' and audit.at is not None and audit.entity_id == original.id
    assert audit.meta['filled_fields'] == ['email'] and audit.meta['merged_by'] == 'A' and audit.meta['owner_id'] == 'a'
    # Admin keeps working exactly as before.
    assert make_client(db, 'admin').post(f'/api/candidates/{original.id}/merge', json={'name': 'x', 'phone': '9000000001'}).status_code == 200


def test_merge_validates_new_dates_together_with_retained_profile(db):
    original = create(db, passport_expiry=date(2030, 1, 1))
    response = make_client(db).post(f'/api/candidates/{original.id}/merge', json={
        'name': 'Synthetic candidate', 'phone': '9000000001',
        'passport_issue': '2031-01-01', 'passport_expiry': '2041-01-01', 'email': 'must-not-save@example.test',
        'ocr_data': {'passport': {'synthetic': True}},
    })
    assert response.status_code == 409, response.text
    db.expire_all()
    candidate = db.get(m.Candidate, original.id)
    assert candidate.passport_issue is None and candidate.passport_expiry == date(2030, 1, 1)
    assert candidate.email is None and not candidate.ocr_data
    assert not db.scalar(select(m.AuditEntry.id).where(m.AuditEntry.action == 'Merged candidate entry'))


def test_ambiguous_identity_never_merges_arbitrary_candidate(db):
    first = create(db)
    db.add(m.Candidate(id='other', ref='OTHER', name='Other', phone='9000000002', email='other@example.test', source='walk_in'))
    db.commit()
    body = {'name': 'Ambiguous', 'phone': '9000000001', 'email': 'other@example.test'}
    assert make_client(db).post('/api/candidates', json=body).status_code == 409
    assert make_client(db).post(f'/api/candidates/{first.id}/merge', json=body).status_code == 409


def test_correction_role_review_and_identity_guards_persist(db):
    original = create(db)
    candidate = db.get(m.Candidate, original.id); candidate.needs_review = True; candidate.status = m.CandidateStatus.needs_review; db.commit()
    body = {'name': 'Corrected name', 'phone': '9000000001', 'skills': ['TIG Welding', ' tig   welding '], 'mark_reviewed': True}
    # Out of the Data Bank (on an order) only the owner, an MD or an admin corrects the profile and clears the review.
    db.add(m.Client(id='wf-client', name='Contact')); db.flush()
    db.add_all([m.Company(id='wf-co', client_id='wf-client', name='Employer'), m.Designation(id='wf-de', title='Welder')]); db.flush()
    db.add(m.Order(id='wf-order', company_id='wf-co', designation_id='wf-de', openings=1)); db.flush()
    db.add(m.Application(id='wf-app', candidate_id=original.id, order_id='wf-order', status=m.ApplicationStatus.active, owner_id='a')); db.commit()
    assert make_client(db, 'b').patch(f'/api/candidates/{original.id}', json=body).status_code == 403
    db.delete(db.get(m.Application, 'wf-app')); db.commit()
    assert make_client(db, 'a').patch(f'/api/candidates/{original.id}', json=body).status_code == 200
    db.refresh(candidate)
    assert candidate.name == 'Corrected name' and candidate.skills == ['TIG Welding']
    assert not candidate.needs_review and candidate.status == m.CandidateStatus.new
    assert candidate.owner_id == 'a' and candidate.intake_owner_id == 'a'
    audit = db.scalar(select(m.AuditEntry).where(m.AuditEntry.action == 'Corrected candidate'))
    assert audit.meta['review_completed']


@pytest.mark.parametrize('changes', [
    {'passport_issue': '2031-01-01'},
    {'passport_expiry': '2019-01-01'},
    {'total_experience': 1},
])
def test_partial_correction_validates_against_retained_values(db, changes):
    original = create(db, passport_issue=date(2020, 1, 1), passport_expiry=date(2030, 1, 1),
                      total_experience=8, gulf_experience=3)
    response = make_client(db).patch(f'/api/candidates/{original.id}', json={
        'name': 'Must not persist', 'phone': '9000000001', **changes,
    })
    assert response.status_code == 422, response.text
    db.expire_all()
    candidate = db.get(m.Candidate, original.id)
    assert candidate.name == 'Synthetic candidate'
    assert candidate.passport_issue == date(2020, 1, 1)
    assert candidate.passport_expiry == date(2030, 1, 1)
    assert (candidate.total_experience, candidate.gulf_experience) == (8, 3)
    assert not db.scalar(select(m.AuditEntry.id).where(m.AuditEntry.action == 'Corrected candidate'))


def test_partial_correction_can_change_gulf_experience_without_resending_total(db):
    original = create(db, total_experience=8, gulf_experience=3)
    response = make_client(db).patch(f'/api/candidates/{original.id}', json={
        'name': 'Synthetic candidate', 'phone': '9000000001', 'gulf_experience': 5,
    })
    assert response.status_code == 200, response.text
    db.expire_all()
    candidate = db.get(m.Candidate, original.id)
    assert (candidate.total_experience, candidate.gulf_experience) == (8, 5)


def test_bounded_search_exact_skills_no_skills_and_fulltext(db):
    for index, skills in enumerate([['ＣＮＣ', ' Welding '], ['Welding'], [], ['Plumbing']]):
        db.add(m.Candidate(id=f'c{index}', ref=f'REF-{index}', name=f'Candidate {index}', phone=f'900000001{index}', source='walk_in',
                           skills=skills, resume_text='Hydraulic maintenance specialist' if index == 3 else '', owner_id='b'))
    db.commit()
    result = search_candidates(db, Search(skills=['cnc', 'welding']), 0, 2)
    assert [r['id'] for r in result['items']] == ['c0']
    assert search_candidates(db, Search(skills=['CNC', 'welding'], skill_mode='any'), 0, 2)['total'] == 2
    assert search_candidates(db, Search(missing_skills=True), 0, 2)['items'][0]['id'] == 'c2'
    assert search_candidates(db, Search(q='hydraulic specialist'), 0, 2)['items'][0]['id'] == 'c3'
    response = make_client(db, 'b').get('/api/candidates?page_size=2&page=1&sort=name&direction=asc')
    assert response.status_code == 200 and response.json()['total'] == 4
    assert [r['id'] for r in response.json()['items']] == ['c2', 'c3']
    assert make_client(db).get('/api/candidates?page_size=101').status_code == 422


def test_column_filters_export_parity_and_recruiter_scope(db):
    for index in range(3):
        db.add(m.Candidate(ref=f'EX-{index}', name='=FORMULA' if index == 0 else f'Name {index}', phone=f'900000001{index}', source='email',
                           skills=['Welding'] if index < 2 else [], total_experience=4, owner_id='b'))
    db.commit()
    url = '/api/candidates?skills=welding&column_filters={"experience":"4","source":"Email"}&page_size=1'
    listing = make_client(db, 'b').get(url)
    assert listing.status_code == 200 and listing.json()['total'] == 2
    # Every role may download; a recruiter's file holds only their own candidates, whatever the query asks for.
    own = make_client(db, 'b').get('/api/candidates/export?staff=a')
    assert own.status_code == 200
    with ZipFile(BytesIO(own.content)) as workbook:
        assert workbook.read('xl/worksheets/sheet1.xml').decode().count('<row ') == 4   # header + the three owned by 'b'
    other = make_client(db, 'a').get('/api/candidates/export?staff=b')
    assert other.status_code == 200
    with ZipFile(BytesIO(other.content)) as workbook:
        assert workbook.read('xl/worksheets/sheet1.xml').decode().count('<row ') == 1   # header only: 'a' owns none
    response = make_client(db).get(url.replace('/api/candidates?', '/api/candidates/export?'))
    assert response.status_code == 200
    with ZipFile(BytesIO(response.content)) as workbook:
        xml = workbook.read('xl/worksheets/sheet1.xml').decode()
        assert '=FORMULA' in xml and '<f>' not in xml
        assert 'Name 1' in xml and 'Name 2' not in xml
        assert '+91 90000 00011' in xml   # the Phone column is written in the grouped, calling-code form
        assert xml.count('<row ') == 3


@pytest.mark.parametrize('body', [
    {'name': ' ', 'phone': '9000000001'}, {'name': 'Name', 'phone': '123'},
    {'name': 'Name', 'phone': '9000000001', 'total_experience': -1},
    {'name': 'Name', 'phone': '9000000001', 'total_experience': 1, 'gulf_experience': 2},
])
def test_manual_validation_rejects_invalid_inputs(body):
    with pytest.raises(ValueError):
        route.CandidateIn(**body)
