from pydantic import BaseModel, Field, field_validator, model_validator
from typing import Dict, Optional, List
from uuid import UUID
import datetime as dt
from datetime import date, datetime
from app.core.timeutils import local_today
from app.models.models import CalfSex, CowStatus, HealthStatus
from app.schemas.calving import AbortionOut, CalvingOut
from app.schemas.checks import HeatCheckOut, PregnancyCheckOut
from app.schemas.inseminations import InseminationOut
from app.schemas.needling import NeedlingEnrollmentOut, NeedlingRecordOut
from app.schemas.vaccinations import VaccinationOut


class CowCreate(BaseModel):
    # Named by the phone when she is added with no signal (Josh's change
    # requests, Dec 1), so the records made on her before she reaches the
    # server can be filed under her. Otherwise the server names her.
    id: Optional[UUID] = None
    # Either will do, but not neither. Some farms tag, some name, some do
    # both; the database enforces the same rule (ck_cows_has_an_identifier),
    # and catching it here turns a 500 on the constraint into a 422 that says
    # what is wrong.
    ear_tag: Optional[str] = None
    name: Optional[str] = None
    # Her ID in the farm's herd software. Tags can repeat on a farm; this
    # cannot, so an animal sharing a tag must have one.
    herd_id: Optional[str] = None
    farm_id: UUID
    breed: Optional[str] = None
    date_of_birth: Optional[date] = None
    sex: CalfSex = CalfSex.female
    lactation_number: int = Field(default=0, ge=0)
    notes: Optional[str] = None
    sire: Optional[str] = None
    maternal_sire: Optional[str] = None
    do_not_breed: bool = False
    # The answer to "Are you sure?" when the tag is already on the farm.
    allow_shared_tag: bool = False

    @field_validator("date_of_birth")
    @classmethod
    def dob_not_future(cls, v):
        if v is not None and v > local_today():
            raise ValueError("date_of_birth cannot be in the future")
        return v

    @field_validator("herd_id")
    @classmethod
    def blank_id_is_no_id(cls, v):
        return (v or "").strip() or None

    @model_validator(mode="after")
    def needs_an_identifier(self):
        if not (self.ear_tag or "").strip() and not (self.name or "").strip():
            raise ValueError("Give the cow an ear tag, a name, or both")
        return self


class CowUpdate(BaseModel):
    name: Optional[str] = None
    # Only given to an animal that has none; see update_cow.
    herd_id: Optional[str] = None
    breed: Optional[str] = None
    date_of_birth: Optional[date] = None
    lactation_number: Optional[int] = Field(default=None, ge=0)
    status: Optional[CowStatus] = None
    notes: Optional[str] = None
    sire: Optional[str] = None
    maternal_sire: Optional[str] = None
    do_not_breed: Optional[bool] = None

    @field_validator("date_of_birth")
    @classmethod
    def dob_not_future(cls, v):
        if v is not None and v > local_today():
            raise ValueError("date_of_birth cannot be in the future")
        return v

    @field_validator("herd_id")
    @classmethod
    def blank_id_is_no_id(cls, v):
        return (v or "").strip() or None


class CowOut(BaseModel):
    # Derived: in milk from calving until dry-off (Master Structure, Milk Cycle)
    is_milking: bool = False
    id: UUID
    ear_tag: Optional[str] = None
    name: Optional[str] = None
    # Her DairyComp ID (migration 0022): from the import, or typed in the app.
    herd_id: Optional[str] = None
    # "Bluebell (CA 124 578 1042)", or just the tag when she has no name —
    # computed once here so every screen names her the same way.
    label: Optional[str] = None
    farm_id: UUID
    breed: Optional[str] = None
    date_of_birth: Optional[date] = None
    sex: str
    lactation_number: int
    status: str
    health_status: Optional[str] = None
    recheck_due_date: Optional[date] = None
    current_program: Optional[str] = None
    last_calving_date: Optional[date] = None
    # The old day-283 rule made her Fresh without a recorded calving; the real
    # one is still to be recorded (migration 0018).
    calving_assumed: bool = False
    last_insemination_date: Optional[date] = None
    last_insemination_id: Optional[UUID] = None
    due_date: Optional[date] = None
    dry_date: Optional[date] = None
    exit_date: Optional[date] = None
    exit_reason: Optional[str] = None
    notes: Optional[str] = None
    sire: Optional[str] = None
    maternal_sire: Optional[str] = None
    do_not_breed: bool = False
    created_at: datetime
    farm_name: Optional[str] = None


class CowHealthBody(BaseModel):
    health_status: HealthStatus
    notes: Optional[str] = None


class DryOffBody(BaseModel):
    """The farm's own dry-off (Farm.auto_dry_off off): the day she was dried
    off. Defaults to today (farm-local, or the day it was recorded on the
    phone)."""
    dry_date: Optional[date] = None


class CullBody(BaseModel):
    cull_date: Optional[date] = None  # defaults to today (farm-local)
    reason: Optional[str] = None
    notes: Optional[str] = None


class ExitBody(BaseModel):
    """Body for marking a cow sold or dead."""
    # dt.date, spelled out: annotated with the bare name, a field called
    # `date` resolved to its own default (None), so only None was accepted
    # and every date sent was a 422.
    date: Optional[dt.date] = None  # defaults to today (farm-local)
    reason: Optional[str] = None


class CowHistory(BaseModel):
    inseminations: List[InseminationOut] = []
    heat_checks: List[HeatCheckOut] = []
    pregnancy_checks: List[PregnancyCheckOut] = []
    calvings: List[CalvingOut] = []
    abortions: List[AbortionOut] = []
    needling_records: List[NeedlingRecordOut] = []
    vaccinations: List[VaccinationOut] = []
    # The protocol she is on now, with its steps, for the schedule on her page.
    active_protocol: Optional[NeedlingEnrollmentOut] = None
    # Who did each record, by user id: the names behind technician_id,
    # performed_by_id and vet_id, so her history can say who did it.
    people: Dict[str, str] = {}
