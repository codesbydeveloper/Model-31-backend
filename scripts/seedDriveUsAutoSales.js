/**
 * Create Drive Us Auto Sales (Demo) and move the Twilio test number onto it.
 * Idempotent. Run: node scripts/seedDriveUsAutoSales.js
 */
const Dealership = require("../src/models/Dealership");
const pool = require("../src/config/database");
const { normalizePhone } = require("../src/utils/smsPhone");

const DEALER_ID = "dlr_driveus";
const NAME = "Drive Us Auto Sales";
const TEST_PHONE = "+18149923505";
const RING_PHONE = "+17869535393";
const HOURS = {
  sun: null,
  mon: { open: "10:00", close: "19:00" },
  tue: { open: "10:00", close: "19:00" },
  wed: { open: "10:00", close: "19:00" },
  thu: { open: "10:00", close: "19:00" },
  fri: { open: "10:00", close: "19:00" },
  sat: { open: "10:00", close: "19:00" },
};

function phoneVariants(phone) {
  const normalized = normalizePhone(phone);
  const digits = String(normalized || phone || "").replace(/\D/g, "");
  const last10 = digits.slice(-10);
  return [...new Set([normalized, phone, `+${digits}`, digits, last10].filter(Boolean))];
}

async function findByPhone(phone) {
  const variants = phoneVariants(phone);
  const [rows] = await pool.query(
    `SELECT id, name, sms_provider, sms_account_sid, sms_auth_token, sms_phone_number, sms_status, sms_profile_id
     FROM dealerships
     WHERE sms_phone_number IN (${variants.map(() => "?").join(",")})
     LIMIT 1`,
    variants
  );
  return rows[0] || null;
}

async function main() {
  const existing = (await Dealership.findByName(NAME)) || (await Dealership.findById(DEALER_ID));
  const dealer =
    existing ||
    (await Dealership.create({
      id: DEALER_ID,
      name: NAME,
      address: "3330 NW 36th St",
      city: "Miami",
      state: "FL",
      zipCode: "33142",
      phone: RING_PHONE,
      timezone: "America/New_York",
      status: "Demo",
    }));

  const holder = await findByPhone(TEST_PHONE);
  let smsProvider = null;
  let smsSid = null;
  let smsToken = null;
  let smsProfile = null;
  let smsStatus = null;

  if (holder && holder.id !== dealer.id) {
    smsProvider = holder.sms_provider;
    smsSid = holder.sms_account_sid;
    smsToken = holder.sms_auth_token;
    smsProfile = holder.sms_profile_id;
    smsStatus = holder.sms_status;
    await pool.query(
      `UPDATE dealerships
       SET sms_phone_number = NULL
       WHERE id = ?`,
      [holder.id]
    );
    console.log(`Moved ${TEST_PHONE} off ${holder.name} (${holder.id}).`);
  } else if (holder && holder.id === dealer.id) {
    smsProvider = holder.sms_provider;
    smsSid = holder.sms_account_sid;
    smsToken = holder.sms_auth_token;
    smsProfile = holder.sms_profile_id;
    smsStatus = holder.sms_status;
  }

  const ringJson = JSON.stringify([RING_PHONE]);
  const alertJson = JSON.stringify([RING_PHONE]);

  await pool.query(
    `UPDATE dealerships
     SET name = ?,
         address = ?,
         city = ?,
         state = ?,
         zip_code = ?,
         phone = ?,
         timezone = ?,
         status = 'Demo',
         legal_name = ?,
         sms_phone_number = ?,
         sms_provider = COALESCE(?, sms_provider),
         sms_account_sid = COALESCE(?, sms_account_sid),
         sms_auth_token = COALESCE(?, sms_auth_token),
         sms_profile_id = COALESCE(?, sms_profile_id),
         sms_status = COALESCE(?, sms_status),
         sms_manager_mobile = ?,
         senior_closer_mobile = ?,
         sales_alert_phones = ?,
         voice_staff_ring_phones = ?,
         voice_bdc_phones = ?,
         voice_answer_mode = 'after_hours',
         voice_hours_json = ?,
         voice_ring_seconds = 25,
         voice_transfer_seconds = 15,
         voice_transfer_target = 'senior_closer',
         voice_test_mode = 1,
         voice_test_transfer_phone = NULL
     WHERE id = ?`,
    [
      NAME,
      "3330 NW 36th St",
      "Miami",
      "FL",
      "33142",
      RING_PHONE,
      "America/New_York",
      NAME,
      TEST_PHONE,
      smsProvider,
      smsSid,
      smsToken,
      smsProfile,
      smsStatus,
      RING_PHONE,
      RING_PHONE,
      alertJson,
      ringJson,
      ringJson,
      JSON.stringify(HOURS),
      dealer.id,
    ]
  );

  const [rows] = await pool.query(
    `SELECT id, name, status, address, city, state, zip_code, phone, timezone, legal_name,
            sms_provider, sms_phone_number, sms_status, sms_manager_mobile, senior_closer_mobile,
            sales_alert_phones, voice_staff_ring_phones, voice_bdc_phones, voice_answer_mode,
            voice_hours_json, voice_test_mode, voice_test_transfer_phone,
            sms_auth_token IS NOT NULL AS has_token
     FROM dealerships
     WHERE id = ?`,
    [dealer.id]
  );
  const [owners] = await pool.query(
    `SELECT id, name, sms_phone_number FROM dealerships WHERE sms_phone_number = ?`,
    [TEST_PHONE]
  );
  console.log(JSON.stringify({ dealer: rows[0], testNumberOwners: owners }, null, 2));
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
