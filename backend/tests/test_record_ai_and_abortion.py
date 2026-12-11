"""Josh's change requests, Dec 11.

1. Record AI on every cow's page. Before it saves, "Are you sure you want to
   go forward?" for a cow under the farm's post-calving window, marked Do Not
   Breed, marked Cull, or pregnant. Continue saves the AI as normal, and her
   history says which warning was gone past.
2. Abortion, on a pregnant cow: kept in her history with its date, and she is
   Open again -- off the pregnant lists, back on the Open Cow Report -- so
   Record AI no longer warns that she is pregnant.
"""

import uuid
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.core.timeutils import local_today
from app.models.models import (
    Abortion, Cow, CowStatus, Insemination, Notification, UserRole,
)
from app.services import questions, status_engine

TODAY = local_today()


async def _cow(db, farm, tech, **kw):
    farm.assigned_technician_id = tech.id
    kw.setdefault("status", CowStatus.open)
    kw.setdefault("lactation_number", 2)
    kw.setdefault("last_calving_date", TODAY - timedelta(days=120))
    cow = Cow(id=uuid.uuid4(), farm_id=farm.id, ear_tag=f"R-{uuid.uuid4().hex[:6]}", **kw)
    db.add(cow)
    await db.flush()
    return cow


async def _pregnant(db, farm, tech, status=CowStatus.pregnant, **kw):
    bred = TODAY - timedelta(days=100)
    cow = await _cow(db, farm, tech, status=status, last_insemination_date=bred,
                     due_date=bred + timedelta(days=283), dry_date=bred + timedelta(days=223), **kw)
    ai = Insemination(id=uuid.uuid4(), cow_id=cow.id, date=bred, attempt_number=1, bull_name="Old Bull")
    db.add(ai)
    await db.flush()
    cow.last_insemination_id = ai.id
    await db.flush()
    return cow


def _ai(cow, *overridden, day=TODAY):
    return {"cow_id": str(cow.id), "date": f"{day.isoformat()}T09:00:00",
            "bull_name": "Mogul", "semen_type": "sexed", "overridden": list(overridden)}


async def _post_ai(api, tech, cow, *overridden):
    async with api("technician", user_id=tech.id) as client:
        return await client.post("/inseminations/", json=_ai(cow, *overridden))


async def _on_reports(client, farm, cow) -> set:
    r = await client.get("/reports/worklist", params={"farm_id": str(farm.id)})
    assert r.status_code == 200, r.text
    (f,) = [f for f in r.json()["farms"] if f["farm_id"] == str(farm.id)]
    return {rep["type"] for rep in f["reports"]
            if any(c["cow_id"] == str(cow.id) for c in rep["cows"])}


# ── 1. Record AI: the warnings ───────────────────────────────────────

def test_every_warning_that_applies_is_listed_in_joshs_order():
    cow = Cow(id=uuid.uuid4(), farm_id=uuid.uuid4(), ear_tag="1", status=CowStatus.pregnant,
              do_not_breed=True, last_calving_date=TODAY - timedelta(days=40))
    assert status_engine.ai_warnings(cow, TODAY, 60) == ["post_calving", "do_not_breed", "pregnant"]
    cow.status = CowStatus.cull
    assert status_engine.ai_warnings(cow, TODAY, 60) == ["post_calving", "do_not_breed", "cull"]


@pytest.mark.parametrize("window,days,warned", [(60, 59, True), (60, 60, False), (45, 50, False), (90, 80, True)])
def test_the_post_calving_window_is_the_farms(window, days, warned):
    cow = Cow(id=uuid.uuid4(), farm_id=uuid.uuid4(), ear_tag="1", status=CowStatus.open,
              last_calving_date=TODAY - timedelta(days=days))
    assert ("post_calving" in status_engine.ai_warnings(cow, TODAY, window)) is warned


@pytest.mark.parametrize("fields,warning", [
    ({"do_not_breed": True}, "do_not_breed"),
    ({"status": CowStatus.dnb, "do_not_breed": True}, "do_not_breed"),
    ({"status": CowStatus.cull}, "cull"),
])
async def test_a_warned_cow_is_bred_only_after_continue(db, api, farm, make_user, fields, warning):
    tech = await make_user(UserRole.technician)
    cow = await _cow(db, farm, tech, **fields)

    refused = await _post_ai(api, tech, cow)
    assert refused.status_code == 409, refused.text

    r = await _post_ai(api, tech, cow, warning)
    assert r.status_code == 201, r.text
    assert r.json()["overridden_warnings"] == [warning]
    await db.refresh(cow)
    assert cow.status == CowStatus.inseminated
    # The mark stays on her record: the next AI warns again.
    assert cow.do_not_breed is fields.get("do_not_breed", False)


@pytest.mark.parametrize("status", [CowStatus.pregnant, CowStatus.dry])
async def test_a_pregnant_cow_bred_after_continue_is_no_longer_carrying(db, api, farm, make_user, status):
    tech = await make_user(UserRole.technician)
    cow = await _pregnant(db, farm, tech, status=status)
    assert (await _post_ai(api, tech, cow)).status_code == 409

    r = await _post_ai(api, tech, cow, "pregnant")
    assert r.status_code == 201, r.text
    await db.refresh(cow)
    assert cow.status == CowStatus.inseminated
    assert cow.last_insemination_date == TODAY
    assert cow.due_date is None and cow.dry_date is None


async def test_continue_past_several_warnings_records_each(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _pregnant(db, farm, tech, do_not_breed=True,
                          last_calving_date=TODAY - timedelta(days=30))
    r = await _post_ai(api, tech, cow, "pregnant", "do_not_breed", "post_calving")
    assert r.status_code == 201, r.text
    assert r.json()["overridden_warnings"] == ["post_calving", "do_not_breed", "pregnant"]
    # Her history, which the app shows, keeps the note.
    async with api("technician", user_id=tech.id) as client:
        history = (await client.get(f"/cows/{cow.id}/history")).json()
    assert history["inseminations"][0]["overridden_warnings"] == ["post_calving", "do_not_breed", "pregnant"]


async def test_under_the_window_is_a_warning_not_a_refusal(db, api, farm, make_user):
    """As before: an AI under 60 days was never refused. Phones that have not
    updated send no warnings, and nothing is said to have been gone past."""
    tech = await make_user(UserRole.technician)
    cow = await _cow(db, farm, tech, last_calving_date=TODAY - timedelta(days=40))
    r = await _post_ai(api, tech, cow)
    assert r.status_code == 201, r.text
    assert r.json()["overridden_warnings"] == []


async def test_a_warning_that_does_not_hold_is_not_written_in_her_history(db, api, farm, make_user):
    """Saved with no signal and sent later, she may have changed meanwhile."""
    tech = await make_user(UserRole.technician)
    cow = await _cow(db, farm, tech)
    r = await _post_ai(api, tech, cow, "pregnant", "post_calving")
    assert r.status_code == 201, r.text
    assert r.json()["overridden_warnings"] == []


async def test_the_farms_window_decides_the_warning(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    farm.breed_after_calving_days = 30
    cow = await _cow(db, farm, tech, last_calving_date=TODAY - timedelta(days=40))
    r = await _post_ai(api, tech, cow, "post_calving")
    assert r.json()["overridden_warnings"] == []


@pytest.mark.parametrize("status", [CowStatus.calf, CowStatus.sold, CowStatus.dead])
async def test_continue_never_breeds_a_calf_or_a_cow_that_has_left(db, api, farm, make_user, status):
    tech = await make_user(UserRole.technician)
    cow = await _cow(db, farm, tech, status=status, do_not_breed=True)
    r = await _post_ai(api, tech, cow, "post_calving", "do_not_breed", "cull", "pregnant")
    assert r.status_code == 409, r.text


async def test_an_unknown_warning_is_refused(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _cow(db, farm, tech)
    r = await _post_ai(api, tech, cow, "anything")
    assert r.status_code == 422


# ── the farm's setting ───────────────────────────────────────────────

async def test_a_farm_starts_at_60_days_and_can_change_it(db, api, make_user):
    async with api("admin") as client:
        made = await client.post("/farms/", json={"name": "Window Farm", "owner_name": "O"})
        assert made.status_code == 201, made.text
        assert made.json()["breed_after_calving_days"] == 60
        farm_id = made.json()["id"]
        changed = await client.patch(f"/farms/{farm_id}", json={"breed_after_calving_days": 45})
        assert changed.json()["breed_after_calving_days"] == 45
        assert (await client.patch(f"/farms/{farm_id}",
                                   json={"breed_after_calving_days": 400})).status_code == 422
        # An explicit null leaves it alone.
        kept = await client.patch(f"/farms/{farm_id}", json={"breed_after_calving_days": None})
        assert kept.json()["breed_after_calving_days"] == 45


async def test_todays_breed_report_uses_the_farms_window(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    farm.breed_after_calving_days = 45
    cow = await _cow(db, farm, tech, last_calving_date=TODAY - timedelta(days=50))
    async with api("technician", user_id=tech.id) as client:
        r = await client.post("/checks/heat", json={
            "cow_id": str(cow.id), "check_date": TODAY.isoformat(),
            "heat_detected": True, "bleeding_event": False})
    assert r.status_code == 201, r.text
    assert r.json()["not_bred_because"] is None and r.json()["on_breed_report"] is True


async def test_todays_breed_report_list_uses_the_farms_window(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    farm.breed_after_calving_days = 45
    cow = await _cow(db, farm, tech, last_calving_date=TODAY - timedelta(days=50))
    async with api("technician", user_id=tech.id) as client:
        r = await client.post("/checks/heat", json={
            "cow_id": str(cow.id), "check_date": TODAY.isoformat(),
            "heat_detected": True, "bleeding_event": False})
    assert r.status_code == 201, r.text
    async with api("admin") as client:
        assert "breed-today" in await _on_reports(client, farm, cow)


async def test_breed_her_anyway_goes_by_the_farms_window(db, api, farm, make_user):
    """Day 80 on a farm that waits 90: not on Today's Breed Report, and the
    farmer may overrule the window (Nov 5), as with the 60 days before."""
    tech = await make_user(UserRole.technician)
    farm.breed_after_calving_days = 90
    cow = await _cow(db, farm, tech, last_calving_date=TODAY - timedelta(days=80))
    async with api("technician", user_id=tech.id) as client:
        r = await client.post("/checks/heat", json={
            "cow_id": str(cow.id), "check_date": TODAY.isoformat(),
            "heat_detected": True, "bleeding_event": False})
        assert r.status_code == 201, r.text
        heat = r.json()
        assert heat["not_bred_because"] == "she is under 90 days post calving"
        assert heat["can_overrule"] is True
        r = await client.post(f"/checks/heat/{heat['id']}/overrule")
    assert r.status_code in (200, 201), r.text


async def test_an_ai_dated_before_her_calving_is_not_under_the_window(db, api, farm, make_user):
    """A phone that has not heard of her latest calving may still send the
    post-calving Continue: a breeding before that calving was not under it."""
    tech = await make_user(UserRole.technician)
    cow = await _cow(db, farm, tech, last_calving_date=TODAY - timedelta(days=5))
    async with api("technician", user_id=tech.id) as client:
        r = await client.post("/inseminations/", json=_ai(cow, "post_calving", day=TODAY - timedelta(days=8)))
    assert r.status_code == 201, r.text
    assert r.json()["overridden_warnings"] == []


async def test_a_dnb_cow_not_yet_marked_still_warns_do_not_breed(db, api, farm, make_user):
    """Her status says Do Not Breed before the mark does (an import, until the
    sweep): Record AI asks, and Continue is kept in her history."""
    tech = await make_user(UserRole.technician)
    cow = await _cow(db, farm, tech, status=CowStatus.dnb)
    assert (await _post_ai(api, tech, cow)).status_code == 409
    r = await _post_ai(api, tech, cow, "do_not_breed")
    assert r.status_code == 201, r.text
    assert r.json()["overridden_warnings"] == ["do_not_breed"]


# ── 2. Abortion ──────────────────────────────────────────────────────

async def _abort(api, tech, cow, day=TODAY, headers=None):
    async with api("technician", user_id=tech.id) as client:
        return await client.post(f"/cows/{cow.id}/abortion",
                                 json={"abortion_date": day.isoformat()}, headers=headers or {})


@pytest.mark.parametrize("status", [CowStatus.pregnant, CowStatus.dry])
async def test_an_abortion_makes_her_open_and_is_in_her_history(db, api, farm, make_user, status):
    tech = await make_user(UserRole.technician)
    cow = await _pregnant(db, farm, tech, status=status)
    lost = cow.last_insemination_id
    r = await _abort(api, tech, cow, TODAY - timedelta(days=2))
    assert r.status_code == 201, r.text
    await db.refresh(cow)
    assert cow.status == CowStatus.open
    assert cow.due_date is None and cow.dry_date is None and cow.current_program is None

    async with api("technician", user_id=tech.id) as client:
        history = (await client.get(f"/cows/{cow.id}/history")).json()
    [abortion] = history["abortions"]
    assert abortion["abortion_date"] == (TODAY - timedelta(days=2)).isoformat()
    assert abortion["insemination_id"] == str(lost)
    assert history["people"][str(tech.id)]
    # The breeding she lost stays in her AI history.
    assert [a["bull_name"] for a in history["inseminations"]] == ["Old Bull"]


async def test_after_an_abortion_she_leaves_the_pregnant_lists_for_the_open_cow_report(
        db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _pregnant(db, farm, tech)
    async with api("admin") as client:
        before = await _on_reports(client, farm, cow)
    assert "pregnant" in before and "open-report" not in before

    assert (await _abort(api, tech, cow)).status_code == 201
    async with api("admin") as client:
        after = await _on_reports(client, farm, cow)
    assert "open-report" in after and "open" in after
    assert not after & {"pregnant", "calving-due", "dry-report"}


async def test_after_an_abortion_record_ai_has_no_pregnant_warning(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _pregnant(db, farm, tech)
    assert (await _abort(api, tech, cow, TODAY - timedelta(days=1))).status_code == 201
    r = await _post_ai(api, tech, cow)
    assert r.status_code == 201, r.text
    assert r.json()["overridden_warnings"] == []


async def test_a_do_not_breed_cow_that_aborts_is_dnb(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _pregnant(db, farm, tech, do_not_breed=True)
    assert (await _abort(api, tech, cow)).status_code == 201
    await db.refresh(cow)
    assert cow.status == CowStatus.dnb


async def test_her_open_questions_close_with_the_abortion(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _pregnant(db, farm, tech)
    notice = Notification(id=uuid.uuid4(), farm_id=farm.id, cow_id=cow.id, type="birth_check",
                          message="Has she given birth?")
    db.add(notice)
    await db.flush()
    assert questions.is_open(notice, cow)
    assert (await _abort(api, tech, cow)).status_code == 201
    await db.refresh(cow)
    assert not questions.is_open(notice, cow)


@pytest.mark.parametrize("status", [CowStatus.open, CowStatus.inseminated, CowStatus.fresh])
async def test_no_abortion_without_a_pregnancy(db, api, farm, make_user, status):
    tech = await make_user(UserRole.technician)
    cow = await _cow(db, farm, tech, status=status)
    assert (await _abort(api, tech, cow)).status_code == 409


async def test_the_abortion_date_is_after_her_breeding_and_not_after_today(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _pregnant(db, farm, tech)
    assert (await _abort(api, tech, cow, TODAY + timedelta(days=1))).status_code == 422
    assert (await _abort(api, tech, cow, TODAY - timedelta(days=101))).status_code == 422
    await db.refresh(cow)
    assert cow.status == CowStatus.pregnant


async def test_an_abortion_sent_twice_is_recorded_once(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _pregnant(db, farm, tech)
    code = {"Idempotency-Key": str(uuid.uuid4())}
    first = await _abort(api, tech, cow, headers=code)
    again = await _abort(api, tech, cow, headers=code)
    assert first.status_code == 201, first.text
    assert again.status_code == 200 and again.json() == {"already_recorded": True}
    rows = (await db.execute(select(Abortion).where(Abortion.cow_id == cow.id))).scalars().all()
    assert len(rows) == 1


async def test_a_vet_or_farm_cannot_record_an_abortion(db, api, farm, make_user):
    tech = await make_user(UserRole.technician)
    cow = await _pregnant(db, farm, tech)
    for role in ("vet", "farm"):
        async with api(role) as client:
            r = await client.post(f"/cows/{cow.id}/abortion", json={"abortion_date": TODAY.isoformat()})
        assert r.status_code in (403, 404), (role, r.text)
