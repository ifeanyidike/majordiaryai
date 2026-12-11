from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func
from app.core.words import status_words
from app.core.database import get_db
from app.core.auth import get_current_user, require_roles
from app.core.timeutils import ensure_aware, local_today, to_local_date
from app.models.models import Bull, Insemination, NeedlingEnrollment, NeedlingRecord
from app.services.protocols import TIMED_AI_PROTOCOLS
from app.services.worklists import pending_final_record_stmt
from app.schemas.inseminations import InseminationCreate, InseminationOut
from app.services import status_engine
from app.services.access import get_cow_scoped
from typing import List
import uuid

router = APIRouter()


@router.get("/cow/{cow_id}", response_model=List[InseminationOut])
async def list_cow_inseminations(
    cow_id: uuid.UUID,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    await get_cow_scoped(db, current_user, cow_id)
    result = await db.execute(
        select(Insemination)
        .where(Insemination.cow_id == cow_id)
        .order_by(Insemination.date.desc())
    )
    return result.scalars().all()


@router.post("/", response_model=InseminationOut, status_code=status.HTTP_201_CREATED)
async def record_insemination(
    body: InseminationCreate,
    current_user: dict = Depends(require_roles("admin", "technician")),
    db: AsyncSession = Depends(get_db),
):
    cow = await get_cow_scoped(db, current_user, body.cow_id, for_update=True)
    insemination_date = to_local_date(body.date)

    # Record AI asks "Are you sure you want to go forward?" for these (Josh's
    # change requests, Dec 11), and Continue sends the ones the technician
    # went past. Without that a Do Not Breed, Cull or pregnant cow is refused,
    # as before.
    warnings = status_engine.ai_warnings(
        cow, insemination_date, await status_engine.breed_after_calving_days(db, cow.farm_id))
    went_past = set(body.overridden)

    # The list exists to stop exactly this (Josh, Oct 2/4). Taking her off the
    # list is a deliberate edit on her record, not something to do by accident
    # from a breeding form. Before the status check, which would only say
    # "dnb" to a technician who needs to know why.
    listed = status_engine.breeding_list(cow)
    if listed and "do_not_breed" not in went_past:
        raise HTTPException(
            status_code=409,
            detail=f"{cow.label} is on the {listed} list. Take her off it first "
                   "if she is to be bred.",
        )

    if cow.status not in status_engine.INSEMINABLE_STATUSES and \
            status_engine.AI_WARNING_FOR_STATUS.get(cow.status) not in went_past:
        raise HTTPException(
            status_code=409,
            detail=f"She is {status_words(cow.status)}, so she can't be inseminated",
        )

    # A bull from another farm's list would silently corrupt per-bull analytics.
    if body.bull_id is not None:
        bull = await db.get(Bull, body.bull_id)
        if bull is None or bull.farm_id != cow.farm_id:
            raise HTTPException(
                status_code=422, detail="That bull isn't on this farm's bull list"
            )

    if insemination_date > local_today():
        raise HTTPException(status_code=422, detail="The insemination date can't be in the future")

    # A double-tap creates two attempts for one physical breeding, which
    # corrupts attempt_number and every conception-rate figure derived from it.
    same_day = await db.scalar(
        select(func.count(Insemination.id)).where(
            Insemination.cow_id == cow.id,
            Insemination.date == insemination_date,
        )
    )
    if same_day:
        raise HTTPException(
            status_code=409,
            detail=(
                f"{cow.ear_tag} already has an insemination recorded on "
                f"{insemination_date}. Recording it twice would count as two "
                "services."
            ),
        )

    # Recording a forgotten OLDER insemination would move last_insemination_date
    # backwards, shifting the heat window, pregnancy check and due/dry dates for
    # a cow already past them.
    if cow.last_insemination_date and insemination_date < cow.last_insemination_date:
        raise HTTPException(
            status_code=409,
            detail=(
                f"{cow.ear_tag}'s most recent insemination is "
                f"{cow.last_insemination_date}; an earlier one cannot be added "
                "afterwards because every downstream date is measured from it."
            ),
        )

    # attempt_number is always computed server-side
    prior_attempts = await db.scalar(
        select(func.count(Insemination.id)).where(Insemination.cow_id == cow.id)
    )

    insemination = Insemination(
        cow_id=cow.id,
        date=insemination_date,
        inseminated_at=ensure_aware(body.date),
        bull_name=body.bull_name,
        bull_id=body.bull_id,
        dose_id=body.dose_id,
        insemination_code=body.insemination_code,
        semen_type=body.semen_type,
        notes=body.notes,
        attempt_number=(prior_attempts or 0) + 1,
        technician_id=current_user["id"],
        # Her history says which warnings were gone past: only ones that held.
        overridden_warnings=[w for w in warnings if w in went_past],
    )
    db.add(insemination)
    await db.flush()  # get the id before status update

    # Same-day overlap rule: on a protocol's final day the injection and the AI
    # are one action. Complete the pending final needling record in THIS
    # transaction so the treatment is recorded no matter which client (app,
    # script, integration) records the insemination — and so it can never be
    # orphaned by on_insemination() closing the enrollment.
    # Lock order is cow → record (matching complete_record) to avoid an ABBA
    # deadlock when a technician fires both endpoints back-to-back.
    final_record = await db.scalar(pending_final_record_stmt(cow.id, local_today()))
    if final_record is not None:
        enrollment = await db.get(NeedlingEnrollment, final_record.enrollment_id)
        # On a self-injecting farm the hormone moved to the farmer's record the
        # day before. Nothing else ever completes that record: the farmer has
        # no app action for it, so it sat as "not given" in her history for
        # ever. The technician arriving to inseminate is the confirmation the
        # protocol proceeded, so close it here -- dated to its scheduled day,
        # and left without a technician_id, because he did not give it.
        farmer_shots = (await db.execute(
            select(NeedlingRecord).where(
                NeedlingRecord.enrollment_id == final_record.enrollment_id,
                NeedlingRecord.self_administered == True,  # noqa: E712
                NeedlingRecord.completed == False,  # noqa: E712
            )
        )).scalars().all()
        for shot in farmer_shots:
            shot.completed = True
            shot.completed_date = shot.scheduled_date
            shot.notes = (shot.notes or "") + ("\n" if shot.notes else "") + \
                "Given by the farm (assumed from the insemination that followed)"
        # Timed-AI protocols pair a real injection with the AI; Prostaglandin
        # Heat's last day is observation with conditional AI, so don't claim an
        # injection was given that the protocol never scheduled -- and on a
        # self-injecting farm the hormone was the farmer's, the day before.
        if farmer_shots:
            note = "Insemination given; the farm gave the hormone the day before"
        elif enrollment is not None and enrollment.protocol in TIMED_AI_PROTOCOLS:
            note = "Final injection given with insemination"
        else:
            note = "Insemination recorded on this protocol day"
        final_record.completed = True
        final_record.completed_date = insemination_date
        final_record.technician_id = current_user["id"]
        final_record.notes = (final_record.notes or "") + (
            "\n" if final_record.notes else ""
        ) + note

    if "pregnant" in warnings:
        # Bred past the pregnant warning: the pregnancy she was carrying is
        # over, as when a pregnant cow is seen in heat.
        cow.due_date = None
        cow.dry_date = None
        cow.dry_off_confirmed_date = None
    await status_engine.on_insemination(cow, insemination, db)
    await db.commit()
    await db.refresh(insemination)
    return insemination
