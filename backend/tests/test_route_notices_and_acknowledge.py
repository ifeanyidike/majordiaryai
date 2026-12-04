"""Josh's change requests, Dec 1: a route change shows in Notifications as
well as Office Alerts, and Acknowledge takes an item off a person's list —
on Notifications, Office Alerts and Alarms."""

import uuid

import pytest
from sqlalchemy import select

from app.models.models import Farm, Message, Notification, UserRole
from app.services import notifications
from app.services.notifications import create_notification


@pytest.fixture
def emailed(monkeypatch):
    sent = []
    monkeypatch.setattr(notifications, "_schedule_email", lambda *a, **k: sent.append(a))
    return sent


async def _list(api, role, user_id, farm_id=None):
    async with api(role, user_id=user_id, farm_id=farm_id) as client:
        r = await client.get("/notifications/")
    assert r.status_code == 200, r.text
    return r.json()


def _routes(items):
    return [n for n in items if n["type"] == "route_change"]


async def test_a_route_change_reaches_both_technicians_in_notifications(
        db, api, farm, make_user, emailed):
    old = await make_user(UserRole.technician, "Old")
    new = await make_user(UserRole.technician, "New")
    other = await make_user(UserRole.technician, "Other")
    farm.assigned_technician_id = old.id
    await db.flush()

    async with api("admin") as client:
        r = await client.patch(f"/farms/{farm.id}", json={"assigned_technician_id": str(new.id)})
    assert r.status_code == 200, r.text

    lost = _routes(await _list(api, "technician", old.id))
    gained = _routes(await _list(api, "technician", new.id))
    assert [n["message"] for n in lost] == [f"{farm.name} is no longer on your route."]
    assert [n["message"] for n in gained] == [f"{farm.name} has been added to your route."]
    assert lost[0]["farm_id"] == str(farm.id) and lost[0]["user_id"] == str(old.id)
    # The Office Alerts still go out, one each.
    alerts = (await db.execute(select(Message).where(Message.farm_id == farm.id))).scalars().all()
    assert sorted(m.recipient_id for m in alerts) == sorted([old.id, new.id])
    # Nobody else sees them, and the farm is not emailed about its technician.
    assert _routes(await _list(api, "technician", other.id)) == []
    farm_user = await make_user(UserRole.farm, "Farm")
    assert _routes(await _list(api, "farm", farm_user.id, farm.id)) == []
    assert _routes(await _list(api, "admin", None)) == []
    assert emailed == []


async def test_several_farms_moved_at_once_is_one_notice_each(db, api, farm, make_user):
    old = await make_user(UserRole.technician, "Old")
    new = await make_user(UserRole.technician, "New")
    second = Farm(id=uuid.uuid4(), name=f"Second {uuid.uuid4().hex[:4]}", owner_name="O",
                  herd_size=0, assigned_technician_id=old.id)
    db.add(second)
    farm.assigned_technician_id = old.id
    await db.flush()

    async with api("admin") as client:
        r = await client.post("/farms/reassign", json={
            "farm_ids": [str(farm.id), str(second.id)],
            "from_technician_id": str(old.id), "to_technician_id": str(new.id)})
    assert r.status_code == 200, r.text

    for tech in (old, new):
        mine = _routes(await _list(api, "technician", tech.id))
        assert len(mine) == 1, mine
        assert mine[0]["farm_id"] is None
        assert farm.name in mine[0]["message"] and second.name in mine[0]["message"]


async def test_acknowledge_takes_a_notice_off_that_persons_list_only(db, api, farm, make_user):
    notice = create_notification(db, farm.id, None, "preg_check", "Due for a check.", email=False)
    await db.flush()
    manager = await make_user(UserRole.farm, "Manager")
    partner = await make_user(UserRole.farm, "Partner")

    async with api("farm", user_id=manager.id, farm_id=farm.id) as client:
        first = await client.post(f"/notifications/{notice.id}/acknowledge")
        again = await client.post(f"/notifications/{notice.id}/acknowledge")
    assert first.status_code == 204, first.text
    assert again.status_code == 204, again.text

    assert str(notice.id) not in [n["id"] for n in await _list(api, "farm", manager.id, farm.id)]
    assert str(notice.id) in [n["id"] for n in await _list(api, "farm", partner.id, farm.id)]
    assert str(notice.id) in [n["id"] for n in await _list(api, "admin", None)]


async def test_a_notice_you_cannot_see_cannot_be_acknowledged(db, api, farm, make_user):
    other_farm = Farm(id=uuid.uuid4(), name="Elsewhere", owner_name="O", herd_size=0)
    db.add(other_farm)
    await db.flush()
    elsewhere = create_notification(db, other_farm.id, None, "preg_check", "x", email=False)
    tech = await make_user(UserRole.technician, "Tech")
    someone = await make_user(UserRole.technician, "Someone")
    personal = create_notification(db, None, None, "route_change", "y", user_id=someone.id)
    await db.flush()
    farm_user = await make_user(UserRole.farm, "Manager")

    async with api("farm", user_id=farm_user.id, farm_id=farm.id) as client:
        r1 = await client.post(f"/notifications/{elsewhere.id}/acknowledge")
    async with api("technician", user_id=tech.id) as client:
        r2 = await client.post(f"/notifications/{personal.id}/acknowledge")
    assert (r1.status_code, r2.status_code) == (404, 404)


async def test_a_technician_acknowledges_their_route_change(db, api, make_user):
    tech = await make_user(UserRole.technician, "Tech")
    notice = create_notification(db, None, None, "route_change", "Moved.", user_id=tech.id)
    await db.flush()
    async with api("technician", user_id=tech.id) as client:
        r = await client.post(f"/notifications/{notice.id}/acknowledge")
    assert r.status_code == 204, r.text
    assert _routes(await _list(api, "technician", tech.id)) == []


async def test_an_acknowledge_sent_twice_with_one_code_counts_once(db, api, farm, make_user):
    notice = create_notification(db, farm.id, None, "preg_check", "Due.", email=False)
    await db.flush()
    manager = await make_user(UserRole.farm, "Manager")
    headers = {"Idempotency-Key": f"ack-{uuid.uuid4().hex}"}
    async with api("farm", user_id=manager.id, farm_id=farm.id) as client:
        first = await client.post(f"/notifications/{notice.id}/acknowledge", headers=headers)
        again = await client.post(f"/notifications/{notice.id}/acknowledge", headers=headers)
    assert first.status_code == 204, first.text
    assert again.status_code == 200 and again.json() == {"already_recorded": True}


async def test_an_office_alert_is_acknowledged_off_the_technicians_list(db, api, make_user):
    tech = await make_user(UserRole.technician, "Tech")
    async with api("admin") as client:
        sent = (await client.post("/messages/", json={
            "channel": "office_alert", "body": "Start at Cedar Lane.",
            "recipient_id": str(tech.id)})).json()

    async with api("technician", user_id=tech.id) as client:
        before = (await client.get("/messages/unread-counts")).json()["office_alert"]
        r = await client.post(f"/messages/{sent['id']}/acknowledge")
        feed = (await client.get("/messages/", params={"channel": "office_alert"})).json()
        after = (await client.get("/messages/unread-counts")).json()["office_alert"]
    assert r.status_code == 200, r.text
    assert r.json()["read_at"] is not None
    assert (before, after) == (1, 0)
    assert sent["id"] not in [m["id"] for m in feed]
    # The office still sees what it sent.
    async with api("admin", user_id=uuid.UUID(sent["sender_id"])) as client:
        sent_feed = (await client.get("/messages/", params={"channel": "office_alert"})).json()
    assert sent["id"] in [m["id"] for m in sent_feed]


async def test_only_the_recipient_acknowledges_an_office_alert(db, api, make_user):
    tech = await make_user(UserRole.technician, "Tech")
    other = await make_user(UserRole.technician, "Other")
    async with api("admin") as client:
        sent = (await client.post("/messages/", json={
            "channel": "office_alert", "body": "Call the office.",
            "recipient_id": str(tech.id)})).json()
    async with api("technician", user_id=other.id) as client:
        r = await client.post(f"/messages/{sent['id']}/acknowledge")
    assert r.status_code == 404


async def test_a_personal_notice_is_never_queued_for_the_farm_email(db, farm, make_user):
    tech = await make_user(UserRole.technician, "Tech")
    db.sync_session.info.pop(notifications._PENDING_EMAILS_KEY, None)
    create_notification(db, farm.id, None, "route_change", "Moved.", user_id=tech.id)
    assert db.sync_session.info.get(notifications._PENDING_EMAILS_KEY, []) == []
