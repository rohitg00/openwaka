import { defineSchedule } from "eve/schedules";

import { remindUnpaidRenewals } from "../../lib/billing/grace-reminders";

// Daily, so each unpaid renewal gets one reminder 24 to 48 hours before its grace credits expire.
export default defineSchedule({
  cron: "0 9 * * *",
  timezone: "UTC",
  async run() {
    const teams = await remindUnpaidRenewals();
    if (teams > 0) console.info("Sent unpaid renewal reminders", { teams });
  },
});
