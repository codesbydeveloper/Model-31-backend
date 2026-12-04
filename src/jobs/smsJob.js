const { processSmsQueue } = require("../services/smsWorkerService");
const { syncPendingA2pStatuses } = require("../services/smsA2pSyncService");

const TICK_MS = 5000;
const A2P_TICK_MS = 30 * 60 * 1000;
let started = false;

function startSmsJob() {
  if (started) return;
  started = true;
  console.log("SMS worker started");
  const tick = () => {
    processSmsQueue().catch((err) => {
      console.error("[SMS] Worker failed:", err.message);
    });
  };
  tick();
  setInterval(tick, TICK_MS);

  // Every 30 minutes, refresh Twilio A2P badges (pending -> registered).
  const a2pTick = () => {
    syncPendingA2pStatuses().catch((err) => {
      console.error("[A2P] Sweep failed:", err.message);
    });
  };
  setTimeout(a2pTick, 20 * 1000);
  setInterval(a2pTick, A2P_TICK_MS);
}

module.exports = { startSmsJob };
