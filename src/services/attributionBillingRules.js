/**
 * STEP 0 — Locked attribution / $31 billing rules (backend contract).
 *
 * Client Python samples are NOT run. Everything is Node.js + MySQL.
 * - dealer_id → dealership_id VARCHAR
 * - collation utf8mb4_0900_ai_ci
 * - Redis not used for this attribution module (MySQL tallies / visits / ledger)
 * - One billing list: sold_attribution_log + model31_billing_ledger (never twice)
 * - Ledger is append-only: never UPDATE/DELETE charge rows; void = new VOID row
 */

const STACK_RULES = Object.freeze({
  runtime: "node",
  notPython: true,
  store: "mysql",
  notRedisForAttribution: true,
  dealershipIdType: "VARCHAR",
  collation: "utf8mb4_0900_ai_ci",
  oneBillingList: true,
  ledgerAppendOnly: true,
  voidIsNewRow: true,
});

const FEE_USD = 31;
const ATTRIBUTION_WINDOW_DAYS = 30;
const TITLE_FALLBACK_DAYS = 7;
const VANISHED_BILL_AFTER_HOURS = 72;
const UNBILLED_CLOSE_DAYS = 14;
/** Pending review auto-bills after this many days if dealer does not dispute */
const PENDING_AUTO_APPROVE_DAYS = 7;

const MATCH_TYPES = Object.freeze({
  VIN: "vin",
  STOCK: "stock",
  MODEL: "model",
  VISIT_CONFIRMED: "visit_confirmed",
  VISIT_UNCONFIRMED: "visit_unconfirmed",
  NONE: "none",
});

/** Final $31 attribution tiers (client doc). */
const ATTRIBUTION_TIERS = Object.freeze({
  TIER_1_EXACT_VIN: "TIER_1_EXACT_VIN",
  TIER_2_SHOWROOM_VISIT_SWAP: "TIER_2_SHOWROOM_VISIT_SWAP",
  TIER_3_SHOWROOM_VISIT_MATCH: "TIER_3_SHOWROOM_VISIT_MATCH",
});

const TIER_LABELS = Object.freeze({
  TIER_1_EXACT_VIN: "Tier 1 Exact VIN",
  TIER_2_SHOWROOM_VISIT_SWAP: "Tier 2 Visit swap",
  TIER_3_SHOWROOM_VISIT_MATCH: "Tier 3 Visit match",
});

const OUTCOMES = Object.freeze({
  BILL: "bill",
  PENDING_REVIEW: "pending_review",
  NO_CHARGE: "no_charge",
});

const SOURCE_BADGES = Object.freeze({
  MARK_SOLD: "Mark Sold",
  AUTO_VIN_DROP: "Auto VIN drop",
  SWAP_ATTRIBUTED: "Swap attributed",
  SOLD_CSV: "Sold CSV",
  SMS_SOLD: "SMS SOLD",
  EMAIL_SOLD: "Email Sold",
});

/**
 * Final attribution outcomes (STEP 3 tiers):
 * Tier 1 exact VIN                         → Bill $31
 * Tier 2/3 visit + buyer confirmed         → Bill $31
 * Tier 2/3 visit, no confirmation          → Pending review
 * Model chat only (no visit / no exact VIN)→ No charge
 */
function resolveAttributionOutcome({
  matchType = MATCH_TYPES.NONE,
  buyerConfirmedPurchase = false,
  attributionTier = null,
} = {}) {
  const tier = String(attributionTier || "")
    .trim()
    .toUpperCase();
  const t = String(matchType || MATCH_TYPES.NONE)
    .trim()
    .toLowerCase();

  // Tier 1 / exact VIN (or stock)
  if (
    tier === ATTRIBUTION_TIERS.TIER_1_EXACT_VIN ||
    t === MATCH_TYPES.VIN ||
    t === MATCH_TYPES.STOCK
  ) {
    return {
      outcome: OUTCOMES.BILL,
      autoBill: true,
      paymentStatus: "invoiced",
      sourceBadge: SOURCE_BADGES.AUTO_VIN_DROP,
      attributionSource: "AUTO_VIN_DROP",
      attributionTier: ATTRIBUTION_TIERS.TIER_1_EXACT_VIN,
      tierLabel: TIER_LABELS.TIER_1_EXACT_VIN,
      reason: "TIER_1_EXACT_VIN",
    };
  }

  // Tier 2 swap / Tier 3 same-model visit
  if (
    tier === ATTRIBUTION_TIERS.TIER_2_SHOWROOM_VISIT_SWAP ||
    tier === ATTRIBUTION_TIERS.TIER_3_SHOWROOM_VISIT_MATCH ||
    t === MATCH_TYPES.VISIT_CONFIRMED ||
    t === MATCH_TYPES.VISIT_UNCONFIRMED ||
    t === "visit" ||
    t === "swap"
  ) {
    const resolvedTier =
      tier === ATTRIBUTION_TIERS.TIER_3_SHOWROOM_VISIT_MATCH
        ? ATTRIBUTION_TIERS.TIER_3_SHOWROOM_VISIT_MATCH
        : tier === ATTRIBUTION_TIERS.TIER_2_SHOWROOM_VISIT_SWAP
          ? ATTRIBUTION_TIERS.TIER_2_SHOWROOM_VISIT_SWAP
          : buyerConfirmedPurchase
            ? ATTRIBUTION_TIERS.TIER_2_SHOWROOM_VISIT_SWAP
            : ATTRIBUTION_TIERS.TIER_2_SHOWROOM_VISIT_SWAP;

    if (buyerConfirmedPurchase || t === MATCH_TYPES.VISIT_CONFIRMED) {
      return {
        outcome: OUTCOMES.BILL,
        autoBill: true,
        paymentStatus: "invoiced",
        sourceBadge: SOURCE_BADGES.SWAP_ATTRIBUTED,
        attributionSource: "SWAP_ATTRIBUTED",
        attributionTier: resolvedTier,
        tierLabel: TIER_LABELS[resolvedTier] || TIER_LABELS.TIER_2_SHOWROOM_VISIT_SWAP,
        reason: "VISIT_BUYER_CONFIRMED",
      };
    }

    return {
      outcome: OUTCOMES.PENDING_REVIEW,
      autoBill: false,
      paymentStatus: "pending_review",
      sourceBadge: SOURCE_BADGES.SWAP_ATTRIBUTED,
      attributionSource: "SWAP_ATTRIBUTED",
      attributionTier: resolvedTier,
      tierLabel: TIER_LABELS[resolvedTier] || TIER_LABELS.TIER_2_SHOWROOM_VISIT_SWAP,
      reason: "VISIT_UNCONFIRMED_PENDING_REVIEW",
      autoApproveAfterDays: PENDING_AUTO_APPROVE_DAYS,
    };
  }

  // Model chat only without visit → no charge (locked STEP 3)
  if (t === MATCH_TYPES.MODEL) {
    return {
      outcome: OUTCOMES.NO_CHARGE,
      autoBill: false,
      paymentStatus: null,
      sourceBadge: null,
      attributionSource: null,
      attributionTier: null,
      tierLabel: null,
      reason: "NO_VISIT_OR_EXACT_VIN_MATCH",
    };
  }

  return {
    outcome: OUTCOMES.NO_CHARGE,
    autoBill: false,
    paymentStatus: null,
    sourceBadge: null,
    attributionSource: null,
    attributionTier: null,
    tierLabel: null,
    reason: "NO_QUALIFIED_MATCH",
  };
}

function sourceBadgeFor(attributionSource) {
  const raw = String(attributionSource || "")
    .trim()
    .toUpperCase();
  if (raw === "AUTO_VIN_DROP") return SOURCE_BADGES.AUTO_VIN_DROP;
  if (raw === "SWAP_ATTRIBUTED") return SOURCE_BADGES.SWAP_ATTRIBUTED;
  if (raw === "MARK_SOLD") return SOURCE_BADGES.MARK_SOLD;
  if (raw === "SOLD_FILE") return SOURCE_BADGES.SOLD_CSV;
  if (raw === "MANAGER_SMS_SOLD") return SOURCE_BADGES.SMS_SOLD;
  if (raw === "EMAIL_SOLD") return SOURCE_BADGES.EMAIL_SOLD;
  return raw || "Sold";
}

module.exports = {
  STACK_RULES,
  FEE_USD,
  ATTRIBUTION_WINDOW_DAYS,
  TITLE_FALLBACK_DAYS,
  VANISHED_BILL_AFTER_HOURS,
  UNBILLED_CLOSE_DAYS,
  PENDING_AUTO_APPROVE_DAYS,
  MATCH_TYPES,
  ATTRIBUTION_TIERS,
  TIER_LABELS,
  OUTCOMES,
  SOURCE_BADGES,
  resolveAttributionOutcome,
  sourceBadgeFor,
};
