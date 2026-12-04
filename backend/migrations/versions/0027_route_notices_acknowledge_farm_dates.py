"""Josh's change requests, Dec 1: route changes in Notifications, Acknowledge
on every list, and each farm's own choice for dry-off and calving.

- farms.auto_dry_off / farms.auto_calving: asked when a farm is created.
  Existing farms keep what the app does today: dry-off at day 223 is
  automatic, calving is not (it ended with the test results of Nov 5).
- notifications.user_id: a notice for one person (a route change), shown to
  them even after they lose the farm. farm_id may be empty when a change
  moves several farms at once.
- notification_reads.acknowledged_at: Acknowledge takes a notice off that
  person's list, and only theirs.

Only adds columns and relaxes one NOT NULL, so the app running now keeps
working during the deploy.

Revision ID: 0027
Revises: 0026
Create Date: 2026-12-04
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID

revision: str = "0027"
down_revision: Union[str, None] = "0026"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("farms", sa.Column("auto_dry_off", sa.Boolean(), nullable=False,
                                     server_default=sa.text("true")))
    op.add_column("farms", sa.Column("auto_calving", sa.Boolean(), nullable=False,
                                     server_default=sa.text("false")))
    op.add_column("notifications", sa.Column(
        "user_id", UUID(as_uuid=True), sa.ForeignKey("users.id", ondelete="CASCADE")))
    op.create_index("ix_notifications_user_id", "notifications", ["user_id"])
    op.alter_column("notifications", "farm_id", nullable=True)
    op.add_column("notification_reads", sa.Column("acknowledged_at", sa.DateTime(timezone=True)))


def downgrade() -> None:
    op.drop_column("notification_reads", "acknowledged_at")
    op.execute("delete from notifications where farm_id is null")
    op.alter_column("notifications", "farm_id", nullable=False)
    op.drop_index("ix_notifications_user_id", table_name="notifications")
    op.drop_column("notifications", "user_id")
    op.drop_column("farms", "auto_calving")
    op.drop_column("farms", "auto_dry_off")
