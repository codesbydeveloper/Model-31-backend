const { MODEL31_ALLOWED_EMAILS } = require("../config/model31Access");
const { loadHygieneStats } = require("../services/hygieneStats");
const { loadMeltPlateState, runCrmMeltPlateCheck } = require("../services/crmMeltPlate");
const { recalculatePerformanceBands } = require("../services/routingEngineService");
const { runInactionGuard } = require("../services/salespersonGuardService");
const {
  runOemDisclaimerReminderTick,
} = require("../services/oemDisclaimerReminderService");
const {
  runAppointmentReminderTick,
} = require("../services/appointmentReminderService");
const {
  runTakeoverAutoRescueCron,
} = require("../services/collisionGuardService");
const {
  runTallyCalibrationTick,
} = require("../services/brain/feedbackLearner");
const {
  runVanishedVinBillingWorker,
  runPendingAutoApproveCron,
} = require("../services/vanishedVinBillingEngine");
const {
  runPostVisitCheckInCron,
} = require("../services/attributionTracker");
const {
  runCuriosityCheckInCron,
} = require("../services/curiosityCheckInService");
const {
  runEyesRescueTick,
} = require("../services/dailyInventoryRescueService");

const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SLA_TICK_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const APPT_TICK_MS = 5 * 60 * 1000;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

let started = false;

async function startModel31Jobs() {
  if (started) return;
  started = true;

  if (MODEL31_ALLOWED_EMAILS.size === 0) {
    console.warn(
      "MODEL31_ALLOWED_EMAILS is empty. Sealed /api/model31 routes will block every user until C-suite emails are set."
    );
  }

  await loadHygieneStats();
  await loadMeltPlateState();
  try {
    await recalculatePerformanceBands();
  } catch (err) {
    console.error("[MODEL31] band sync failed:", err.message);
  }

  setInterval(() => {
    runCrmMeltPlateCheck().catch((err) => {
      console.error("[CRM-MELT-PLATE] check failed:", err.message);
    });
  }, FOUR_HOURS_MS);

  setInterval(() => {
    recalculatePerformanceBands().catch((err) => {
      console.error("[MODEL31] weekly band sync failed:", err.message);
    });
  }, WEEK_MS);

  setInterval(() => {
    runInactionGuard().catch((err) => {
      console.error("[INACTION-GUARD] failed:", err.message);
    });
  }, SLA_TICK_MS);

  // STEP 4: 1st of month ~9am dealer-local — OEM disclaimer refresh reminder
  setInterval(() => {
    runOemDisclaimerReminderTick().catch((err) => {
      console.error("[OEM-REMINDER] failed:", err.message);
    });
  }, HOUR_MS);

  // STEP 6: appointment 24h/2h reminders + 1h no-show recovery
  setInterval(() => {
    runAppointmentReminderTick().catch((err) => {
      console.error("[APPT-REMINDER] failed:", err.message);
    });
  }, APPT_TICK_MS);
  runAppointmentReminderTick().catch((err) => {
    console.error("[APPT-REMINDER] startup tick failed:", err.message);
  });

  // STEP 8: 48h Collision Guard auto-rescue check-in
  setInterval(() => {
    runTakeoverAutoRescueCron().catch((err) => {
      console.error("[COLLISION-RESCUE] failed:", err.message);
    });
  }, APPT_TICK_MS);

  // STEP 10: 31-day tally calibration + 31-day voice learner (~3:00 AM daily check)
  setInterval(() => {
    runTallyCalibrationTick().catch((err) => {
      console.error("[TALLY-LEARNER] failed:", err.message);
    });
    if (new Date().getHours() === 3) {
      const { run31DayVoiceCalibration } = require("../services/brain/voice31DayLearner");
      run31DayVoiceCalibration({ force: false }).catch((err) => {
        console.error("[VOICE-31DAY-LEARNER] failed:", err.message);
      });
    }
  }, HOUR_MS);

  // Vanished VIN billing worker — every 6 hours (72h pending → bill / 14d → unbilled)
  setInterval(() => {
    runVanishedVinBillingWorker().catch((err) => {
      console.error("[VANISHED-BILL] worker failed:", err.message);
    });
  }, SIX_HOURS_MS);

  // STEP 3: post-visit check-in (3–5 days after visit; TCPA customer TZ)
  setInterval(() => {
    runPostVisitCheckInCron().catch((err) => {
      console.error("[VISIT-CHECKIN] failed:", err.message);
    });
  }, HOUR_MS);

  // STEP 4: 36h curiosity check-in (vehicle interest, no visit, silent → once)
  setInterval(() => {
    runCuriosityCheckInCron().catch((err) => {
      console.error("[CURIOSITY-36H] failed:", err.message);
    });
  }, HOUR_MS);

  // STEP 7: pending_review 7+ days, not disputed → auto-bill $31
  setInterval(() => {
    runPendingAutoApproveCron().catch((err) => {
      console.error("[PENDING-AUTO] failed:", err.message);
    });
  }, DAY_MS);
  runPendingAutoApproveCron().catch((err) => {
    console.error("[PENDING-AUTO] startup tick failed:", err.message);
  });

  // STEP 2 / Eyes: Daily Inventory Rescue — once at 10:00 AM ET
  setInterval(() => {
    runEyesRescueTick().catch((err) => {
      console.error("[EYES] rescue cron failed:", err.message);
    });
  }, HOUR_MS);
}

module.exports = { startModel31Jobs };
