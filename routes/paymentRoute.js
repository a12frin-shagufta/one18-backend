import express from "express";
import Stripe from "stripe";
import Order from "../models/Order.js";
import { sendEmail } from "../utils/sendEmail.js";
import multer from "multer";
import { uploadPaymentProof } from "../controllers/paymentProofController.js";
import { buildOrderDetailsHTML } from "../utils/emailTemplates.js";
import { exportPaymentReport } from "../controllers/paymentReportController.js";
import adminAuth from "../middleware/adminAuth.js";
import Counter from "../models/Counter.js";
import { sendPurchaseToMeta } from "../utils/metaCapi.js";

import moment from "moment-timezone";
import { calculateDeliveryFee } from "./deliveryRoutes.js";
const router = express.Router();
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);





async function getNextOrderNumber() {
  const counter = await Counter.findOneAndUpdate(
    { name: "order" },
    { $inc: { seq: 1 } },
    { new: true, upsert: true },
  );

  return "#" + String(counter.seq).padStart(4, "0");
}

// ✅ Logs
const log = (...args) => console.log("💳 [PAYMENT]", ...args);
const errlog = (...args) => console.log("❌ [PAYMENT]", ...args);

/* ==============================
   CREATE STRIPE CHECKOUT SESSION
================================ */
router.post("/create-checkout-session", async (req, res) => {
  log("✅ create-checkout-session HIT");

  try {
    const { items, deliveryFee: clientDeliveryFee, orderPayload } = req.body;

    log("Items length:", items?.length);

    /* ==================================================================
       LEAD TIME GUARD
       ------------------------------------------------------------------
       ⚠️ Why this lives here and not in controllers/orderController.js:
       createOrder() has the full rule set (lead times, preorder checks,
       phone and postal validation) but it is only wired to POST /api/orders.
       Every real order goes through THIS route instead, which wrote straight
       to the database with Order.create() — so none of those rules have ever
       run on a live order.

       The only thing stopping a same-day order was the date picker in the
       browser, and fulfillmentData is kept in localStorage indefinitely. A
       customer who picked a date days ago, left the tab, and came back to pay
       on that date sent it through unchecked. That is how order #0257 was
       placed on 24 Oct for delivery on 24 Oct.

       ORDER_LEAD_TIME_DAYS keeps this in step with the picker without a
       deploy — change it in .env and restart.
    ================================================================== */
    const SG_TZ = "Asia/Singapore";
    const LEAD_TIME_DAYS = Number(process.env.ORDER_LEAD_TIME_DAYS ?? 3);

    const fDate = orderPayload?.fulfillmentDate;
    const fTime = orderPayload?.fulfillmentTime;

    if (!fDate || !fTime) {
      return res.status(400).json({
        message: "Please choose a collection or delivery date and time.",
      });
    }

    const selectedSG = moment.tz(
      `${fDate} ${fTime}`,
      "YYYY-MM-DD HH:mm",
      SG_TZ,
    );

    if (!selectedSG.isValid()) {
      return res.status(400).json({
        message: "That date and time didn't look right. Please choose again.",
      });
    }

    const earliestSG = moment()
      .tz(SG_TZ)
      .add(LEAD_TIME_DAYS, "days")
      .startOf("day");

    if (selectedSG.isBefore(earliestSG)) {
      errlog(
        "LEAD TIME TOO SHORT — refusing order.",
        "requested:", `${fDate} ${fTime}`,
        "earliest:", earliestSG.format("YYYY-MM-DD"),
      );

      return res.status(400).json({
        message: `We need at least ${LEAD_TIME_DAYS} days to prepare your order. The earliest available date is ${earliestSG.format(
          "D MMM YYYY",
        )} — please pick a new date and try again.`,
      });
    }
    log("Delivery Fee (from browser):", clientDeliveryFee);
    log("Customer Email:", orderPayload?.customer?.email);
    log("Fulfillment Type:", orderPayload?.fulfillmentType);

    /* ==================================================================
       RECOMPUTE THE MONEY ON THE SERVER
       ------------------------------------------------------------------
       The browser calculates the delivery fee once, when the customer
       enters their postcode, and stores it. If they then keep adding
       items, that stored fee never updates — so a $105 order kept the
       $6.99 fee it was quoted at $45, instead of qualifying for free
       delivery over $60.

       Everything below is derived from the items actually being charged,
       so the fee is always right and can't be tampered with either.
    ================================================================== */
    const itemsSubtotal = (items || []).reduce((sum, i) => {
      const line = (Number(i.price) || 0) * (Number(i.qty) || 0);
      const wording = (Number(i.cakeMessageFee) || 0) * (Number(i.qty) || 0);
      return sum + line + wording;
    }, 0);

    const isDelivery = orderPayload?.fulfillmentType === "delivery";
    const feeResult = calculateDeliveryFee(itemsSubtotal);

    // Minimum order applies to delivery only — pickup has no minimum.
    if (isDelivery && !feeResult.eligible) {
      return res.status(400).json({ message: feeResult.reason });
    }

    const deliveryFee = isDelivery ? feeResult.deliveryFee : 0;
    const totalAmount = itemsSubtotal + deliveryFee;

    if (Number(clientDeliveryFee || 0) !== deliveryFee) {
      log(
        "⚠️ Delivery fee corrected — browser said",
        clientDeliveryFee,
        "server says",
        deliveryFee,
        "for subtotal",
        itemsSubtotal.toFixed(2),
      );
    }

    // ✅ 1) Save order in DB first (pending), using the SERVER's figures
    const orderNumber = await getNextOrderNumber();

    const savedOrder = await Order.create({
      ...orderPayload,
      subtotal: itemsSubtotal,
      deliveryFee,
      totalAmount,
      orderNumber,
      status: "pending",
      paymentStatus: "pending",
    });

    log("✅ Order saved:", savedOrder._id.toString());

    // ✅ Convert cart items into Stripe line items
 // ✅ Convert cart items into Stripe line items
const line_items = [];

(items || []).forEach((item, idx) => {
  log(`Line item ${idx + 1}:`, item?.name, "x", item?.qty);

  // Base product price
  line_items.push({
    price_data: {
      currency: "sgd",
      product_data: { name: item.name },
      unit_amount: Math.round(item.price * 100),
    },
    quantity: item.qty,
  });

  // ✅ Cake wording fee ($5 per item)
  if (item.cakeMessageFee && item.cakeMessageFee > 0) {
    line_items.push({
      price_data: {
        currency: "sgd",
        product_data: { name: `Cake Wording: "${item.cakeMessage || 'Custom'}"` },
        unit_amount: Math.round(item.cakeMessageFee * 100),
      },
      quantity: item.qty,
    });
  }

  // ❌ REMOVED: a separate line item per paid add-on.
  //
  // item.price is built on the frontend as (basePrice + addOnsTotal), so the
  // add-ons are ALREADY inside the unit_amount above. Charging them again here
  // double-billed every paid extra — e.g. a $38 bundle + $35 drink was stored
  // as $73 and then charged $73 + $35 = $108.
  //
  // Add-ons are still shown to the customer: they're listed in the product
  // description below, on the order confirmation email, and on the receipt.
  if (item.addOns && item.addOns.length > 0) {
    const names = item.addOns
      .map((a) => `${a.label}${a.quantity > 1 ? ` x${a.quantity}` : ""}`)
      .join(", ");
    const last = line_items[line_items.length - 1];
    if (last?.price_data?.product_data) {
      last.price_data.product_data.description = `Includes: ${names}`;
    }
  }
});


    if (deliveryFee > 0) {
      log("Adding delivery fee line item...");
      line_items.push({
        price_data: {
          currency: "sgd",
          product_data: { name: "Delivery Fee" },
          unit_amount: Math.round(deliveryFee * 100),
        },
        quantity: 1,
      });
    }

    /* ==================================================================
       PRICE GUARD  —  must run AFTER every line item is pushed
       ------------------------------------------------------------------
       ⚠️ ORDERING MATTERS. This block previously sat ABOVE the delivery-fee
       line item, so on every DELIVERY order it compared an item-only Stripe
       total against a total that included delivery, and blocked the order.
       Pickup orders (deliveryFee = 0) were unaffected, which is why it took
       a customer complaint to surface. Keep this check last.
    ================================================================== */
    const stripeTotal = line_items.reduce(
      (sum, li) => sum + li.price_data.unit_amount * li.quantity,
      0,
    );
    // Compare against the server's own total. Both sides are now computed
    // here, so this is a sanity check on line-item construction rather than
    // a trust check on the browser.
    const expectedTotal = Math.round(totalAmount * 100);

    // 1-cent tolerance so floating-point rounding can never block a checkout
    if (expectedTotal > 0 && Math.abs(stripeTotal - expectedTotal) > 1) {
      errlog(
        "PRICE MISMATCH — refusing to charge.",
        "stripe:", stripeTotal / 100,
        "expected:", expectedTotal / 100,
        "deliveryFee:", deliveryFee,
        "order:", orderNumber,
      );

      await Order.findByIdAndDelete(savedOrder._id).catch(() => {});

      return res.status(400).json({
        message:
          "We couldn't confirm the total for this order. Please refresh your cart and try again, or contact us and we'll take the order directly.",
      });
    }

    // ✅ 2) Create Stripe session
    log("Creating Stripe session...");
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card", "paynow"],

      mode: "payment",
      line_items,
      success_url: `${process.env.CLIENT_URL}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
           cancel_url: `${process.env.CLIENT_URL}/checkout?cancelled=1`,
      metadata: {
        orderId: savedOrder._id.toString(),
      },
    });
    savedOrder.stripeSessionId = session.id;
    await savedOrder.save();

    log("✅ Stripe session created:", session.id);
    log("✅ Stripe checkout url:", session.url);

    return res.json({ url: session.url });
  } catch (err) {
    errlog("create-checkout-session ERROR:", err.message);
    errlog(err);

    return res.status(500).json({
      message: err.message || "Failed to create Stripe session",
    });
  }
});

/* ==============================
   VERIFY PAYMENT + SEND EMAIL
   ✅ Email runs in background
================================ */
router.post("/verify", async (req, res) => {
  log("✅ verify HIT");

  try {
    const { sessionId } = req.body;

    log("sessionId received:", sessionId);

    if (!sessionId) {
      errlog("sessionId missing in request");
      return res.status(400).json({ message: "sessionId is required" });
    }

    log("Fetching Stripe session...");
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    log("Stripe session found:", !!session);
    log("Stripe payment_status:", session?.payment_status);
    log("Stripe metadata:", session?.metadata);

    if (!session || session.payment_status !== "paid") {
      errlog("Payment not completed");
      return res.status(400).json({ message: "Payment not completed" });
    }

    const orderId = session.metadata?.orderId;
    log("OrderId from metadata:", orderId);

    if (!orderId) {
      errlog("Order ID missing in Stripe metadata");
      return res.status(400).json({ message: "Order ID missing in session" });
    }

    log("Updating order paymentStatus => paid...");
    const order = await Order.findById(orderId);

if (!order) {
  return res.status(404).json({ message: "Order not found" });
}

// ✅ already paid → stop
if (order.paymentStatus === "paid") {
  return res.json({
    success: true,
    message: "Already verified ✅",
    alreadyVerified: true, // ✅ client uses this to skip a duplicate Purchase
    orderNumber: order.orderNumber,
    amount: order.paidAmount ?? order.totalAmount,
    currency: "SGD",
  });
}

order.paymentStatus = "paid";
order.paymentMethod = "stripe";
order.transactionId = session.payment_intent || session.id;
order.creditedAccount = "Stripe";
order.paidAmount = session.amount_total / 100;
order.paidAt = new Date();

await order.save();
    sendPurchaseToMeta(order._id).catch(() => {});

    log("Order found + updated:", !!order);
    log("Order customer email:", order?.customer?.email);

    // ✅ Send response immediately (avoid 504 timeout)
    res.json({
      success: true,
      message: "Payment verified ✅ (email sending in background)",
      // ✅ so the client can report a real Purchase value, and dedupe on
      // orderNumber instead of firing again on every refresh
      alreadyVerified: false,
      orderNumber: order.orderNumber,
      amount: order.paidAmount,
      currency: "SGD",
    });

    // ✅ EMAIL (BACKGROUND - NO AWAIT)
    // ✅ EMAIL (BACKGROUND - NO AWAIT)
    if (order?.customer?.email) {
      log("Preparing customer email (background)...");

      sendEmail({
        to: order.customer.email,
        subject: `Order Confirmed ✅ | ONE18 Bakery`,
        html: buildOrderDetailsHTML(order),
      })
        .then((emailRes) => {
          log("✅ Customer Email SENT successfully!");
          log("Customer email messageId:", emailRes?.messageId || "N/A");
        })
        .catch((emailErr) => {
          errlog("❌ Customer Email FAILED:", emailErr.message);
        });
    } else {
      log("⚠️ No customer email found — skipping customer email");
    }

    // ✅ ADMIN EMAIL ALERT (BACKGROUND)
    const ADMIN_EMAIL =
      process.env.ADMIN_ORDER_EMAIL || process.env.MAIL_FROM_EMAIL;

    if (ADMIN_EMAIL) {
      log("Preparing admin order alert email (background)...");

      sendEmail({
        to: ADMIN_EMAIL,
        subject: `🚨 New Order Received | ONE18 Bakery`,
        html: buildOrderDetailsHTML(order),
      })
        .then(() => log("✅ Admin Email SENT"))
        .catch((e) => errlog("❌ Admin Email FAILED:", e.message));
    } else {
      log("⚠️ ADMIN_ORDER_EMAIL missing — skipping admin alert email");
    }
  } catch (err) {
    errlog("verify ERROR:", err.message);
    errlog(err);

    return res.status(500).json({
      message: err.message || "Payment verification failed",
    });
  }
});

const upload = multer({
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
});

router.post("/upload-proof", upload.single("proof"), uploadPaymentProof);

/* ==============================
   ADMIN ACCEPT PAYNOW PAYMENT
================================ */
router.put("/paynow/:id/accept", async (req, res) => {
  try {
    const existing = await Order.findById(req.params.id);

    if (!existing) {
      return res.status(404).json({ message: "Order not found" });
    }

    const order = await Order.findByIdAndUpdate(
      req.params.id,
      {
        paymentStatus: "paid",
        paymentMethod: "paynow",
        creditedAccount: "PayNow",
        paidAmount: existing.totalAmount,
        paidAt: new Date(),
      },
      { new: true },
    );

    if (order.customer?.email) {
      sendEmail({
        to: order.customer.email,
        subject: "Payment Confirmed ✅ | ONE18 Bakery",
        html: buildOrderDetailsHTML(order),
      });
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

/* ==============================
   ADMIN REJECT PAYNOW PAYMENT
================================ */
router.put("/paynow/:id/reject", async (req, res) => {
  try {
    const order = await Order.findByIdAndUpdate(
      req.params.id,
      { paymentStatus: "rejected" },
      { new: true },
    );

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    // EMAIL CUSTOMER
    if (order.customer?.email) {
      sendEmail({
        to: order.customer.email,
        subject: "Payment Rejected ❌ | ONE18 Bakery",
        html: buildOrderDetailsHTML(order),
      });
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.get("/payment-report", adminAuth, exportPaymentReport);


// ADMIN — mark stripe order paid manually
router.put("/admin/mark-paid/:id", adminAuth, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    // already paid guard
    if (order.paymentStatus === "paid") {
      return res.json({ success: true, message: "Already paid" });
    }

    order.paymentStatus = "paid";
    order.paidAt = new Date();
    order.creditedAccount = "Stripe (Manual)";
    order.paidAmount = order.totalAmount;

    await order.save();

    // ✅ send customer email
    if (order.customer?.email) {
      sendEmail({
        to: order.customer.email,
        subject: "Payment Confirmed ✅ | ONE18 Bakery",
        html: buildOrderDetailsHTML(order),
      }).catch(console.error);
    }

    res.json({ success: true });

  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==============================
// ADMIN REFUND — STRIPE SAFE
// ==============================
router.post("/refund/:id", adminAuth, async (req, res) => {
  try {
    const { amount, reason } = req.body; 
    // amount optional → partial refund ready

    const order = await Order.findById(req.params.id);

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    // ✅ safety checks
    if (order.paymentMethod !== "stripe") {
      return res.status(400).json({
        message: "Only Stripe payments can be auto-refunded",
      });
    }

    if (order.paymentStatus !== "paid") {
      return res.status(400).json({
        message: "Order is not paid — cannot refund",
      });
    }

    if (order.paymentStatus === "refunded") {
      return res.status(400).json({
        message: "Already refunded",
      });
    }

    if (!order.transactionId) {
      return res.status(400).json({
        message: "Missing Stripe payment reference",
      });
    }

    // ✅ amount logic (supports partial refund)
    const refundAmountCents = amount
      ? Math.round(amount * 100)
      : undefined;

   const refund = await stripe.refunds.create(
  {
    payment_intent: order.transactionId,
    ...(refundAmountCents && { amount: refundAmountCents }),
  },
  {
    idempotencyKey: `refund_${order._id}`
  }
);

    // ✅ update DB
    order.paymentStatus = "refunded";
    order.status = "cancelled";

    order.refund = {
      refundId: refund.id,
      amount: (refund.amount || 0) / 100,
      refundedAt: new Date(),
      reason: reason || "Admin refund",
    };

    await order.save();

    // ✅ send customer email
    if (order.customer?.email) {
      sendEmail({
        to: order.customer.email,
        subject: `Refund Processed — Order ${order.orderNumber}`,
        html: `
          <h2>Refund Processed</h2>
          <p>Your refund has been completed.</p>
          <p><b>Order:</b> ${order.orderNumber}</p>
          <p><b>Amount:</b> SGD ${(refund.amount/100).toFixed(2)}</p>
          <p>The amount will appear back in your account shortly.</p>
        `,
      }).catch(console.error);
    }

    res.json({
      success: true,
      refundId: refund.id,
    });

  } catch (err) {
    console.error("REFUND ERROR:", err);
    res.status(500).json({
      message: err.message || "Refund failed",
    });
  }
});

/* ==============================
   STRIPE WEBHOOK
================================ */
router.post("/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  const sig = req.headers["stripe-signature"];
  let event;

  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    errlog("Webhook signature failed:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  /* ==================================================================
     WHICH EVENTS MARK AN ORDER PAID
     ------------------------------------------------------------------
     Cards settle immediately: checkout.session.completed arrives with
     payment_status "paid".

     PayNow does NOT. It's an asynchronous method — the customer scans the
     QR and the bank transfer clears seconds to minutes later. Stripe sends
     checkout.session.completed straight away with payment_status "unpaid",
     then checkout.session.async_payment_succeeded once the money lands.

     Listening only for "completed" meant PayNow orders sat on "pending"
     forever even though the customer had paid, and no confirmation email
     was ever sent. Both events are handled now, and the payment_status
     check below stops an unpaid session being marked paid.
  ================================================================== */
  const PAID_EVENTS = [
    "checkout.session.completed",
    "checkout.session.async_payment_succeeded",
  ];

  if (PAID_EVENTS.includes(event.type)) {
    const session = event.data.object;

    // A PayNow "completed" event arrives before the funds clear. Ignore it
    // and wait for async_payment_succeeded.
    if (session.payment_status !== "paid") {
      log(
        `Session ${session.id} is "${session.payment_status}" — waiting for payment to clear`,
      );
      return res.json({ received: true });
    }
    const orderId = session.metadata?.orderId;

    log("Webhook received for orderId:", orderId);

    try {
      const order = await Order.findById(orderId);

      if (!order) return res.status(404).json({ message: "Order not found" });

      // Already paid — skip
      if (order.paymentStatus === "paid") {
        log("Already paid, skipping...");
        return res.json({ received: true });
      }

      // ✅ Update order
      order.paymentStatus = "paid";
      order.paymentMethod = "stripe";
      order.transactionId = session.payment_intent || session.id;
      order.creditedAccount = "Stripe";
      order.paidAmount = session.amount_total / 100;
      order.paidAt = new Date();
      await order.save();

      log("✅ Order updated via webhook");
            sendPurchaseToMeta(order._id).catch(() => {});

      // ✅ Customer email
      if (order.customer?.email) {
        sendEmail({
          to: order.customer.email,
          subject: `Order Confirmed ✅ | ONE18 Bakery`,
          html: buildOrderDetailsHTML(order),
        })
          .then(() => log("✅ Customer email sent via webhook"))
          .catch((e) => errlog("❌ Customer email failed:", e.message));
      }

      // ✅ Admin email
      const ADMIN_EMAIL = process.env.ADMIN_ORDER_EMAIL || process.env.MAIL_FROM_EMAIL;
      if (ADMIN_EMAIL) {
        sendEmail({
          to: ADMIN_EMAIL,
          subject: `🚨 New Order Received | ONE18 Bakery`,
          html: buildOrderDetailsHTML(order),
        })
          .then(() => log("✅ Admin email sent via webhook"))
          .catch((e) => errlog("❌ Admin email failed:", e.message));
      }

    } catch (err) {
      errlog("Webhook order update failed:", err.message);
      return res.status(500).json({ message: err.message });
    }
  }

  /* PayNow can also fail or expire — the customer scans, then never pays.
     Record it so the order doesn't look identical to one still waiting. */
  if (event.type === "checkout.session.async_payment_failed") {
    const session = event.data.object;
    const orderId = session.metadata?.orderId;
    try {
      const order = await Order.findById(orderId);
      if (order && order.paymentStatus !== "paid") {
        order.paymentStatus = "rejected";
        await order.save();
        log("PayNow payment failed for order", order.orderNumber);
      }
    } catch (err) {
      errlog("async_payment_failed handling error:", err.message);
    }
  }

  res.json({ received: true });
});



export default router;