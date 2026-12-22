/**
 * Seed 32 Murgado Automotive Group rooftops (Inactive, no numbers, AI off).
 * Idempotent. Run: node scripts/seedMurgadoRooftops.js
 */
const Dealership = require("../src/models/Dealership");
const pool = require("../src/config/database");

const GROUP_TAG = "Murgado";
const HOURS = {
  sun: null,
  mon: { open: "09:00", close: "20:00" },
  tue: { open: "09:00", close: "20:00" },
  wed: { open: "09:00", close: "20:00" },
  thu: { open: "09:00", close: "20:00" },
  fri: { open: "09:00", close: "20:00" },
  sat: { open: "09:00", close: "20:00" },
};

const NY = "America/New_York";
const CHI = "America/Chicago";
const LA = "America/Los_Angeles";

const STORES = [
  { id: "dlr_mag_01", name: "Acura Highland Park", address: "2699 Skokie Valley Rd", city: "Highland Park", state: "IL", zipCode: "60035", timezone: CHI },
  { id: "dlr_mag_02", name: "Alfa Romeo Stuart", address: "3980 SE Federal Hwy", city: "Stuart", state: "FL", zipCode: "34997", timezone: NY },
  { id: "dlr_mag_03", name: "Audi Stuart", address: "3990 SE Federal Highway", city: "Stuart", state: "FL", zipCode: "34997", timezone: NY },
  { id: "dlr_mag_04", name: "Bentley Edison", address: "808 US Route 1", city: "Edison", state: "NJ", zipCode: "08817", timezone: NY },
  { id: "dlr_mag_05", name: "Bentley Jacksonville", address: "7137 Bentley Rd", city: "Jacksonville", state: "FL", zipCode: "32256", timezone: NY },
  { id: "dlr_mag_06", name: "BMW of Barrington", address: "1475 S Barrington Rd", city: "Barrington", state: "IL", zipCode: "60010", timezone: CHI },
  { id: "dlr_mag_07", name: "Brickell Buick & GMC", address: "665 SW 8th St", city: "Miami", state: "FL", zipCode: "33130", timezone: NY },
  { id: "dlr_mag_08", name: "Brickell Chrysler Dodge Jeep RAM", address: "701 SW 8th Street", city: "Miami", state: "FL", zipCode: "33130", timezone: NY },
  { id: "dlr_mag_09", name: "Brickell Honda", address: "690 SW 8th St", city: "Miami", state: "FL", zipCode: "33130", timezone: NY },
  { id: "dlr_mag_10", name: "Brickell Luxury Motors", address: "590 SW 8th Street", city: "Miami", state: "FL", zipCode: "33130", timezone: NY },
  { id: "dlr_mag_11", name: "Brickell Mazda", address: "618 SW 8th St", city: "Miami", state: "FL", zipCode: "33130", timezone: NY },
  { id: "dlr_mag_12", name: "Ferrari of Central New Jersey", address: "816 Route 1 North", city: "Edison", state: "NJ", zipCode: "08817", timezone: NY },
  { id: "dlr_mag_13", name: "Honda Downtown Chicago", address: "1111 North Clark Street", city: "Chicago", state: "IL", zipCode: "60610", timezone: CHI },
  { id: "dlr_mag_14", name: "Honda Libertyville", address: "1111 S Milwaukee Ave", city: "Libertyville", state: "IL", zipCode: "60048", timezone: CHI },
  { id: "dlr_mag_15", name: "INFINITI Stuart", address: "3970 SE Federal Hwy", city: "Stuart", state: "FL", zipCode: "34997", timezone: NY },
  { id: "dlr_mag_16", name: "Maserati Jacksonville", address: "7137 Bentley Rd", city: "Jacksonville", state: "FL", zipCode: "32256", timezone: NY },
  { id: "dlr_mag_17", name: "Maserati of Central New Jersey", address: "808 US Route 1", city: "Edison", state: "NJ", zipCode: "08817", timezone: NY },
  { id: "dlr_mag_18", name: "Maserati Stuart", address: "3980 SE Federal Hwy", city: "Stuart", state: "FL", zipCode: "34997", timezone: NY },
  { id: "dlr_mag_19", name: "Mercedes-Benz of Barrington", address: "1475 S Barrington Rd", city: "Barrington", state: "IL", zipCode: "60010", timezone: CHI },
  { id: "dlr_mag_20", name: "Mercedes-Benz of Foothill Ranch", address: "81 Auto Center Dr", city: "Foothill Ranch", state: "CA", zipCode: "92610", timezone: LA },
  { id: "dlr_mag_21", name: "Mercedes-Benz of Laguna Niguel", address: "1 Star Dr", city: "Laguna Niguel", state: "CA", zipCode: "92677", timezone: LA },
  { id: "dlr_mag_22", name: "Mercedes-Benz of Midlothian", address: "12200 Midlothian Turnpike", city: "Midlothian", state: "VA", zipCode: "23113", timezone: NY },
  { id: "dlr_mag_23", name: "Mercedes-Benz of Richmond", address: "8225 W Broad Street", city: "Henrico", state: "VA", zipCode: "23294", timezone: NY },
  { id: "dlr_mag_24", name: "Motor Werks Cadillac", address: "18 E Dundee Rd", city: "Barrington", state: "IL", zipCode: "60010", timezone: CHI },
  { id: "dlr_mag_25", name: "Motor Werks Honda", address: "1475 S Barrington Rd", city: "Barrington", state: "IL", zipCode: "60010", timezone: CHI },
  { id: "dlr_mag_26", name: "Motor Werks INFINITI", address: "1475 S Barrington Rd", city: "Barrington", state: "IL", zipCode: "60010", timezone: CHI },
  { id: "dlr_mag_27", name: "Murgado Ford of Chicago", address: "2501 N Elston Ave", city: "Chicago", state: "IL", zipCode: "60647", timezone: CHI },
  { id: "dlr_mag_28", name: "Murgado Lincoln of Chicago", address: "2501 N Elston Ave", city: "Chicago", state: "IL", zipCode: "60647", timezone: CHI },
  { id: "dlr_mag_29", name: "Ocean Cadillac", address: "17800 Ipco Rd", city: "Miami", state: "FL", zipCode: "33162", timezone: NY },
  { id: "dlr_mag_30", name: "Porsche Barrington", address: "1475 S Barrington Rd", city: "Barrington", state: "IL", zipCode: "60010", timezone: CHI },
  { id: "dlr_mag_31", name: "Toyota of Downtown Chicago", address: "1561 N Fremont St", city: "Chicago", state: "IL", zipCode: "60642", timezone: CHI },
  { id: "dlr_mag_32", name: "Volkswagen Downtown Chicago", address: "1111 North Clark Street", city: "Chicago", state: "IL", zipCode: "60610", timezone: CHI },
];

async function upsertStore(store) {
  const existing = (await Dealership.findById(store.id)) || (await Dealership.findByName(store.name));
  const dealer =
    existing ||
    (await Dealership.create({
      id: store.id,
      name: store.name,
      address: store.address,
      city: store.city,
      state: store.state,
      zipCode: store.zipCode,
      timezone: store.timezone,
      status: "Inactive",
      groupTag: GROUP_TAG,
    }));

  await pool.query(
    `UPDATE dealerships
     SET name = ?,
         address = ?,
         city = ?,
         state = ?,
         zip_code = ?,
         phone = NULL,
         timezone = ?,
         status = 'Inactive',
         group_tag = ?,
         legal_name = ?,
         sms_provider = NULL,
         sms_account_sid = NULL,
         sms_auth_token = NULL,
         sms_phone_number = NULL,
         sms_status = NULL,
         sms_manager_mobile = NULL,
         senior_closer_mobile = NULL,
         sales_alert_phones = NULL,
         voice_staff_ring_phones = NULL,
         voice_bdc_phones = NULL,
         voice_answer_mode = 'after_hours',
         voice_hours_json = ?,
         voice_test_mode = 0,
         voice_test_transfer_phone = NULL,
         email_ai_enabled = 0,
         archived_at = NULL
     WHERE id = ?`,
    [
      store.name,
      store.address,
      store.city,
      store.state,
      store.zipCode,
      store.timezone,
      GROUP_TAG,
      store.name,
      JSON.stringify(HOURS),
      dealer.id,
    ]
  );
  return dealer.id;
}

async function main() {
  if (STORES.length !== 32) {
    throw new Error(`Expected 32 rooftops, found ${STORES.length}`);
  }
  const ids = [];
  for (const store of STORES) {
    ids.push(await upsertStore(store));
  }

  const [rows] = await pool.query(
    `SELECT COUNT(*) AS total,
            SUM(status = 'Inactive') AS inactive,
            SUM(group_tag = ?) AS tagged,
            SUM(sms_phone_number IS NULL) AS no_phone,
            SUM(email_ai_enabled = 0) AS ai_off
     FROM dealerships
     WHERE group_tag = ? AND archived_at IS NULL`,
    [GROUP_TAG, GROUP_TAG]
  );
  const listed = await Dealership.list({
    groupTag: GROUP_TAG,
    status: "Inactive",
    page: 1,
    limit: 100,
  });
  console.log(
    JSON.stringify(
      {
        seeded: ids.length,
        db: rows[0],
        superAdmin: listed.pagination.total,
        timezones: [...new Set(STORES.map((s) => s.timezone))],
      },
      null,
      2
    )
  );
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
