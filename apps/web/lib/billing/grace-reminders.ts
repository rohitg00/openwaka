import { billingEnabled, db } from "@waka/db";

import { notifyTeamAdmins } from "../notification-emails";

const HOUR_MS = 60 * 60_000;

/**
 * Remind admins once before an unpaid renewal's temporary grace credits expire. The daily schedule picks grants whose
 * grace ends 24 to 48 hours after the run, so each deadline falls into exactly one daily window and nothing is stored.
 */
export async function remindUnpaidRenewals(now = new Date()) {
  if (!billingEnabled()) return 0;
  const grants = await db.query.creditGrant.findMany({
    where: {
      source: "subscription",
      unpaidGrace: true,
      expiresAt: { gte: new Date(now.getTime() + 24 * HOUR_MS), lt: new Date(now.getTime() + 48 * HOUR_MS) },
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
