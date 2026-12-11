from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from app.core.words import status_words
from app.core.database import get_db
from app.core.auth import get_current_user, require_roles
from app.core.timeutils import local_today
from app.models.models import HeatCheck, PregnancyCheck, CowStatus, Insemination, PregnancyResult
from app.schemas.checks import HeatCheckCreate, HeatCheckOut, PregnancyCheckCreate, PregnancyCheckOut
from app.services import status_engine
from app.services.access import get_cow_scoped
from typing import List
import uuid

router = APIRouter()


# ── Heat checks ──────────────────────────────────────────────

@router.get("/heat/cow/{cow_id}", response_model=List[HeatCheckOut])
async def list_heat_checks(
    cow_id: uuid.UUID,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    await get_cow_scoped(db, current_user, cow_id)
    result = await db.execute(
        select(HeatCheck)
        .where(HeatCheck.cow_id == cow_id)
        .order_by(HeatCheck.check_date.desc())
    )
    return result.scalars().all()


@router.post("/heat", response_model=HeatCheckOut, status_code=status.HTTP_201_CREATED)
async def record_heat_check(
    body: HeatCheckCreate,
    current_user: dict = Depends(require_roles("admin", "technician")),
    db: AsyncSession = Depends(get_db),
):
    cow = await get_cow_scoped(db, current_user, body.cow_id, for_update=True)

    if body.check_date > local_today():
        raise HTTPException(status_code=422, detail="The check date can't be in the future")

    if cow.status not in status_engine.HEAT_RECORDABLE_STATUSES:
        raise HTTPException(
            status_code=409,
            detail=f"She is {status_words(cow.status)}, so a heat can't be recorded for her",
        )

    if cow.status == CowStatus.inseminated:
        check = await _heat_check_after_insemination(body, cow, db, current_user)
        early_bleeding = check.days_since_insemination is not None and (
            body.bleeding_event and not body.heat_detected
            and status_engine.is_metestrous_bleeding(check.days_since_insemination)
        )
    else:
        # Josh, Oct 4: a heat counts "any time a cow is seen in heat, not only
        # inside the Heat Report window". Nothing is timed from an
        # insemination here, and a "no" is not an observation worth a row --
        # there was nothing scheduled to check.
        if not (body.heat_detected or body.bleeding_event):
            raise HTTPException(
                status_code=422,
                detail="Only a heat can be recorded on a cow that isn't inseminated",
            )
        check = HeatCheck(
            cow_id=cow.id,
            insemination_id=None,
            check_date=body.check_date,
            days_since_insemination=None,
            heat_detected=True,
            bleeding_event=body.bleeding_event,
            notes=body.notes,
            technician_id=current_user["id"],
        )
        db.add(check)
        early_bleeding = False

    not_bred_because = None
    on_breed_report = False
    # Blood on the tail means the cow was in heat -- unless it is the early
    # spotting after a breeding, which is only an observation.
    if (body.heat_detected or body.bleeding_event) and not early_bleeding:
        not_bred_because = await status_engine.on_heat_detected(cow, db, body.check_date)
        on_breed_report = not_bred_because is None and body.check_date == local_today()

    await db.commit()
    await db.refresh(check)
    out = HeatCheckOut.model_validate(check, from_attributes=True)
    out.on_breed_report = on_breed_report
    out.not_bred_because = not_bred_because
    # Today's Breed Report only takes a heat seen today.
    out.can_overrule = (not_bred_because is not None and body.check_date == local_today()
                        and status_engine.can_overrule(
                            cow, body.check_date,
                            await status_engine.breed_after_calving_days(db, cow.farm_id)))
    return out


@router.post("/heat/{check_id}/overrule", response_model=HeatCheckOut)
async def overrule_heat_check(
    check_id: uuid.UUID,
    current_user: dict = Depends(require_roles("admin", "technician")),
    db: AsyncSession = Depends(get_db),
):
    """The farmer wants her bred on this heat, under 60 days or not.

    Test results, Nov 5: "the farmer overrules and wants it bred so it should
    show up in today's breed report", after an "Are you sure?". A step of its
    own, not a field on the heat: the heat is a fact whichever way he answers,
    and the app only knows to ask once the server says this rule is the reason.
    """
    owner = await db.scalar(select(HeatCheck.cow_id).where(HeatCheck.id == check_id))
    if owner is None:
        raise HTTPException(status_code=404, detail="That heat check could not be found — it may have been removed")
    cow = await get_cow_scoped(db, current_user, owner, for_update=True)
    check = await db.get(HeatCheck, check_id)

    today = local_today()
    if check.check_date != today or not (check.heat_detected or check.bleeding_event):
        raise HTTPException(status_code=409, detail="Only a heat seen today can go on Today's Breed Report")
    if not status_engine.can_overrule(
            cow, today, await status_engine.breed_after_calving_days(db, cow.farm_id)):
        raise HTTPException(status_code=409, detail="This cow cannot be put on Today's Breed Report")

    # Once: a second tap must not tell the farm twice.
    if not check.breed_anyway:
        check.breed_anyway = True
        status_engine.announce_breed_today(cow, db)
    await db.commit()
    await db.refresh(check)
    out = HeatCheckOut.model_validate(check, from_attributes=True)
    out.on_breed_report = True
    return out


async def _heat_check_after_insemination(body, cow, db, current_user) -> HeatCheck:
    """The Heat Report's check: timed from her current insemination."""
    insemination_id = body.insemination_id or cow.last_insemination_id
    insemination = await db.get(Insemination, insemination_id) if insemination_id else None
    if not insemination or insemination.cow_id != cow.id:
        raise HTTPException(status_code=422, detail="That insemination isn't this cow's — reload her and try again")

    if not cow.last_insemination_date:
        raise HTTPException(status_code=409, detail="She has no insemination recorded")

    # The day count below is measured from her CURRENT insemination, so a check
    # filed against an older attempt would be timed by one AI and attributed to
    # another.
    if cow.last_insemination_id and insemination_id != cow.last_insemination_id:
        raise HTTPException(
            status_code=409,
            detail="This check must be recorded against the cow's most recent insemination",
        )

    days_since = (body.check_date - cow.last_insemination_date).days
    if days_since < 0:
        raise HTTPException(status_code=422, detail="The check date is before her insemination")
    # Blood before the window is normal metestrous spotting from the heat she
    # was just bred on. The spec says bleeding is recordable on any day, so it
    # is stored — but it is NOT a returned heat, and acting on it would cancel
    # a perfectly good insemination. Recorded, status untouched.
    early_bleeding = (
        body.bleeding_event
        and not body.heat_detected
        and status_engine.is_metestrous_bleeding(days_since)
    )

    if not early_bleeding:
        # Timing rule lives in status_engine.heat_check_timing_error (and is
        # tested there): routine checks are window-bound; signal checks (heat /
        # blood on tail) are accepted from the window's start onward with no
        # upper bound.
        error = status_engine.heat_check_timing_error(
            days_since, has_signal=bool(body.heat_detected or body.bleeding_event),
            heat_seen=bool(body.heat_detected),
        )
        if error:
            raise HTTPException(status_code=409, detail=error)

    check = HeatCheck(
        cow_id=cow.id,
        insemination_id=insemination_id,
        check_date=body.check_date,
        days_since_insemination=days_since,
        heat_detected=body.heat_detected,
        bleeding_event=body.bleeding_event,
        notes=body.notes,
        technician_id=current_user["id"],
    )
    db.add(check)
    return check


# ── Pregnancy checks ─────────────────────────────────────────

@router.get("/pregnancy/cow/{cow_id}", response_model=List[PregnancyCheckOut])
async def list_pregnancy_checks(
    cow_id: uuid.UUID,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    await get_cow_scoped(db, current_user, cow_id)
    result = await db.execute(
        select(PregnancyCheck)
        .where(PregnancyCheck.cow_id == cow_id)
        .order_by(PregnancyCheck.check_date.desc())
    )
    return result.scalars().all()


@router.post("/pregnancy", response_model=PregnancyCheckOut, status_code=status.HTTP_201_CREATED)
async def record_pregnancy_check(
    body: PregnancyCheckCreate,
    # Client decision (Josh, 2026-08-06): "either or both" — a pregnancy result
    # may be recorded by the technician or the vet. The Vet Area doc frames
    # diagnosis as the vet's job, but in practice technicians perform and record
    # checks too. `vet_id` is still only set when the caller is actually a vet,
    # so who performed it stays distinguishable in the record.
    current_user: dict = Depends(require_roles("admin", "vet", "technician")),
    db: AsyncSession = Depends(get_db),
):
    cow = await get_cow_scoped(db, current_user, body.cow_id, for_update=True)

    if body.check_date > local_today():
        raise HTTPException(status_code=422, detail="The check date can't be in the future")

    if cow.status != CowStatus.inseminated:
        raise HTTPException(
            status_code=409,
            detail=f"She is {status_words(cow.status)}, not Inseminated, so she can't have a pregnancy check",
        )

    insemination = await db.get(Insemination, body.insemination_id)
    if not insemination or insemination.cow_id != cow.id:
        raise HTTPException(status_code=422, detail="That insemination isn't this cow's — reload her and try again")

    # The 30-day gate uses the LAST insemination while due/dry dates are computed
    # from the one passed in. Against an older attempt those disagree, and a
    # confirmed pregnancy would dry her off months early.
    if cow.last_insemination_id and body.insemination_id != cow.last_insemination_id:
        raise HTTPException(
            status_code=409,
            detail="This check must be recorded against the cow's most recent insemination",
        )

    if not cow.last_insemination_date or \
            (body.check_date - cow.last_insemination_date).days < 30:
        raise HTTPException(
            status_code=409,
            detail="Pregnancy checks are only accepted 30+ days post-insemination",
        )

    check = PregnancyCheck(
        cow_id=cow.id,
        insemination_id=body.insemination_id,
        check_date=body.check_date,
        result=body.result,
        has_infection=body.has_infection,
        infection_detail=(body.infection_detail or "").strip() or None if body.has_infection else None,
        has_cysts=body.has_cysts,
        notes=body.notes,
        # vet_id only when the caller is actually a vet; acting user always recorded.
        vet_id=current_user["id"] if current_user["role"] == "vet" else None,
        performed_by_id=current_user["id"],
    )
    db.add(check)

    if body.has_cysts:
        # Cysts → open / back to needling selection regardless of result.
        await status_engine.on_pregnancy_negative(cow, db)
    elif body.result == PregnancyResult.pregnant:
        # Infection + pregnant → proceed as pregnant normally.
        await status_engine.on_pregnancy_confirmed(cow, insemination.date, db)
    elif body.result == PregnancyResult.not_pregnant:
        # Covers infection + not pregnant as well.
        await status_engine.on_pregnancy_negative(cow, db)

    await db.commit()
    await db.refresh(check)
    return check
