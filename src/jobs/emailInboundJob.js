const { processServiceOutreach } = require("../services/emailServiceOutreach");
const { runFortyEightHourReminders } = require("../services/emailManagerService");

const TICK_MS = 15 * 60 * 1000;
let started = false;

function startEmailInboundJob() {
  if (started) return;
  started = true;
  console.log("Email service check started");
  const tick = () => {
    processServiceOutreach().catch((err) => {
      console.error("[EMAIL] Service check failed:", err.message);
    });
    runFortyEightHourReminders().catch((err) => {
      console.error("[EMAIL] 48-hour reminder failed:", err.message);
    });
  };
  tick();
  setInterval(tick, TICK_MS);
}

module.exports = { startEmailInboundJob };
