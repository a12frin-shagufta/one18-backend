/**
 * ONE18 — push newsletter signups into Brevo.
 *
 * WHY THIS EXISTS
 * subscribeNewsletter() saves the address to MongoDB, which is fine for a
 * record but useless for sending: no unsubscribe handling, no bounce
 * handling, no open tracking.
 *
 * Campaigns are sent from Brevo's marketing side, NOT from
 * /api/newsletter/admin/send. That endpoint sends down the same transactional
 * SMTP channel as "Order Confirmed" — a few spam complaints on a promo blast
 * would damage the reputation that the order receipts depend on, and
 * customers would stop getting their confirmations. Keep the two apart.
 *
 * This keeps Brevo in step automatically so nobody has to remember to export
 * a CSV before every campaign.
 *
 * ENV REQUIRED
 *   BREVO_API_KEY=<the xkeysib-... key, same one the mailer uses>
 *   BREVO_NEWSLETTER_LIST_ID=<numeric list id from Brevo → Contacts → Lists>
 *
 * Both missing = this is a no-op, so deploying before the list exists is safe.
 */

const log = (...args) => console.log("📨 [BREVO]", ...args);
const errlog = (...args) => console.log("❌ [BREVO]", ...args);

/**
 * Add (or update) a contact in the newsletter list.
 *
 * Never throws and never blocks the caller — a signup must succeed even if
 * Brevo is down. Call it without awaiting.
 */
export async function addContactToBrevo(email, attributes = {}) {
  const apiKey = process.env.BREVO_API_KEY;
  const listId = Number(process.env.BREVO_NEWSLETTER_LIST_ID);

  if (!apiKey || !listId) {
    log("BREVO_API_KEY or BREVO_NEWSLETTER_LIST_ID missing — skipping");
    return;
  }

  const clean = String(email || "").trim().toLowerCase();
  if (!clean || !clean.includes("@")) return;

  try {
    const res = await fetch("https://api.brevo.com/v3/contacts", {
      method: "POST",
      headers: {
        "api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        email: clean,
        listIds: [listId],
        attributes,
        // Someone signing up again should be re-added to the list rather than
        // rejected, but this must never resurrect a contact who unsubscribed —
        // Brevo keeps the opt-out flag separately and honours it.
        updateEnabled: true,
      }),
    });

    if (res.ok || res.status === 201 || res.status === 204) {
      log("contact synced:", clean);
      return;
    }

    const body = await res.json().catch(() => ({}));

    // Already on the list — not an error worth logging as one.
    if (body?.code === "duplicate_parameter") {
      log("already in Brevo:", clean);
      return;
    }

    errlog("Brevo rejected contact:", res.status, JSON.stringify(body));
  } catch (err) {
    errlog("request failed:", err.message);
  }
}