/**
 * STEP 6: Senior Closer cell routing.
 * Prefer senior_closer_mobile; if empty → sales_alert_phones + manager mobile.
 */
const { normalizePhone } = require("../utils/smsPhone");

function parsePhoneList(raw) {
  const list = [];
  const text = String(raw || "").trim();
  if (!text) return list;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      parsed.forEach((item) => {
        const phone = normalizePhone(item);
        if (phone) list.push(phone);
      });
      return [...new Set(list)];
    }
  } catch {
    /* comma / whitespace separated */
  }
  text.split(/[,;\s]+/).forEach((item) => {
    const phone = normalizePhone(item);
    if (phone) list.push(phone);
  });
  return [...new Set(list)];
}

/**
 * @returns {{ phones: string[], source: 'senior_closer'|'manager_fallback' }}
 */
function resolveSeniorCloserRecipients({
  seniorCloserMobile = "",
  salesAlertPhones = "",
  managerMobile = "",
} = {}) {
  const senior = normalizePhone(seniorCloserMobile);
  if (senior) {
    return { phones: [senior], source: "senior_closer" };
  }

  const phones = [];
  const manager = normalizePhone(managerMobile);
  if (manager) phones.push(manager);
  phones.push(...parsePhoneList(salesAlertPhones));
  return {
    phones: [...new Set(phones)],
    source: "manager_fallback",
  };
}

module.exports = {
  resolveSeniorCloserRecipients,
  parsePhoneList,
};
