import { billingEnabled, db } from "@waka/db";

import { notifyTeamAdmins } from "../notification-emails";

const HOUR_MS = 60 * 60_000;
/** The hour of the daily schedule in agent/schedules/billing-reminders.ts. */
const REMINDER_HOUR_UTC = 9;

/**
 * Remind admins once before an unpaid renewal's temporary grace credits expire. The window is the 24 hours that start a day
 * after today's 09:00 UTC, whenever the daily schedule really starts, so each deadline falls into exactly one window and
 * nothing is stored. A day without a run sends no reminder for its window.
 */
export async function remindUnpaidRenewals(now = new Date()) {
  if (!billingEnabled()) return 0;
  const slot = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), REMINDER_HOUR_UTC);
  const grants = await db.query.creditGrant.findMany({
    where: {
      source: "subscription",
      unpaidGrace: true,
      expiresAt: { gte: new Date(slot + 24 * HOUR_MS), lt: new Date(slot + 48 * HOUR_MS) },
    },
    columns: { organizationId: true, expiresAt: true },
  });
  const deadlines = new Map<string, Date>();
  for (const grant of grants) if (grant.expiresAt && !deadlines.has(grant.organizationId)) deadlines.set(grant.organizationId, grant.expiresAt);
  for (const [organizationId, deadline] of deadlines) {
    await notifyTeamAdmins(organizationId, (team) => ({ kind: "grace_ending", team, deadline }));
  }
  return deadlines.size;
}
