"""Josh's change requests, Dec 11: Record AI on every cow, with warnings, and
an Abortion record.

- farms.breed_after_calving_days: the farm's post-calving window, 60 unless
  the farm changes it.
- inseminations.overridden_warnings: the warnings the technician went past
  with Continue, for her history.
- abortions: the day she lost the pregnancy, and the breeding she lost.

Only adds, so the app running now keeps working during the deploy.

Revision ID: 0028
Revises: 0027
Create Date: 2026-12-11
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import ARRAY, UUID

revision: str = "0028"
down_revision: Union[str, None] = "0027"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("farms", sa.Column("breed_after_calving_days", sa.Integer(), nullable=False,
                                     server_default=sa.text("60")))
    op.create_check_constraint(
        "ck_farms_breed_after_calving_days", "farms",
        "breed_after_calving_days between 0 and 365")
    op.add_column("inseminations", sa.Column("overridden_warnings", ARRAY(sa.String()),
                                             nullable=False, server_default=sa.text("'{}'")))
    op.create_table(
        "abortions",
        sa.Column("id", UUID(as_uuid=True), primary_key=True),
        sa.Column("cow_id", UUID(as_uuid=True), sa.ForeignKey("cows.id", ondelete="CASCADE"),
                  nullable=False),
        sa.Column("abortion_date", sa.Date(), nullable=False),
        sa.Column("insemination_id", UUID(as_uuid=True),
                  sa.ForeignKey("inseminations.id", ondelete="SET NULL")),
        sa.Column("technician_id", UUID(as_uuid=True), sa.ForeignKey("users.id")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.text("now()")),
    )
    op.create_index("ix_abortions_cow_id", "abortions", ["cow_id"])
    # The same rules as the calving records beside it.
    op.execute("alter table abortions enable row level security")
    op.execute("create policy \"abortions_read\" on abortions for select "
               "using (get_my_role() in ('admin', 'technician', 'farm'))")
    op.execute("create policy \"abortions_write\" on abortions for all "
               "using (get_my_role() in ('admin', 'technician'))")


def downgrade() -> None:
    op.drop_table("abortions")
    op.drop_column("inseminations", "overridden_warnings")
    op.drop_constraint("ck_farms_breed_after_calving_days", "farms")
    op.drop_column("farms", "breed_after_calving_days")
