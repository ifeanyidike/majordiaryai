"""Guards for things that exist ONLY in migrations.

Every other test builds the schema with `create_all`, so server-side defaults,
check constraints and row level security were never exercised. That is how
schema.sql rotted to the 0004 state and how two tables shipped without RLS.

These read the committed schema.sql, which scripts/dump_schema.sh regenerates
from the migration chain — so a migration that forgets RLS fails here.
"""

import pathlib
import re

import pytest

SCHEMA = pathlib.Path(__file__).resolve().parents[1] / "schema.sql"
SRC = pathlib.Path(__file__).resolve().parents[2] / "src"


def _schema_text() -> str:
    if not SCHEMA.exists():  # pragma: no cover
        pytest.skip("schema.sql not generated")
    return SCHEMA.read_text()


def _tables(sql: str):
    return set(re.findall(r"CREATE TABLE public\.(\w+)", sql))


# alembic_version is Alembic's own bookkeeping and is never client-reachable.
EXEMPT = {"alembic_version"}


def test_every_table_has_row_level_security():
    """RLS is the last line of defence: PostgREST exposes these tables directly
    with the anon key that ships inside the mobile app. bulls and
    farm_visit_assignments were created without it, and a direct insert into
    farm_visit_assignments granted the writer API access to that farm."""
    sql = _schema_text()
    protected = set(re.findall(r"ALTER TABLE (?:ONLY )?public\.(\w+) ENABLE ROW LEVEL SECURITY", sql))
    missing = _tables(sql) - protected - EXEMPT
    assert not missing, f"tables without RLS: {sorted(missing)}"


def test_schema_is_not_stale():
    """A database provisioned from a stale schema.sql crashes the ORM on the
    first query for a column the models expect."""
    sql = _schema_text()
    for expected in [
        "visit_weekdays",            # 0006
        "CREATE TABLE public.bulls", # 0008
        "farm_visit_assignments",    # 0005
        "insemination_code",         # 0008
        "dry_off_confirmed_date",    # 0005
        "email_status",              # 0007
        "notification_reads",        # 0011
        "breed_anyway",              # 0023
        "infection_detail",          # 0023
        "auto_dry_off",              # 0027
        "breed_after_calving_days",  # 0028
        "CREATE TABLE public.abortions",  # 0028
    ]:
        assert expected in sql, f"schema.sql is missing {expected!r} — re-run scripts/dump_schema.sh"
    assert "do_not_inseminate" not in sql, "dropped in 0024 — re-run scripts/dump_schema.sh"


def test_every_model_table_has_a_migration():
    """The list above only catches what somebody remembered to add to it.

    A model declared in models.py with no matching migration passes every
    other test in the suite — conftest builds the schema with create_all, so
    the table exists in tests and is simply absent in production.
    """
    from app.models.models import Base

    sql = _schema_text()
    missing = set(Base.metadata.tables) - _tables(sql)
    assert not missing, (
        f"models declare tables the migrations never create: {sorted(missing)}"
    )


def test_empty_visit_schedule_is_rejected_by_the_constraint():
    """array_length() of an empty array is NULL, and a CHECK treats NULL as
    passing — so the original constraint accepted the exact "no visit days"
    state it claimed to forbid. cardinality() returns 0 and rejects it."""
    sql = _schema_text()
    constraint = next(
        (line for line in sql.splitlines() if "ck_farms_visit_weekdays_valid" in line), ""
    )
    assert "cardinality" in constraint, (
        "the weekday constraint still uses array_length, which lets an empty "
        f"array through: {constraint.strip()}"
    )


def test_the_app_and_the_api_agree_on_every_protocol_step():
    """src/data/protocols.ts previews the schedule when enrolling; the backend
    writes the treatment onto each scheduled record. They are two hand-kept
    copies of the same table, and PGF Heat had already drifted — the enrol
    screen promised "Heat observation + AI if in heat" for day 5 while the
    needling card, built from the backend, said something else."""
    import re

    from app.services.protocols import PROTOCOLS

    ts = (pathlib.Path(__file__).resolve().parents[2] / "src/data/protocols.ts").read_text()

    for name, steps in PROTOCOLS.items():
        block = re.search(
            rf"value: '{name}',(.*?)\n  \}}", ts, re.S,
        )
        assert block, f"{name} is missing from src/data/protocols.ts"
        found = re.findall(r"\{ day: (\d+), treatment: '([^']*)'", block.group(1))
        assert [(int(d), t) for d, t in found] == [
            (s["day"], s["treatment"]) for s in steps
        ], f"{name} differs between the app and the API"


def test_the_app_and_the_api_agree_on_every_status():
    """A status the app does not list is shown as Open, which for a Do Not
    Breed cow says the one thing that is not so."""
    from app.models.models import CowStatus

    store = (SRC / "store" / "useAppStore.ts").read_text()
    known = re.search(r"KNOWN_STATUSES: CowStatus\[\] = \[(.*?)\];", store, re.S).group(1)
    pill = (SRC / "components" / "StatusPill.tsx").read_text()
    colors = (SRC / "theme" / "colors.ts").read_text()
    for status in CowStatus:
        assert f"'{status.value}'" in known, f"{status.value} missing from KNOWN_STATUSES"
        assert re.search(rf"^\s+{status.value}:", pill, re.M), f"{status.value} has no label"
        assert re.search(rf"^\s+{status.value}:", colors, re.M), f"{status.value} has no colour"


def test_the_app_and_the_api_agree_on_the_60_day_rule():
    from app.services.status_engine import MIN_DAYS_POST_CALVING_TO_BREED

    reports = (SRC / "data" / "reports.ts").read_text()
    assert f"MIN_DAYS_POST_CALVING_TO_BREED = {MIN_DAYS_POST_CALVING_TO_BREED};" in reports


def test_the_app_and_the_api_agree_on_where_heat_checks_start():
    from app.services.protocols import FIRST_HEAT_CHECK_DAY

    protocols = (SRC / "data" / "protocols.ts").read_text()
    assert f"FIRST_HEAT_CHECK_DAY = {FIRST_HEAT_CHECK_DAY};" in protocols


def test_the_rls_helper_uses_the_same_grace_period_and_timezone_as_the_api():
    """`get_my_farm_ids()` decides farm access inside the database, and it must
    agree with services/access.py — otherwise PostgREST and the API hand out
    different answers for the same technician.

    Two seams were held together by a comment alone: the 7-day grace period was
    duplicated in SQL, and `current_date` is the DATABASE's timezone (UTC),
    while every API date comes from the farm timezone. Between local midnight
    and UTC midnight the two disagreed about what day it was.
    """
    from app.core.config import settings
    from app.services.access import RELIEF_ACCESS_GRACE_DAYS

    sql = _schema_text()
    body = next(
        (b for b in sql.split("CREATE FUNCTION ")
         if b.startswith("public.get_my_farm_ids")), "",
    )
    assert body, "get_my_farm_ids is missing from schema.sql"
    assert f"'{RELIEF_ACCESS_GRACE_DAYS} days'" in body, (
        "the RLS grace period no longer matches RELIEF_ACCESS_GRACE_DAYS "
        f"({RELIEF_ACCESS_GRACE_DAYS}) — add a migration"
    )
    assert "current_date" not in body, (
        "get_my_farm_ids is back on the database timezone; it must use "
        "farm_today()"
    )
    assert "farm_today()" in body

    zone = next(
        (b for b in sql.split("CREATE FUNCTION ")
         if b.startswith("public.farm_today")), "",
    )
    assert f"'{settings.farm_timezone}'" in zone, (
        f"farm_today() does not use FARM_TIMEZONE ({settings.farm_timezone})"
    )


def test_the_app_knows_every_notification_type_the_backend_sends():
    """The Settings toggles filter the in-app notification list by type, and
    the list draws an icon per type. Both tables were hand-maintained on the
    client and had drifted badly: they listed `calving`, `heat`, `pregnancy`,
    `breeding` and `vaccination`, none of which anything has ever emitted,
    while missing `breeding_due`, which is emitted. The practical effect was
    four of five toggles filtering nothing and one real notification drawing a
    generic bell.

    This pins the client's list to the `create_notification` calls themselves.
    """
    import re

    root = pathlib.Path(__file__).resolve().parents[2]

    backend_src = "\n".join(
        p.read_text() for p in (root / "backend/app").rglob("*.py")
    )
    emitted = set(re.findall(
        r"create_notification\(\s*[^)]*?,\s*\"([a-z_]+)\"", backend_src, re.S,
    ))
    assert emitted, "no create_notification calls found — has it been renamed?"

    ts = (root / "src/store/useSettingsStore.ts").read_text()
    declared = set(re.findall(
        r"'([a-z_]+)'", re.search(r"NOTIFICATION_TYPES = \[([^\]]*)\]", ts).group(1),
    ))

    # Types no longer sent but still stored, which the app must still draw:
    # "dry_off" told the farm to move her until Nov 20, when Day 223 became
    # the "dry_pen" question.
    emitted |= {"dry_off"}

    assert declared == emitted, (
        "src/store/useSettingsStore.ts NOTIFICATION_TYPES is out of step with "
        f"the backend.\n  only in the app: {sorted(declared - emitted)}\n"
        f"  only in the API: {sorted(emitted - declared)}"
    )
