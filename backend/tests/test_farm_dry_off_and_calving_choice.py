"""Josh's change requests, Dec 1: when a farm is created it is asked whether
the app dries its cows off at day 223 and makes them Fresh at day 283, or the
farm records those dates itself (Farm.auto_dry_off, Farm.auto_calving)."""

import uuid
from datetime import date, timedelta

import pytest
from sqlalchemy import select

from app.core.timeutils import local_today
from app.models.models import Cow, CowStatus, Insemination, Notification, UserRole
from app.services import dairycomp
from app.services.dairycomp import plan_rows
from app.services.status_engine import DRY_OFF_DAY, GESTATION_DAYS, run_lifecycle_transitions

TODAY = local_today()


async def _cow(db, farm, **kw) -> Cow:
    kw.setdefault("lactation_number", 2)
    cow = Cow(id=uuid.uuid4(), farm_id=farm.id, ear_tag=f"D-{uuid.uuid4().hex[:6]}", **kw)
    db.add(cow)
    await db.flush()
    return cow


async def _notices(db, cow, type_):
    return (await db.execute(select(Notification).where(
        Notification.cow_id == cow.id, Notification.type == type_))).scalars().all()


# ── the questions, on the farm ───────────────────────────────────────

async def test_a_new_farm_keeps_both_answers(api):
    async with api("admin") as client:
        made = await client.post("/farms/", json={
            "name": f"Choice {uuid.uuid4().hex[:4]}", "owner_name": "O",
            "auto_dry_off": False, "auto_calving": True})
        assert made.status_code == 201, made.text
        assert (made.json()["auto_dry_off"], made.json()["auto_calving"]) == (False, True)
        changed = await client.patch(f"/farms/{made.json()['id']}", json={"auto_calving": False})
    assert (changed.json()["auto_dry_off"], changed.json()["auto_calving"]) == (False, False)


async def test_a_farm_not_asked_keeps_what_the_app_did_before(api):
    async with api("admin") as client:
        made = await client.post("/farms/", json={"name": f"Old {uuid.uuid4().hex[:4]}",
                                                  "owner_name": "O"})
    assert (made.json()["auto_dry_off"], made.json()["auto_calving"]) == (True, False)


# ── dry-off ──────────────────────────────────────────────────────────

async def test_a_pregnancy_on_a_farm_that_dries_off_itself_gets_no_day_223_date(db, api, farm):
    farm.auto_dry_off = False
    cow = await _cow(db, farm, status=CowStatus.inseminated)
    ai = Insemination(id=uuid.uuid4(), cow_id=cow.id, date=TODAY - timedelta(days=40),
                      attempt_number=1)
    db.add(ai)
    await db.flush()
    cow.last_insemination_id, cow.last_insemination_date = ai.id, ai.date
    await db.flush()

    async with api("admin") as client:
        r = await client.post("/checks/pregnancy", json={
            "cow_id": str(cow.id), "insemination_id": str(ai.id),
            "check_date": str(TODAY), "result": "pregnant",
            "has_infection": False, "has_cysts": False})
    assert r.status_code == 201, r.text
    await db.refresh(cow)
    assert cow.status == CowStatus.pregnant
    assert cow.dry_date is None
    assert cow.due_date == ai.date + timedelta(days=GESTATION_DAYS)


async def test_the_day_223_sweep_leaves_a_farm_that_dries_off_itself_alone(db, farm):
    farm.auto_dry_off = False
    cow = await _cow(db, farm, status=CowStatus.pregnant, dry_date=TODAY,
                     due_date=TODAY + timedelta(days=60))
    await run_lifecycle_transitions(db, farm_ids=[farm.id], today=TODAY)
    await db.refresh(cow)
    assert cow.status == CowStatus.pregnant
    assert await _notices(db, cow, "dry_pen") == []


async def test_the_day_223_sweep_still_dries_off_on_an_automatic_farm(db, farm):
    cow = await _cow(db, farm, status=CowStatus.pregnant, dry_date=TODAY,
                     due_date=TODAY + timedelta(days=60))
    await run_lifecycle_transitions(db, farm_ids=[farm.id], today=TODAY)
    await db.refresh(cow)
    assert cow.status == CowStatus.dry
    assert len(await _notices(db, cow, "dry_pen")) == 1


async def test_the_farm_records_its_own_dry_off(db, api, farm, make_user):
    farm.auto_dry_off = False
    cow = await _cow(db, farm, status=CowStatus.pregnant,
                     last_insemination_date=TODAY - timedelta(days=210),
                     due_date=TODAY + timedelta(days=73))
    manager = await make_user(UserRole.farm, "Manager")
    dried = TODAY - timedelta(days=1)
    async with api("farm", user_id=manager.id, farm_id=farm.id) as client:
        r = await client.post(f"/cows/{cow.id}/dry-off", json={"dry_date": str(dried)})
    assert r.status_code == 200, r.text
    await db.refresh(cow)
    assert (cow.status, cow.dry_date, cow.dry_off_confirmed_date) == (CowStatus.dry, dried, dried)


async def test_a_farm_that_turns_automatic_dry_off_on_gets_her_day_223(db, api, farm):
    farm.auto_dry_off = False
    bred = TODAY - timedelta(days=DRY_OFF_DAY)
    cow = await _cow(db, farm, status=CowStatus.pregnant, last_insemination_date=bred,
                     due_date=bred + timedelta(days=GESTATION_DAYS))
    async with api("admin") as client:
        r = await client.patch(f"/farms/{farm.id}", json={"auto_dry_off": True})
    assert r.status_code == 200, r.text
    await db.refresh(cow)
    assert cow.dry_date == TODAY

    await run_lifecycle_transitions(db, farm_ids=[farm.id], today=TODAY)
    await db.refresh(cow)
    assert cow.status == CowStatus.dry
    assert len(await _notices(db, cow, "dry_pen")) == 1


async def test_a_farm_that_turns_automatic_dry_off_off_keeps_no_day_223_dates(db, api, farm):
    bred = TODAY - timedelta(days=200)
    cow = await _cow(db, farm, status=CowStatus.pregnant, last_insemination_date=bred,
                     dry_date=bred + timedelta(days=DRY_OFF_DAY),
                     due_date=bred + timedelta(days=GESTATION_DAYS))
    dry = await _cow(db, farm, status=CowStatus.dry, last_insemination_date=bred,
                     dry_date=TODAY - timedelta(days=3))
    async with api("admin") as client:
        r = await client.patch(f"/farms/{farm.id}", json={"auto_dry_off": False})
    assert r.status_code == 200, r.text
    await db.refresh(cow)
    await db.refresh(dry)
    assert cow.dry_date is None
    assert dry.dry_date == TODAY - timedelta(days=3)  # the day she was dried stays


@pytest.mark.parametrize("case, expected", [
    ("automatic farm", 409), ("heifer", 409), ("not pregnant", 409),
    ("future date", 422), ("before her breeding", 422), ("someone else's farm", 404),
])
async def test_a_dry_off_that_cannot_be_right_is_refused(db, api, farm, make_user, case, expected):
    farm.auto_dry_off = case == "automatic farm"
    cow = await _cow(
        db, farm, status=CowStatus.open if case == "not pregnant" else CowStatus.pregnant,
        lactation_number=0 if case == "heifer" else 2,
        last_insemination_date=TODAY - timedelta(days=210))
    body = {"dry_date": str({
        "future date": TODAY + timedelta(days=1),
        "before her breeding": TODAY - timedelta(days=300),
    }.get(case, TODAY))}
    user = await make_user(UserRole.farm, "Manager")
    farm_id = uuid.uuid4() if case == "someone else's farm" else farm.id
    async with api("farm", user_id=user.id, farm_id=farm_id) as client:
        r = await client.post(f"/cows/{cow.id}/dry-off", json=body)
    assert r.status_code == expected, r.text


async def test_an_import_on_a_farm_that_dries_off_itself_leaves_the_date_to_the_farm(db, farm):
    farm.auto_dry_off = False
    await db.flush()
    export = date(2026, 10, 4)
    bred = export - timedelta(days=100)
    row = {"ID": 501.0, "TAG": "", "BNAME": "", "CREG": "", "CBRD": "", "GROUP": 1.0,
           "BDAT": " 1/ 3/21 ", "SIRE": "", "DID": 0.0, "RPRO": "PREG    ", "DIM": 200.0,
           "DSLH": float((export - bred).days), "DOPN": 0.0, "DDAT": "",
           "DRY50": "", "LACT": 2.0, "TBRD": 1.0}
    plan = plan_rows([row], export, export)
    assert not plan.problems, plan.problems
    added, _ = await dairycomp.write_plan(db, farm.id, plan, export)
    cow = (await db.execute(select(Cow).where(Cow.farm_id == farm.id))).scalar_one()
    assert cow.status == CowStatus.pregnant
    assert cow.dry_date is None
    assert cow.due_date is not None


# ── calving ──────────────────────────────────────────────────────────

@pytest.mark.parametrize("status", [CowStatus.dry, CowStatus.pregnant])
async def test_a_farm_that_calves_automatically_makes_her_fresh_on_her_due_date(db, farm, status):
    farm.auto_calving = True
    cow = await _cow(db, farm, status=status, due_date=TODAY,
                     dry_date=TODAY - timedelta(days=GESTATION_DAYS - DRY_OFF_DAY))
    await run_lifecycle_transitions(db, farm_ids=[farm.id], today=TODAY)
    await db.refresh(cow)
    assert cow.status == CowStatus.fresh
    assert cow.calving_assumed is True
    assert cow.last_calving_date == TODAY
    assert cow.lactation_number == 2  # counted only when the calving is recorded
    assert len(await _notices(db, cow, "calving")) == 1


async def test_a_farm_that_records_its_calvings_keeps_her_dry_past_her_due_date(db, farm):
    cow = await _cow(db, farm, status=CowStatus.dry, due_date=TODAY - timedelta(days=2))
    await run_lifecycle_transitions(db, farm_ids=[farm.id], today=TODAY)
    await db.refresh(cow)
    assert cow.status == CowStatus.dry
    assert cow.calving_assumed is not True
