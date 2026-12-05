"""Recording a vaccination is one save, so it can wait for signal.

Josh's change requests, Dec 1, point 5: "Entries need to save on the phone and
sync when signal returns." The app looked the cow's schedule up before saving,
which needs signal, so with none she could not be vaccinated. The server now
picks the record the shot completes when the save arrives.
"""

import uuid
from datetime import timedelta

from sqlalchemy import select

from app.core.timeutils import local_today
from app.models.models import Cow, CowStatus, UserRole, VaccinationRecord

TODAY = local_today()


async def _fresh_cow(db, farm, tech):
    farm.assigned_technician_id = tech.id
    cow = Cow(id=uuid.uuid4(), farm_id=farm.id, ear_tag=f"V-{uuid.uuid4().hex[:6]}",
              status=CowStatus.fresh, lactation_number=2,
              last_calving_date=TODAY - timedelta(days=35))
    db.add(cow)
    await db.flush()
    return cow


async def _scheduled(db, cow, days_from_today, **given):
    record = VaccinationRecord(cow_id=cow.id, scheduled_date=TODAY + timedelta(days=days_from_today), **given)
    db.add(record)
    await db.flush()
    return record


def _shot(day=TODAY):
    return {"vaccine_name": "Bovi-Shield", "lot_number": "L1", "administered_at": f"{day.isoformat()}T09:00:00"}


async def _records(db, cow):
    result = await db.execute(
        select(VaccinationRecord).where(VaccinationRecord.cow_id == cow.id)
        .order_by(VaccinationRecord.scheduled_date)
    )
    return result.scalars().all()


async def test_the_shot_she_was_due_is_the_one_completed(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _fresh_cow(db, farm, tech)
    due = await _scheduled(db, cow, -5)
    async with api("technician", user_id=tech.id) as client:
        r = await client.post(f"/vaccinations/cow/{cow.id}", json=_shot())
    assert r.status_code == 201, r.text
    assert r.json()["id"] == str(due.id)
    [record] = await _records(db, cow)
    assert record.completed and record.completed_date == TODAY
    assert record.vaccine_name == "Bovi-Shield" and record.technician_id == tech.id


async def test_the_latest_shot_due_is_the_one_completed(db, api, farm, make_user):
    # One left over from her last lactation, never given, and this one's.
    tech = await make_user(UserRole.technician)
    cow = await _fresh_cow(db, farm, tech)
    left_over = await _scheduled(db, cow, -300)
    current = await _scheduled(db, cow, -5)
    async with api("technician", user_id=tech.id) as client:
        r = await client.post(f"/vaccinations/cow/{cow.id}", json=_shot())
    assert r.status_code == 201, r.text
    old, new = await _records(db, cow)
    assert new.id == current.id and new.completed
    assert old.id == left_over.id and not old.completed


async def test_with_nothing_due_the_shot_is_recorded_as_given(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _fresh_cow(db, farm, tech)
    # Given last lactation: already done, and not to be written over.
    earlier = await _scheduled(db, cow, -300, completed=True, completed_date=TODAY - timedelta(days=300),
                               vaccine_name="Old Shot")
    async with api("technician", user_id=tech.id) as client:
        r = await client.post(f"/vaccinations/cow/{cow.id}", json=_shot())
    assert r.status_code == 201, r.text
    old, new = await _records(db, cow)
    assert old.id == earlier.id and old.vaccine_name == "Old Shot"
    assert old.completed_date == TODAY - timedelta(days=300)
    assert new.completed and new.scheduled_date == TODAY and new.vaccine_name == "Bovi-Shield"


async def test_a_shot_entered_late_completes_the_shot_due(db, api, farm, make_user):
    # Dated before the scheduled day but entered after it: as the app did,
    # the shot due on the day it is entered is the one completed.
    tech = await make_user(UserRole.technician)
    cow = await _fresh_cow(db, farm, tech)
    due = await _scheduled(db, cow, -1)
    async with api("technician", user_id=tech.id) as client:
        r = await client.post(f"/vaccinations/cow/{cow.id}", json=_shot(TODAY - timedelta(days=3)))
    assert r.status_code == 201, r.text
    [record] = await _records(db, cow)
    assert record.id == due.id and record.completed
    assert record.completed_date == TODAY - timedelta(days=3)


async def test_a_shot_scheduled_after_today_stays_due(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _fresh_cow(db, farm, tech)
    later = await _scheduled(db, cow, 3)
    async with api("technician", user_id=tech.id) as client:
        r = await client.post(f"/vaccinations/cow/{cow.id}", json=_shot())
    assert r.status_code == 201, r.text
    given, still_due = await _records(db, cow)
    assert given.completed and given.scheduled_date == TODAY
    assert still_due.id == later.id and not still_due.completed


async def test_a_vaccination_sent_twice_with_one_code_is_given_once(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _fresh_cow(db, farm, tech)
    code = {"Idempotency-Key": str(uuid.uuid4())}
    async with api("technician", user_id=tech.id) as client:
        first = await client.post(f"/vaccinations/cow/{cow.id}", json=_shot(), headers=code)
        again = await client.post(f"/vaccinations/cow/{cow.id}", json=_shot(), headers=code)
    assert first.status_code == 201, first.text
    assert again.status_code == 200 and again.json() == {"already_recorded": True}
    assert len(await _records(db, cow)) == 1


async def test_completing_a_scheduled_shot_by_its_record_still_works(db, api, farm, make_user):
    # Phones not yet updated complete her scheduled record this way.
    tech = await make_user(UserRole.technician)
    cow = await _fresh_cow(db, farm, tech)
    due = await _scheduled(db, cow, -5)
    async with api("technician", user_id=tech.id) as client:
        r = await client.patch(f"/vaccinations/{due.id}/complete", json=_shot())
    assert r.status_code == 200, r.text
    [record] = await _records(db, cow)
    assert record.id == due.id and record.completed and record.vaccine_name == "Bovi-Shield"
