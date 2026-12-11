from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func, update, delete
from sqlalchemy.exc import IntegrityError
from app.core.database import get_db
from app.core.auth import get_current_user, require_roles
from app.core.idempotency import once
from app.core.timeutils import local_today
from app.models.models import Farm, FarmVisitAssignment, Cow, CowStatus, User, UserRole
from app.schemas.farms import (
    FarmCreate, FarmNoteCreate, FarmReassign, FarmUpdate, FarmOut, VisitAssignmentBody,
    VisitAssignmentOut,
)
from app.services import messaging, route_days, status_engine
from app.services.access import check_farm_access, scope_to_farms
from datetime import date
from typing import List, Optional
import uuid

router = APIRouter()

# Matches /cows: responses are bounded, with the true size in X-Total-Count.
DEFAULT_PAGE_SIZE = 200
MAX_PAGE_SIZE = 1000

ACTIVE_STATUSES = (CowStatus.calf, CowStatus.heifer, CowStatus.fresh, CowStatus.open, CowStatus.dnb,
                   CowStatus.needling, CowStatus.inseminated, CowStatus.pregnant, CowStatus.dry)

# Non-nullable columns that a PATCH must never null out.
# Columns the database refuses to hold NULL. A PATCH that sends an explicit
# null for one of these is treated as "leave it alone" rather than allowed
# through to die on the constraint.
_NON_NULLABLE_FIELDS = {
    "name", "owner_name", "herd_size", "visit_weekdays",
    "self_inject_needling", "self_vaccinate", "auto_dry_off", "auto_calving",
    "breed_after_calving_days",
}


def _with_counts(stmt):
    return (
        stmt
        .add_columns(
            func.count(Cow.id).filter(Cow.status.in_(ACTIVE_STATUSES)).label("cow_count"),
            func.count(Cow.id).filter(Cow.status == CowStatus.pregnant).label("pregnant_count"),
            func.count(Cow.id).filter(Cow.status == CowStatus.open).label("open_count"),
            # Resolve the assigned technician's name so clients show a name,
            # not a raw user id. max() avoids adding it to GROUP BY (one tech/farm).
            func.max(User.name).label("assigned_technician_name"),
            # The farm portal's "Technician" action needs something to dial.
            func.max(User.phone).label("assigned_technician_phone"),
            # And their email, for the farm's short technician profile
            # (Josh's change requests, Nov 20).
            func.max(User.email).label("assigned_technician_email"),
        )
        .outerjoin(Cow, Cow.farm_id == Farm.id)
        .outerjoin(User, User.id == Farm.assigned_technician_id)
        .group_by(Farm.id)
        .order_by(Farm.name)
    )


def _row_to_dict(row):
    farm = row[0]
    d = {c.key: getattr(farm, c.key) for c in farm.__table__.columns}
    d["cow_count"] = row.cow_count
    d["pregnant_count"] = row.pregnant_count
    d["open_count"] = row.open_count
    d["assigned_technician_name"] = row.assigned_technician_name
    d["assigned_technician_phone"] = row.assigned_technician_phone
    d["assigned_technician_email"] = row.assigned_technician_email
    return d


async def _check_assigned_technician(db: AsyncSession, tech_id) -> None:
    """422 unless the id names a real technician (or admin), None being fine.

    Farm create and update wrote this column straight through. There is no FK
    on it, so an id belonging to a farm manager, a vet, or nobody at all was
    stored happily -- and then the farm silently had no technician: it never
    appeared on anyone's To-Do route, and the farm portal's "call your
    technician" action had a name and phone of null. The visit-assignment
    endpoint already checked this; the two entry points now share one rule.
    """
    if tech_id is None:
        return
    tech = await db.get(User, tech_id)
    if tech is None or tech.role not in (UserRole.technician, UserRole.admin):
        raise HTTPException(
            status_code=422,
            detail="Pick a technician from the list",
        )


@router.get("/", response_model=List[FarmOut])
async def list_farms(
    response: Response,
    limit: int = Query(default=DEFAULT_PAGE_SIZE, ge=1, le=MAX_PAGE_SIZE),
    offset: int = Query(default=0, ge=0),
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Farms in the caller's scope. Bounded like /cows; X-Total-Count carries
    the full size so the caller knows whether more pages exist."""
    stmt = scope_to_farms(select(Farm), current_user, col=Farm.id)
    total = await db.scalar(select(func.count()).select_from(stmt.subquery()))
    response.headers["X-Total-Count"] = str(total or 0)

    # name is not unique, so id breaks ties and keeps paging stable.
    paged = _with_counts(stmt).order_by(Farm.name, Farm.id).limit(limit).offset(offset)
    result = await db.execute(paged)
    return [_row_to_dict(r) for r in result.all()]


@router.get("/{farm_id}", response_model=FarmOut)
async def get_farm(
    farm_id: uuid.UUID,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    if not await check_farm_access(db, current_user, farm_id):
        raise HTTPException(status_code=404, detail="Farm not found")
    stmt = _with_counts(select(Farm).where(Farm.id == farm_id))
    result = await db.execute(stmt)
    row = result.first()
    if not row:
        raise HTTPException(status_code=404, detail="Farm not found")
    return _row_to_dict(row)


@router.post("/", response_model=FarmOut, status_code=status.HTTP_201_CREATED)
async def create_farm(
    body: FarmCreate,
    current_user: dict = Depends(require_roles("admin")),
    db: AsyncSession = Depends(get_db),
):
    data = body.model_dump()
    await _check_assigned_technician(db, data.get("assigned_technician_id"))

    farm = Farm(**data)
    db.add(farm)
    # A farm created with a technician is a farm added to his route, and that
    # is a route change like any reassignment.
    if farm.assigned_technician_id is not None:
        await db.flush()
        await messaging.announce_route_change(
            db, current_user["id"], farm, None, farm.assigned_technician_id,
        )
    await db.commit()
    await db.refresh(farm)

    result = await db.execute(_with_counts(select(Farm).where(Farm.id == farm.id)))
    return _row_to_dict(result.first())


@router.patch("/{farm_id}", response_model=FarmOut)
async def update_farm(
    farm_id: uuid.UUID,
    body: FarmUpdate,
    current_user: dict = Depends(require_roles("admin")),
    db: AsyncSession = Depends(get_db),
):
    farm = await db.get(Farm, farm_id)
    if not farm:
        raise HTTPException(status_code=404, detail="Farm not found")

    data = body.model_dump(exclude_unset=True)
    if "assigned_technician_id" in data:
        await _check_assigned_technician(db, data["assigned_technician_id"])
    previous_technician_id = farm.assigned_technician_id
    dried_off_automatically = farm.auto_dry_off

    # exclude_unset: explicit nulls clear nullable fields
    for field, value in data.items():
        if value is None and field in _NON_NULLABLE_FIELDS:
            continue
        setattr(farm, field, value)

    if farm.auto_dry_off != dried_off_automatically:
        await status_engine.apply_dry_off_choice(db, farm)

    # Both technicians hear about it, as an Office Alert and in Notifications
    # (messaging.announce_route_change).
    if "assigned_technician_id" in data:
        await route_days.hand_over_days(
            db, [farm.id], previous_technician_id, farm.assigned_technician_id,
        )
        await messaging.announce_route_change(
            db, current_user["id"], farm,
            previous_technician_id, farm.assigned_technician_id,
        )

    await db.commit()
    result = await db.execute(_with_counts(select(Farm).where(Farm.id == farm_id)))
    return _row_to_dict(result.first())


# A note written with no signal is resent until it gets an answer; with its
# one-time code it is written once, stamped with the day it was written.
@router.post("/{farm_id}/notes", response_model=FarmOut, dependencies=[Depends(once)])
async def append_farm_note(
    farm_id: uuid.UUID,
    body: FarmNoteCreate,
    current_user: dict = Depends(require_roles("admin", "technician", "farm")),
    db: AsyncSession = Depends(get_db),
):
    """Append a note to a farm.

    Leaving a note ("gate code 4482", "prefers visits before noon") is
    something the technician standing on the farm does, not an edit of the
    farm record. The app routed it through PATCH /farms, which is admin-only,
    so the button was offered to every role and answered with a 403 for most
    of them.

    Farm managers are included — for their own farm only, which
    check_farm_access already enforces. A note is how the farm tells the
    technician something ("gate code changed", "cow 3120 is limping"), and
    they are the ones who know it. Vets are not: their relationship is with
    the cow, and the pregnancy check already carries their notes.

    Appending server-side also closes a lost-update race: the client used to
    read the notes column, concatenate, and write the whole thing back, so two
    notes written close together kept only the last one.
    """
    farm = await db.get(Farm, farm_id, with_for_update=True)
    if not farm or not await check_farm_access(db, current_user, farm_id):
        raise HTTPException(status_code=404, detail="Farm not found")

    note = body.note.strip()
    if not note:
        raise HTTPException(status_code=422, detail="Note cannot be empty")

    stamp = local_today().isoformat()
    entry = f"[{stamp}] {note}"
    farm.notes = f"{farm.notes}\n{entry}" if farm.notes else entry

    await db.commit()
    result = await db.execute(_with_counts(select(Farm).where(Farm.id == farm_id)))
    return _row_to_dict(result.first())


@router.delete("/{farm_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_farm(
    farm_id: uuid.UUID,
    force: bool = False,
    current_user: dict = Depends(require_roles("admin")),
    db: AsyncSession = Depends(get_db),
):
    farm = await db.get(Farm, farm_id)
    if not farm:
        raise HTTPException(status_code=404, detail="Farm not found")

    cow_count = await db.scalar(select(func.count(Cow.id)).where(Cow.farm_id == farm_id))
    user_count = await db.scalar(select(func.count(User.id)).where(User.farm_id == farm_id))
    if (cow_count or user_count) and not force:
        raise HTTPException(
            status_code=409,
            detail=(
                f"Farm has {cow_count or 0} cow(s) and {user_count or 0} user(s); "
                "pass ?force=true to delete anyway"
            ),
        )

    if force and user_count:
        await db.execute(
            update(User).where(User.farm_id == farm_id).values(farm_id=None)
        )
    try:
        # Core delete so the DB-level ON DELETE CASCADE handles cows/records.
        await db.execute(delete(Farm).where(Farm.id == farm_id))
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(status_code=409, detail="This farm still has cows or records, so it can't be deleted")


# ── Routes ───────────────────────────────────────────────────────────

@router.post("/reassign", response_model=List[FarmOut])
async def reassign_farms(
    body: FarmReassign,
    current_user: dict = Depends(require_roles("admin")),
    db: AsyncSession = Depends(get_db),
):
    """Move checked farms from one technician's route to another's.

    Feature notes, Nov 10 (Admin, Routes): the admin opens a technician, checks
    farms, taps Reassign and picks the technician to receive them. One message
    goes to each of the two technicians.

    `from_technician_id` is the route the admin was looking at. A farm that
    has left it since the page opened is refused rather than moved, so a stale
    screen cannot take a farm off a route it is no longer on.
    """
    if body.to_technician_id == body.from_technician_id:
        raise HTTPException(status_code=422, detail="Pick a different technician")
    receiver = await db.get(User, body.to_technician_id)
    if receiver is None or receiver.role != UserRole.technician:
        raise HTTPException(status_code=422, detail="That technician does not exist")
    if not receiver.is_active:
        raise HTTPException(
            status_code=422,
            detail=f"{receiver.name}'s account is waiting for approval under People",
        )

    farm_ids = list(dict.fromkeys(body.farm_ids))
    farms = (await db.execute(
        select(Farm).where(Farm.id.in_(farm_ids)).order_by(Farm.name).with_for_update()
    )).scalars().all()
    if len(farms) != len(farm_ids):
        raise HTTPException(status_code=404, detail="Farm not found")
    moved_away = [f for f in farms if f.assigned_technician_id != body.from_technician_id]
    if moved_away:
        verb = "is" if len(moved_away) == 1 else "are"
        raise HTTPException(
            status_code=409,
            detail=f"{messaging.farm_names(moved_away)} {verb} no longer on this route. "
                   "Reload and try again.",
        )

    for farm in farms:
        farm.assigned_technician_id = receiver.id
    await route_days.hand_over_days(db, farm_ids, body.from_technician_id, receiver.id)
    await messaging.announce_route_change(
        db, current_user["id"], farms, body.from_technician_id, receiver.id,
    )
    await db.commit()

    result = await db.execute(_with_counts(select(Farm).where(Farm.id.in_(farm_ids))))
    return [_row_to_dict(row) for row in result.all()]


# ── Visit schedule ───────────────────────────────────────────────────

@router.get("/{farm_id}/visit-assignments", response_model=List[VisitAssignmentOut])
async def list_visit_assignments(
    farm_id: uuid.UUID,
    from_date: Optional[date] = None,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Day-level overrides of who visits this farm (upcoming by default)."""
    if not await check_farm_access(db, current_user, farm_id):
        raise HTTPException(status_code=404, detail="Farm not found")

    stmt = (
        select(FarmVisitAssignment, User.name)
        .outerjoin(User, User.id == FarmVisitAssignment.assigned_technician_id)
        .where(FarmVisitAssignment.farm_id == farm_id)
        .order_by(FarmVisitAssignment.visit_date)
    )
    if from_date is not None:
        stmt = stmt.where(FarmVisitAssignment.visit_date >= from_date)
    return [
        {**{c.key: getattr(a, c.key) for c in a.__table__.columns},
         "assigned_technician_name": name}
        for a, name in (await db.execute(stmt)).all()
    ]


@router.put("/{farm_id}/visit-assignments", response_model=VisitAssignmentOut)
async def set_visit_assignment(
    farm_id: uuid.UUID,
    body: VisitAssignmentBody,
    current_user: dict = Depends(require_roles("admin", "technician")),
    db: AsyncSession = Depends(get_db),
):
    """Reassign (or skip) one day's visit.

    Idempotent per (farm, date): re-sending replaces the override rather than
    stacking duplicates, which the unique constraint would reject anyway.

    Only an admin or the farm's STANDING technician may hand a day off. Scope
    alone is not enough: a relief technician's scope comes from visit
    assignments, so letting anyone in scope write them would let a one-day
    cover assign themselves future days and renew their own access forever.
    """
    if not await check_farm_access(db, current_user, farm_id):
        raise HTTPException(status_code=404, detail="Farm not found")

    # Admin scope passes check_farm_access for ANY id — without this, a bad id
    # dies at the FK constraint and surfaces as a misleading concurrency 409.
    farm = await db.get(Farm, farm_id)
    if farm is None:
        raise HTTPException(status_code=404, detail="Farm not found")
    if current_user["role"] != "admin" and farm.assigned_technician_id != current_user["id"]:
        raise HTTPException(
            status_code=403,
            detail="Only the farm's standing technician or an admin can change visit assignments",
        )

    if body.visit_date < local_today():
        raise HTTPException(status_code=422, detail="Pick today or a later day")

    await _check_assigned_technician(db, body.assigned_technician_id)

    assignment = await db.scalar(
        select(FarmVisitAssignment).where(
            FarmVisitAssignment.farm_id == farm_id,
            FarmVisitAssignment.visit_date == body.visit_date,
        ).with_for_update()
    )
    if assignment is None:
        assignment = FarmVisitAssignment(farm_id=farm_id, visit_date=body.visit_date)
        db.add(assignment)
    previous_technician_id = assignment.assigned_technician_id or farm.assigned_technician_id
    assignment.assigned_technician_id = body.assigned_technician_id
    assignment.reason = body.reason

    await messaging.announce_route_change(
        db, current_user["id"], farm,
        previous_technician_id, assignment.assigned_technician_id,
        when=body.visit_date.isoformat(),
    )

    try:
        await db.commit()
    except IntegrityError:
        # Two concurrent PUTs for the same (farm, date) both took the insert
        # path; the unique constraint caught the second. A retry will update.
        await db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Someone else changed this visit at the same moment — try again",
        )
    await db.refresh(assignment)
    name = None
    if assignment.assigned_technician_id:
        tech = await db.get(User, assignment.assigned_technician_id)
        name = tech.name if tech else None
    return {**{c.key: getattr(assignment, c.key) for c in assignment.__table__.columns},
            "assigned_technician_name": name}


@router.delete("/{farm_id}/visit-assignments/{visit_date}", status_code=status.HTTP_204_NO_CONTENT)
async def clear_visit_assignment(
    farm_id: uuid.UUID,
    visit_date: date,
    current_user: dict = Depends(require_roles("admin", "technician")),
    db: AsyncSession = Depends(get_db),
):
    """Drop an override so the standing technician covers the day again."""
    if not await check_farm_access(db, current_user, farm_id):
        raise HTTPException(status_code=404, detail="Farm not found")

    farm = await db.get(Farm, farm_id)
    if farm is None:
        raise HTTPException(status_code=404, detail="Farm not found")
    if current_user["role"] != "admin" and farm.assigned_technician_id != current_user["id"]:
        raise HTTPException(
            status_code=403,
            detail="Only the farm's standing technician or an admin can change visit assignments",
        )
    # Past assignments still carry an access grant for RELIEF_ACCESS_GRACE_DAYS,
    # so an admin must be able to withdraw a mistaken one. Technicians keep the
    # history rule; only they are restricted.
    if visit_date < local_today() and current_user["role"] != "admin":
        raise HTTPException(
            status_code=422,
            detail="Only an admin can remove a past visit assignment",
        )

    # Who was covering, before the override goes. Withdrawing a hand-off is a
    # route change like any other: without this, the relief is still told the
    # farm was added to their route and the standing technician is still told
    # it was taken off theirs, and neither is true any more.
    previous = await db.scalar(
        select(FarmVisitAssignment.assigned_technician_id).where(
            FarmVisitAssignment.farm_id == farm_id,
            FarmVisitAssignment.visit_date == visit_date,
        )
    )
    await db.execute(
        delete(FarmVisitAssignment).where(
            FarmVisitAssignment.farm_id == farm_id,
            FarmVisitAssignment.visit_date == visit_date,
        )
    )
    await messaging.announce_route_change(
        db, current_user["id"], farm,
        previous, farm.assigned_technician_id,
        when=visit_date.isoformat(),
    )
    await db.commit()
