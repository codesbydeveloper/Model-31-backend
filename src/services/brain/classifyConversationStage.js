/**
 * STEP 3: lightweight zero-latency funnel stage classifier.
 * cold_reengagement | price_objection | closing_handoff | discovery
 */
function classifyConversationStage({
  lastBuyerMessage = "",
  isReengagement = false,
  hasBookedAppointment = false,
} = {}) {
  if (isReengagement) {
    return "cold_reengagement";
  }

  const msg = String(lastBuyerMessage || "").toLowerCase();

  const pricePatterns = [
    /\botd\b/,
    /out[\s-]?the[\s-]?door/,
    /\bprice\b/,
    /\bpricing\b/,
    /\bbest\s+(deal|number|offer)\b/,
    /\bmonthly\b/,
    /\bpayment(s)?\b/,
    /\bdown\s*payment\b/,
    /\bapr\b/,
    /\binterest\b/,
    /\bdiscount\b/,
    /\bfees?\b/,
    /\btrade[\s-]?in\b/,
    /\bworth\b/,
    /\btoo\s+(high|much|expensive)\b/,
    /\$/,
  ];
  if (pricePatterns.some((rx) => rx.test(msg))) {
    return "price_objection";
  }

  const closingPatterns = [
    /\btest\s*drive\b/,
    /\bcome\s+in\b/,
    /\bstop\s+by\b/,
    /\bvisit\b/,
    /\bappointment\b/,
    /\bschedule\b/,
    /\bavailable\b/,
    /\btomorrow\b/,
    /\btoday\b/,
    /\bweekend\b/,
    /\bsaturday\b/,
    /\bsunday\b/,
    /\baddress\b/,
    /\blocation\b/,
    /\bdirections\b/,
    /\bhours\b/,
    /\bhere\b/,
  ];
  if (hasBookedAppointment || closingPatterns.some((rx) => rx.test(msg))) {
    return "closing_handoff";
  }

  return "discovery";
}

module.exports = { classifyConversationStage };
