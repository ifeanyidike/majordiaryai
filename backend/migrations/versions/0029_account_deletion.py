"""Enable atomic self-service deletion through Supabase Auth."""

from alembic import op

revision = "0029"
down_revision = "0028"
branch_labels = None
depends_on = None

# Herd and farm history belongs to the farm, not to the staff member who
# recorded it. Keep that history but remove links to the deleted person.
_UNLINK = (
    ("abortions", "technician_id"),
    ("calving_records", "technician_id"),
    ("cull_records", "technician_id"),
    ("farms", "assigned_technician_id"),
    ("heat_checks", "technician_id"),
    ("inseminations", "technician_id"),
    ("needling_records", "technician_id"),
    ("notifications", "answered_by_id"),
    ("pregnancy_checks", "performed_by_id"),
    ("pregnancy_checks", "vet_id"),
    ("vaccination_records", "technician_id"),
)

# Only messages involving this user are private to them. A visit override
# must go away, since setting its technician to NULL would cancel the visit.
_REMOVE = (
    ("farm_visit_assignments", "assigned_technician_id"),
    ("messages", "sender_id"),
    ("messages", "recipient_id"),
)


def _replace_fk(table, column, ondelete=None):
    name = f"{table}_{column}_fkey"
    op.drop_constraint(name, table, type_="foreignkey")
    op.create_foreign_key(name, table, "users", [column], ["id"], ondelete=ondelete)


def upgrade():
    for table, column in _UNLINK:
        _replace_fk(table, column, "SET NULL")
    for table, column in _REMOVE:
        _replace_fk(table, column, "CASCADE")

    # Supabase hard-deletes auth.users, which already cascades to public.users,
    # and from there to tokens, personal notices, read receipts and linked
    # vet contacts. Keep a last-admin guard in the same transaction so two
    # concurrent account deletions cannot both pass the API's pre-check.
    op.execute("""
        CREATE FUNCTION public.keep_one_active_admin() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
        AS $$
        BEGIN
            IF OLD.role = 'admin' AND OLD.is_active THEN
                PERFORM pg_catalog.pg_advisory_xact_lock(6847119591::bigint);
                IF NOT EXISTS (
                    SELECT 1 FROM public.users
                    WHERE role = 'admin' AND is_active AND id <> OLD.id
                ) THEN
                    RAISE EXCEPTION 'The last active administrator cannot be deleted'
                        USING ERRCODE = '23514';
                END IF;
            END IF;
            RETURN OLD;
        END;
        $$;
    """)
    op.execute("""
        CREATE TRIGGER keep_one_active_admin
        BEFORE DELETE ON public.users
        FOR EACH ROW EXECUTE FUNCTION public.keep_one_active_admin()
    """)


def downgrade():
    op.execute("DROP TRIGGER keep_one_active_admin ON public.users")
    op.execute("DROP FUNCTION public.keep_one_active_admin()")
    for table, column in (*_REMOVE, *_UNLINK):
        _replace_fk(table, column)
