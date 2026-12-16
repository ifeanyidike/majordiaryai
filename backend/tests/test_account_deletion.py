import uuid

import pytest
from sqlalchemy import delete, select

from app.models.models import Message, MessageChannel, PushToken, User, UserRole
from app.services import auth_admin

PATH = "/users/me"


def profile(uid, *, active=True, role=UserRole.farm):
    return User(id=uid, email=f"{uid}@example.test", name="Test user",
                role=role, is_active=active)


@pytest.mark.parametrize("active", [True, False, None])
async def test_can_delete_own_account_at_any_stage(db, api, monkeypatch, active):
    uid = uuid.uuid4()
    if active is not None:
        db.add(profile(uid, active=active))
        await db.flush()

    deleted = []

    async def delete_login(user_id):
        deleted.append(user_id)
        # The real Auth hard-delete cascades to public.users. No network
        # or production Auth is involved in this integration test.
        await db.execute(delete(User).where(User.id == user_id))

    monkeypatch.setattr(auth_admin, "delete_login", delete_login)
    async with api(user_id=uid, token_only_email="user@example.test") as client:
        response = await client.request("DELETE", PATH, json={"account_id": str(uid)})
        assert response.status_code == 204, response.text
        assert (await client.get(PATH)).status_code == 404
    assert deleted == [uid]


async def test_cannot_delete_another_account(db, api, monkeypatch):
    async def unexpected_delete(_):
        pytest.fail("Deletion was sent to Auth for the wrong account")

    monkeypatch.setattr(auth_admin, "delete_login", unexpected_delete)
    async with api(user_id=uuid.uuid4(), token_only_email="caller@example.test") as client:
        response = await client.request("DELETE", PATH, json={"account_id": str(uuid.uuid4())})
    assert response.status_code == 409


async def test_last_active_admin_cannot_delete_themselves(db, api, monkeypatch):
    uid = uuid.uuid4()
    db.add_all([profile(uid, role=UserRole.admin),
                profile(uuid.uuid4(), active=False, role=UserRole.admin)])
    await db.flush()

    async def unexpected_delete(_):
        pytest.fail("Deletion was sent to Auth for the last active admin")

    monkeypatch.setattr(auth_admin, "delete_login", unexpected_delete)
    async with api(user_id=uid, token_only_email="admin@example.test") as client:
        response = await client.request("DELETE", PATH, json={"account_id": str(uid)})
    assert response.status_code == 409
    assert "active administrator" in response.json()["detail"]


async def test_provider_failure_is_not_reported_as_deletion(api, monkeypatch):
    async def delete_failed(_):
        raise auth_admin.LoginError("private provider details")

    monkeypatch.setattr(auth_admin, "delete_login", delete_failed)
    uid = uuid.uuid4()
    async with api(user_id=uid, token_only_email="caller@example.test") as client:
        response = await client.request("DELETE", PATH, json={"account_id": str(uid)})
    assert response.status_code == 502
    assert "private provider details" not in response.text


async def test_personal_data_is_removed_but_shared_farm_survives(db, farm):
    deleted, recipient, other = [profile(uuid.uuid4()) for _ in range(3)]
    db.add_all([deleted, recipient, other])
    await db.flush()
    farm.assigned_technician_id = deleted.id
    db.add_all([
        Message(channel=MessageChannel.alarm, sender_id=deleted.id,
                recipient_id=recipient.id, body="Private to this account"),
        Message(channel=MessageChannel.alarm, sender_id=recipient.id,
                recipient_id=deleted.id, body="Private to this account too"),
        Message(channel=MessageChannel.alarm, sender_id=recipient.id,
                recipient_id=other.id, body="Keep this unrelated message"),
        PushToken(token="example-token", user_id=deleted.id, platform="ios"),
    ])
    await db.flush()
    await db.execute(delete(User).where(User.id == deleted.id))

    await db.refresh(farm)
    assert farm.assigned_technician_id is None
    assert await db.scalar(select(PushToken.token)) is None
    assert (await db.scalars(select(Message.body))).all() == ["Keep this unrelated message"]
