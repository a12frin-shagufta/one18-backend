/**
 * ONE18 — Meta Conversions API (server-side Purchase).
 *
 * WHY THIS EXISTS
 * The browser fires Purchase on /payment-success. PayNow customers often never
 * get there: they scan the QR, pay in their banking app, and close the tab.
 * Stripe still tells us the money landed (checkout.session.async_payment_succeeded),
 * so the server knows about a sale the browser never reported.
 *
 * This sends that Purchase to Meta directly, so the ad account sees the sale
 * whether or not the customer came back.
 *
 * DEDUPLICATION
 * Meta collapses two reports of the same sale when event_name AND event_id
 * match. We use "o18-<orderNumber without #>". The browser MUST send the same
 * string as its eventID, or every PayNow-and-returned sale is counted twice.
 * See the note at the bottom of this file.
 *
 * ONCE PER ORDER
 * claimPurchaseSend() flips a field on the order atomically, so even if the
 * webhook and /verify both run, only one of them actually sends.
 *
 * ENV REQUIRED
 *   META_PIXEL_ID=912722439860452
 *   META_CAPI_TOKEN=<generated in Events Manager, never commit this>
 *   META_TEST_EVENT_CODE=<optional, only while testing>
 */

import crypto from "crypto";
import Order from "../models/Order.js";

const GRAPH_VERSION = "v21.0";

const log = (...args) => console.log("📈 [META-CAPI]", ...args);
const errlog = (...args) => console.log("❌ [META-CAPI]", ...args);

/* ------------------------------------------------------------------ */
/* Hashing — Meta requires SHA256 of normalised values                 */
/* ------------------------------------------------------------------ */

const sha256 = (value) =>
  crypto.createHash("sha256").update(String(value)).digest("hex");

const hashEmail = (email) => {
  if (!email) return null;
  const clean = String(email).trim().toLowerCase();
  return clean ? sha256(clean) : null;
};

/**
 * Meta wants digits only, including country code, no plus sign.
 * Singapore numbers arrive as "+65 1234 5667" or "91111712" depending on
 * where they were entered, so an 8-digit local number gets 65 prefixed.
 */
const hashPhone = (phone) => {
  if (!phone) return null;
  let digits = String(phone).replace(/\D/g, "");
  if (!digits) return null;
  if (digits.length === 8) digits = "65" + digits;
  return sha256(digits);
};

const hashName = (name) => {
  if (!name) return null;
  const clean = String(name).trim().toLowerCase();
  return clean ? sha256(clean) : null;
};

/* ------------------------------------------------------------------ */
/* Exactly-once guard                                                  */
/* ------------------------------------------------------------------ */

/**
 * Atomically claims the right to send this order's Purchase.
 * Returns the order if we won the claim, null if someone already sent it.
 */
async function claimPurchaseSend(orderId) {
  return Order.findOneAndUpdate(
    { _id: orderId, metaPurchaseSentAt: { $exists: false } },
    { $set: { metaPurchaseSentAt: new Date() } },
    { new: true },
  );
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

export async function sendPurchaseToMeta(orderId) {
  const pixelId = process.env.META_PIXEL_ID;
  const token = process.env.META_CAPI_TOKEN;

  if (!pixelId || !token) {
    log("META_PIXEL_ID or META_CAPI_TOKEN missing — skipping");
    return;
  }

  let order;
  try {
    order = await claimPurchaseSend(orderId);
  } catch (err) {
    errlog("claim failed:", err.message);
    return;
  }

  if (!order) {
    log("Purchase already sent for this order — skipping");
    return;
  }

  const value = Number(order.paidAmount ?? order.totalAmount ?? 0);
  if (!value || value <= 0) {
    log("Order has no value — skipping");
    return;
  }

  // Must match what the browser sends as eventID.
  const eventId = "o18-" + String(order.orderNumber || order._id).replace(/^#/, "");

  const items = Array.isArray(order.items) ? order.items : [];
  const contents = items
    .map((i) => ({
      id: String(i.productId || i._id || i.id || i.name || "").trim(),
      quantity: Number(i.qty) || 1,
      item_price: Number(i.price) || 0,
    }))
    .filter((c) => c.id);

  const userData = {
    em: hashEmail(order?.customer?.email),
    ph: hashPhone(order?.customer?.phone),
    fn: hashName(order?.customer?.firstName),
    ln: hashName(order?.customer?.lastName),
    country: sha256("sg"),
  };

  // Meta rejects null values — send only what we actually have.
  Object.keys(userData).forEach((k) => {
    if (!userData[k]) delete userData[k];
  });

  const payload = {
    data: [
      {
        event_name: "Purchase",
        event_time: Math.floor(
          (order.paidAt ? new Date(order.paidAt).getTime() : Date.now()) / 1000,
        ),
        event_id: eventId,
        action_source: "website",
        event_source_url: `${process.env.CLIENT_URL || ""}/payment-success`,
        user_data: userData,
        custom_data: {
          currency: "SGD",
          value,
          content_type: "product",
          contents,
          content_ids: contents.map((c) => c.id),
          num_items: contents.reduce((n, c) => n + c.quantity, 0) || items.length,
          order_id: String(order.orderNumber || order._id),
        },
      },
    ],
  };

  if (process.env.META_TEST_EVENT_CODE) {
    payload.test_event_code = process.env.META_TEST_EVENT_CODE;
  }

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${pixelId}/events?access_token=${encodeURIComponent(
    token,
  )}`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const body = await res.json().catch(() => ({}));

    if (!res.ok) {
      errlog("Meta rejected the event:", res.status, JSON.stringify(body));
      // Clear the flag so a retry is possible later.
      await Order.updateOne(
        { _id: orderId },
        { $unset: { metaPurchaseSentAt: "" } },
      ).catch(() => {});
      return;
    }

    log(
      "✅ Purchase sent:",
      order.orderNumber,
      "SGD",
      value,
      "events_received:",
      body?.events_received,
    );
  } catch (err) {
    errlog("Request failed:", err.message);
    await Order.updateOne(
      { _id: orderId },
      { $unset: { metaPurchaseSentAt: "" } },
    ).catch(() => {});
  }
}

/* ==================================================================
   BEFORE THIS GOES LIVE — CHECK THE BROWSER'S eventID

   The React site already fires a browser Purchase on /payment-success.
   For Meta to treat the two as one sale, the browser's eventID must be
   exactly:

       o18-0328        (order number, no "#")

   Find the fbq("track", "Purchase", ...) call in the frontend and make
   sure it passes { eventID: "o18-" + orderNumber.replace("#","") }.

   If the browser sends no eventID at all, Meta CANNOT dedupe, and every
   sale where the customer did come back will be counted twice. That is
   worse than not having the Conversions API at all, because the numbers
   you show the client would be inflated.
================================================================== */