const { onCall, onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const {onDocumentCreated, onDocumentWritten} = require("firebase-functions/v2/firestore");
const admin = require("firebase-admin");
admin.initializeApp();
const firestore = admin.firestore();
const { getAuth } = require('firebase-admin/auth');
const auth = getAuth();
const fetch = require("node-fetch");
const twilio = require('twilio');
const crypto = require('crypto');
const functions = require('firebase-functions');
const accountSid = 'ACdffb6ab3d81793f9677651222e218000'; // your actual SID
const authToken = '86bf7077fe67b4cd6ce83b01fb0399b6'; // your actual Auth Token
const client = new twilio(accountSid, authToken);


// ─── Africa's Talking secrets (stored in Firebase Secret Manager) ───
const AT_API_KEY  = defineSecret("AT_API_KEY");
const AT_USERNAME = defineSecret("AT_USERNAME");

// ─── Mobishastra SMS (debt reminders). Owners buy credits from us; we pay the gateway. ───
const MOBISHASTRA_USER = defineSecret("MOBISHASTRA_USER");
const MOBISHASTRA_PWD = defineSecret("MOBISHASTRA_PWD");
const MOBISHASTRA_SENDER_ID = defineSecret("MOBISHASTRA_SENDER_ID");
const { createSmsHandlers, applySmsPaymentFromCallback } = require("./sms_functions");
const smsHelpers = require("./sms_helpers");
const { resolvedMaxBusiness, shouldRejectNewBusiness } = require("./business_limit");
const { tierPricesForBusinessCount } = require("./subscription_tiers");
const { matchesSearch } = require("./admin_search");
const { isFullAdminRole } = require("./admin_roles");
const {
  normalizeAzamPayAccount,
  buildSubscriptionExternalId,
  durationSecondsToDays,
  resolveAzamPayProvider,
  friendlyAzamPayCheckoutMessage,
  describeAzamPayCheckoutFailure,
  azamPayCheckoutWithRetry,
} = require("./payment_helpers");

const OTP_EXPIRY_MS   = 10 * 60 * 1000; // 10 minutes
const MAX_OTP_ATTEMPTS = 5;

/**
 * Normalize phone input to digits suitable for derived email (phone registration).
 * Examples: 0712345678 → 255712345678, 653422101 → 255653422101, +255653422101 → 255653422101
 */
function normalizePhoneDigitsForDerivedEmail(phone) {
  let d = String(phone || "").replace(/\D/g, "");
  if (d.startsWith("0") && d.length === 10) {
    d = "255" + d.slice(1);
  } else if (d.length === 9 && !d.startsWith("255")) {
    d = "255" + d;
  }
  return d;
}

/**
 * Resolve Firebase Auth UID from support identifiers (same rules as password reset).
 * @param {{ targetUid?: string, email?: string, phone?: string }} p
 * @returns {Promise<string>}
 */
async function resolveSupportTargetUid(p) {
  const { targetUid, email, phone } = p || {};
  if (targetUid && typeof targetUid === "string" && targetUid.trim()) {
    return targetUid.trim();
  }
  if (email && typeof email === "string" && email.includes("@")) {
    try {
      const rec = await auth.getUserByEmail(email.trim());
      return rec.uid;
    } catch (e) {
      if (e.code === "auth/user-not-found") {
        throw new HttpsError("not-found", "No user with this email.");
      }
      throw new HttpsError("internal", e.message || "Auth lookup failed");
    }
  }
  if (phone != null && String(phone).trim() !== "") {
    const digits = normalizePhoneDigitsForDerivedEmail(phone);
    if (digits.length < 10) {
      throw new HttpsError("invalid-argument", "Invalid phone number.");
    }
    const derivedEmail = `${digits}@hesabumauzo.app`;
    try {
      const rec = await auth.getUserByEmail(derivedEmail);
      return rec.uid;
    } catch (e) {
      if (e.code === "auth/user-not-found") {
        throw new HttpsError(
          "not-found",
          "No phone-registered user found for this number (derived email not in Auth)."
        );
      }
      throw new HttpsError("internal", e.message || "Auth lookup failed");
    }
  }
  throw new HttpsError(
    "invalid-argument",
    "Provide targetUid, email, or phone."
  );
}

// ─── Referral commission (promo codes ↔ agents, payment events) ───────────

function normalizeCommissionPromoCode(raw) {
  if (raw == null) return "";
  const t = String(raw).trim().toUpperCase();
  if (t.length < 2 || t.length > 40) return "";
  if (!/^[A-Z0-9_-]+$/.test(t)) return "";
  return t;
}

/** Default TZS prices (tier1 = one business); must stay aligned with subscription_pricing_model / getSubscriptionPricing. */
const DEFAULT_SUBSCRIPTION_PRICING = {
  tier1: { week: 5000, month: 15000, sixMonths: 75000, year: 130000 },
  tier2: { week: 10000, month: 30000, sixMonths: 150000, year: 260000 },
  tier3: { week: 15000, month: 45000, sixMonths: 225000, year: 390000 },
  tier4: { week: 20000, month: 60000, sixMonths: 300000, year: 520000 },
  tier5Plus: { week: 25000, month: 75000, sixMonths: 375000, year: 650000 },
};

function mergeTierPrices(tierKey, partial) {
  const fallback = DEFAULT_SUBSCRIPTION_PRICING[tierKey] || DEFAULT_SUBSCRIPTION_PRICING.tier1;
  const p = partial && typeof partial === "object" ? partial : {};
  return {
    week: typeof p.week === "number" && p.week > 0 ? p.week : fallback.week,
    month: typeof p.month === "number" && p.month > 0 ? p.month : fallback.month,
    sixMonths:
      typeof p.sixMonths === "number" && p.sixMonths > 0 ? p.sixMonths : fallback.sixMonths,
    year: typeof p.year === "number" && p.year > 0 ? p.year : fallback.year,
  };
}

async function loadSubscriptionPricingMerged() {
  try {
    const snap = await firestore.collection("subscriptionPricing").doc("config").get();
    if (!snap.exists) return { ...DEFAULT_SUBSCRIPTION_PRICING };
    const x = snap.data() || {};
    return {
      tier1: mergeTierPrices("tier1", x.tier1),
      tier2: mergeTierPrices("tier2", x.tier2),
      tier3: mergeTierPrices("tier3", x.tier3),
      tier4: mergeTierPrices("tier4", x.tier4),
      tier5Plus: mergeTierPrices("tier5Plus", x.tier5Plus),
      // Optional per-shop add-on from the 6th shop (see subscription_tiers.js)
      ...(x.extraShop && typeof x.extraShop === "object" ? { extraShop: x.extraShop } : {}),
    };
  } catch (_) {
    return { ...DEFAULT_SUBSCRIPTION_PRICING };
  }
}

/**
 * Map paid duration (days) to a known package. Uses float-tolerant matching (seconds/86400).
 * Year matches 365 or 366 (Firestore durationSeconds year = 366 days).
 */
function canonicalSubscriptionPackageFromDays(numberOfDays) {
  const d = Number(numberOfDays);
  if (!Number.isFinite(d) || d <= 0) return null;
  const tol = 1.5;
  if (Math.abs(d - 7) <= tol) return "week";
  if (Math.abs(d - 30) <= tol) return "month";
  if (Math.abs(d - 180) <= tol) return "sixMonths";
  if (Math.abs(d - 365) <= tol || Math.abs(d - 366) <= tol) return "year";
  return null;
}

/**
 * Total TZS paid for one subscription checkout (commission pool before %), from tier + package.
 * Unknown durations fall back to (days/30)*monthly (legacy behaviour).
 */
function commissionBasisTotalForSubscriptionPayment(pricing, businessCount, numberOfDays) {
  const tierPrices = tierPricesForBusinessCount(pricing, businessCount) || pricing.tier1;
  const pkg = canonicalSubscriptionPackageFromDays(numberOfDays);
  if (pkg && typeof tierPrices[pkg] === "number" && tierPrices[pkg] > 0) {
    return tierPrices[pkg];
  }
  const month =
    typeof tierPrices.month === "number" && tierPrices.month > 0 ? tierPrices.month : 15000;
  const d = Number(numberOfDays);
  if (!Number.isFinite(d) || d <= 0) return 0;
  return Math.round((d / 30) * month * 100) / 100;
}

/**
 * After a successful subscription payment, log one event per business row (for commission by promo code).
 * Commission basis = actual package price for the term (week / month / 6 mo / year), not (days/30)×monthly.
 * When several businesses share one payment, the total basis is split across rows that carry a promo code
 * so summed basis matches a single subscription charge.
 */
async function recordReferralPaymentEventsForDocs(docs, paymentStart, numberOfDays) {
  if (!docs || docs.length === 0) return;
  const pricing = await loadSubscriptionPricingMerged();
  const bizCount = docs.length;
  const basisTotal = commissionBasisTotalForSubscriptionPayment(pricing, bizCount, numberOfDays);
  const eligible = docs.filter((businessDoc) =>
    normalizeCommissionPromoCode((businessDoc.data() || {}).installReferrerCode)
  );
  if (eligible.length === 0) return;
  const roundedPer = Math.round((basisTotal / eligible.length) * 100) / 100;
  const pkgLabel = canonicalSubscriptionPackageFromDays(numberOfDays) || "custom";
  let batch = firestore.batch();
  let n = 0;
  for (const businessDoc of eligible) {
    const business = businessDoc.data() || {};
    const codeNorm = normalizeCommissionPromoCode(business.installReferrerCode);
    const ref = firestore.collection("referralPaymentEvents").doc();
    batch.set(ref, {
      businessId: businessDoc.id,
      installReferrerCode: codeNorm,
      paidAt: paymentStart,
      periodDays: numberOfDays,
      commissionBasisTzs: roundedPer,
      commissionBasisTotalTzs: basisTotal,
      commissionBasisSplitAmong: eligible.length,
      subscriptionPackage: pkgLabel,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    n++;
    if (n >= 400) {
      await batch.commit();
      batch = firestore.batch();
      n = 0;
    }
  }
  if (n > 0) await batch.commit();
}

async function getCommissionAdminRecord(request) {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "Sign in required.");
  }
  const d = await firestore.collection("commission_admins").doc(request.auth.uid).get();
  if (!d.exists) {
    throw new HttpsError("permission-denied", "Not a commission admin.");
  }
  return { uid: request.auth.uid, data: d.data() || {} };
}

/** Any admin (full or customer care). */
async function assertCommissionAdmin(request) {
  return (await getCommissionAdminRecord(request)).uid;
}

/**
 * Full admins only. Customer-care admins (commission_admins/{uid}.role = "customer_care")
 * must not upgrade subscriptions or grant SMS.
 */
async function assertFullCommissionAdmin(request) {
  const { uid, data } = await getCommissionAdminRecord(request);
  if (!isFullAdminRole(data.role)) {
    throw new HttpsError(
      "permission-denied",
      "Customer care admins cannot upgrade subscriptions or grant SMS."
    );
  }
  return uid;
}


async function assertCommissionAgent(request) {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "Sign in required.");
  }
  const d = await firestore.collection("commission_agents").doc(request.auth.uid).get();
  if (!d.exists || d.data()?.active === false) {
    throw new HttpsError("permission-denied", "Not an active commission agent.");
  }
  return { uid: request.auth.uid, data: d.data() || {} };
}

const smsHandlers = createSmsHandlers({
  firestore,
  admin,
  fetchImpl: typeof fetch === "function" ? fetch : require("node-fetch"),
  secrets: {
    user: MOBISHASTRA_USER,
    pwd: MOBISHASTRA_PWD,
    senderId: MOBISHASTRA_SENDER_ID,
  },
  assertCommissionAdmin,
  assertFullCommissionAdmin,
});
exports.sendDebtReminderSms = onCall(
  {
    region: "us-central1",
    secrets: [MOBISHASTRA_USER, MOBISHASTRA_PWD, MOBISHASTRA_SENDER_ID],
  },
  (request) => smsHandlers.sendDebtReminderSms(request)
);
exports.sendAdvertisementSms = onCall(
  {
    region: "us-central1",
    secrets: [MOBISHASTRA_USER, MOBISHASTRA_PWD, MOBISHASTRA_SENDER_ID],
  },
  (request) => smsHandlers.sendAdvertisementSms(request)
);
exports.sendBusinessSms = onCall(
  {
    region: "us-central1",
    secrets: [MOBISHASTRA_USER, MOBISHASTRA_PWD, MOBISHASTRA_SENDER_ID],
  },
  (request) => smsHandlers.sendBusinessSms(request)
);
exports.updateSmsSettings = onCall(
  { region: "us-central1" },
  (request) => smsHandlers.updateSmsSettings(request)
);
exports.processScheduledSmsJobs = onSchedule(
  {
    schedule: "0 8 * * *",
    timeZone: "Africa/Nairobi",
    region: "us-central1",
    secrets: [MOBISHASTRA_USER, MOBISHASTRA_PWD, MOBISHASTRA_SENDER_ID],
  },
  () => smsHandlers.processScheduledSmsJobs()
);
exports.processDailyDigestJobs = onSchedule(
  {
    schedule: "every 15 minutes",
    timeZone: "Africa/Nairobi",
    region: "us-central1",
    secrets: [MOBISHASTRA_USER, MOBISHASTRA_PWD, MOBISHASTRA_SENDER_ID],
  },
  () => smsHandlers.processDailyDigestJobs()
);
exports.makeSmsPayment = onRequest(
  { region: "us-central1" },
  (req, res) => smsHandlers.makeSmsPayment(req, res)
);
exports.grantSmsCredits = onCall(
  { region: "us-central1" },
  (request) => smsHandlers.grantSmsCredits(request)
);
exports.adminGetSmsOverview = onCall(
  {
    region: "us-central1",
    secrets: [MOBISHASTRA_USER, MOBISHASTRA_PWD, MOBISHASTRA_SENDER_ID],
  },
  (request) => smsHandlers.adminGetSmsOverview(request)
);
exports.smsTestSend = onRequest(
  {
    region: "us-central1",
    secrets: [MOBISHASTRA_USER, MOBISHASTRA_PWD, MOBISHASTRA_SENDER_ID],
  },
  (req, res) => smsHandlers.testSendSms(req, res)
);

/** Returns normalized codes; throws if duplicate across other agents. */
async function assertPromoCodesAvailableForAgent(codes, excludeAgentUid) {
  const normalized = [...new Set(codes.map(normalizeCommissionPromoCode).filter(Boolean))];
  const snap = await firestore.collection("commission_agents").get();
  for (const doc of snap.docs) {
    if (excludeAgentUid && doc.id === excludeAgentUid) continue;
    const theirs = (doc.data()?.promoCodes || []).map(normalizeCommissionPromoCode).filter(Boolean);
    for (const c of normalized) {
      if (theirs.includes(c)) {
        throw new HttpsError(
          "already-exists",
          `Promo code "${c}" is already assigned to another agent.`
        );
      }
    }
  }
  return normalized;
}

/** For gmanusers `business` array: parallel read of `businesses/{id}` for dropdown labels. */
async function listBusinessSummariesForUserData(data) {
  const bizIds = Array.isArray(data?.business)
    ? data.business.filter((b) => typeof b === "string" && b.length > 0)
    : [];
  return Promise.all(
    bizIds.map(async (id) => {
      const bSnap = await firestore.collection("businesses").doc(id).get();
      const name = bSnap.exists ? (bSnap.data()?.name ?? "") : "";
      return {
        id,
        name: typeof name === "string" ? name : String(name || ""),
      };
    })
  );
}

async function findGmanUserByPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  const variants = new Set([String(phone || ""), digits, `+${digits}`]);
  if (digits.startsWith("255") && digits.length === 12) {
    variants.add(`0${digits.slice(3)}`);
  }
  for (const v of variants) {
    if (!v) continue;
    const snap = await firestore.collection("gmanusers").where("phone", "==", v).limit(1).get();
    if (!snap.empty) return snap.docs[0];
  }
  return null;
}

/**
 * 4 OTP SMS per month for paying owners. Employees use the password shown to the boss.
 * Unknown phones (signup) are allowed.
 */
async function enforceOwnerOtpMonthlyCap(phone) {
  const userDoc = await findGmanUserByPhone(phone);
  const monthKey = smsHelpers.nairobiMonthKey();

  if (!userDoc) {
    const digits = String(phone || "").replace(/\D/g, "") || "unknown";
    const usageRef = firestore.collection("otpUsage").doc(`phone_${digits}`);
    const usageSnap = await usageRef.get();
    const usage = usageSnap.data() || {};
    const count = usage.month === monthKey ? Number(usage.count) || 0 : 0;
    if (count >= 4) {
      throw new HttpsError(
        "resource-exhausted",
        "You have used all 4 OTP SMS for this month."
      );
    }
    return { userId: `phone_${digits}`, monthKey, count, usageRef };
  }

  const user = userDoc.data() || {};
  const role = String(user.role || "").toLowerCase();
  if (role !== "owner") {
    throw new HttpsError(
      "permission-denied",
      "OTP is for the business owner only. Ask the owner for the employee password."
    );
  }

  const bizIds = Array.isArray(user.business) ? user.business.filter(Boolean) : [];
  let paid = false;
  for (const bizId of bizIds.slice(0, 8)) {
    const biz = await firestore.collection("businesses").doc(bizId).get();
    if ((biz.data() || {}).subscriptionStatus === "subscription_ok") {
      paid = true;
      break;
    }
  }
  if (!paid) {
    throw new HttpsError(
      "failed-precondition",
      "OTP SMS is available to paying owners (4 per month)."
    );
  }

  const usageRef = firestore.collection("otpUsage").doc(userDoc.id);
  const usageSnap = await usageRef.get();
  const usage = usageSnap.data() || {};
  const count = usage.month === monthKey ? Number(usage.count) || 0 : 0;
  if (count >= 4) {
    throw new HttpsError(
      "resource-exhausted",
      "You have used all 4 OTP SMS for this month."
    );
  }
  return { userId: userDoc.id, monthKey, count, usageRef };
}

/**
 * sendOtp  –  generates a 6-digit OTP, stores its SHA-256 hash in Firestore,
 * and delivers the plaintext code via Africa's Talking SMS.
 *
 * Request data: { phone: string }  (E.164, e.g. "+255712345678")
 */
exports.sendOtp = onCall(
  { region: "us-central1", secrets: [AT_API_KEY, AT_USERNAME] },
  async (request) => {
    const { phone } = request.data;

    if (!phone || !/^\+\d{7,15}$/.test(phone)) {
      throw new HttpsError(
        "invalid-argument",
        "A valid E.164 phone number is required (e.g. +255712345678)"
      );
    }

    const otpCap = await enforceOwnerOtpMonthlyCap(phone);

    // ── Rate-limit: at most one OTP per 60 seconds ──
    const otpRef = firestore.collection("otp_requests").doc(phone);
    const existing = await otpRef.get();
    if (existing.exists) {
      const secondsAgo = (Date.now() - existing.data().createdAt.toMillis()) / 1000;
      if (secondsAgo < 60) {
        throw new HttpsError(
          "resource-exhausted",
          `Please wait ${Math.ceil(60 - secondsAgo)} seconds before requesting another OTP.`
        );
      }
    }

    // ── Log OTP to Firestore for debugging (remove in production) ──
    // This lets you see the OTP in Firebase console if SMS fails
    // DELETE this block once SMS delivery is confirmed working reliably

    // ── Generate & hash OTP ──
    const otp     = Math.floor(100000 + Math.random() * 900000).toString();
    const otpHash = crypto.createHash("sha256").update(otp + phone).digest("hex");

    await otpRef.set({
      otpHash,
      expiresAt:  admin.firestore.Timestamp.fromMillis(Date.now() + OTP_EXPIRY_MS),
      createdAt:  admin.firestore.Timestamp.now(),
      attempts:   0,
      otpPlain:   otp,   // ← DEBUG ONLY: visible in Firestore console. Remove before going live.
    });

    // ── Send SMS via Africa's Talking ──
    const AfricasTalking = require("africastalking");
    const at = AfricasTalking({
      apiKey:   AT_API_KEY.value().trim(),
      username: AT_USERNAME.value().trim(),
    });

    try {
      await at.SMS.send({
        to:      [phone],
        message: `Your HesabuMauzo code: ${otp}. Valid 10 min. Do not share.`,
        // from: "HesabuMz",  // ← uncomment and set your approved AT Sender ID once registered
      });
      console.log(`[sendOtp] OTP sent to ${phone}`);
      if (otpCap?.userId && otpCap.usageRef) {
        await otpCap.usageRef.set({
          month: otpCap.monthKey,
          count: (otpCap.count || 0) + 1,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
      }
    } catch (smsErr) {
      console.error("[sendOtp] Africa's Talking error:", smsErr);
      await otpRef.delete();
      throw new HttpsError("internal", `SMS delivery failed: ${smsErr.message}`);
    }

    return { success: true };
  }
);

/**
 * verifyOtp  –  validates the code, then returns a Firebase custom token
 * for the phone-number user (creating the Auth account if it is new).
 *
 * Request data: { phone: string, code: string }
 * Response:     { token: string }
 */
exports.verifyOtp = onCall(
  { region: "us-central1" },
  async (request) => {
    const { phone, code } = request.data;

    if (!phone || !code) {
      throw new HttpsError("invalid-argument", "phone and code are required.");
    }

    const otpRef = firestore.collection("otp_requests").doc(phone);
    const otpDoc = await otpRef.get();

    if (!otpDoc.exists) {
      throw new HttpsError(
        "not-found",
        "No OTP found for this number. Please request a new code."
      );
    }

    const data = otpDoc.data();

    // ── Expiry check ──
    if (Date.now() > data.expiresAt.toMillis()) {
      await otpRef.delete();
      throw new HttpsError(
        "deadline-exceeded",
        "This OTP has expired. Please request a new one."
      );
    }

    // ── Attempt guard ──
    if (data.attempts >= MAX_OTP_ATTEMPTS) {
      await otpRef.delete();
      throw new HttpsError(
        "resource-exhausted",
        "Too many failed attempts. Please request a new OTP."
      );
    }

    // ── Hash comparison ──
    const inputHash = crypto.createHash("sha256").update(code + phone).digest("hex");
    if (inputHash !== data.otpHash) {
      await otpRef.update({ attempts: admin.firestore.FieldValue.increment(1) });
      const remaining = MAX_OTP_ATTEMPTS - data.attempts - 1;
      throw new HttpsError(
        "unauthenticated",
        `Incorrect code. ${remaining} attempt(s) remaining.`
      );
    }

    // ── OTP valid – delete (single-use) ──
    await otpRef.delete();

    // ── Resolve Firebase Auth UID for this phone number ──
    // App "phone registration" uses email/password with derived email only (no phoneNumber on Auth).
    // Try derived email first so we never prefer a stray phone-only user from an older verifyOtp bug.
    const digits = normalizePhoneDigitsForDerivedEmail(phone);
    let uid;
    let derivedUser = null;
    if (digits.length >= 10) {
      try {
        derivedUser = await auth.getUserByEmail(`${digits}@hesabumauzo.app`);
      } catch (e) {
        if (e.code !== "auth/user-not-found") {
          throw new HttpsError("internal", `Auth lookup failed: ${e.message}`);
        }
      }
    }
    if (derivedUser) {
      uid = derivedUser.uid;
    } else {
      try {
        const userRecord = await auth.getUserByPhoneNumber(phone);
        uid = userRecord.uid;
      } catch (e) {
        if (e.code === "auth/user-not-found") {
          const newUser = await auth.createUser({ phoneNumber: phone });
          uid = newUser.uid;
        } else {
          throw new HttpsError("internal", `Auth lookup failed: ${e.message}`);
        }
      }
    }

    const customToken = await auth.createCustomToken(uid);
    console.log(`[verifyOtp] Verified ${phone} → uid: ${uid}`);
    return { token: customToken };
  }
);

/**
 * adminResetUserPassword — support-only: set a new password for a user when email reset / OTP fails.
 *
 * Authorization: Firestore commission_admins/{callerAuthUid} (same as agent portal admin).
 *
 * Request data (one identifier required):
 *   - targetUid: string (Firebase Auth UID), OR
 *   - email: string (real email or derived phone email), OR
 *   - phone: string (digits / +255… / 0… local TZ formats)
 *   - newPassword: string (min 8 characters)
 *
 * Phone-registered users use Auth email {digits}@hesabumauzo.app — resolved via `phone`.
 */
exports.adminResetUserPassword = onCall({ region: "us-central1" }, async (request) => {
  const callerUid = await assertCommissionAdmin(request);

  const { targetUid, email, phone, newPassword } = request.data || {};

  if (!newPassword || typeof newPassword !== "string" || newPassword.length < 8) {
    throw new HttpsError(
      "invalid-argument",
      "newPassword is required and must be at least 8 characters."
    );
  }

  let uid;
  try {
    uid = await resolveSupportTargetUid({ targetUid, email, phone });
  } catch (e) {
    if (
      e instanceof HttpsError &&
      e.code === "invalid-argument" &&
      e.message === "Provide targetUid, email, or phone."
    ) {
      throw new HttpsError(
        "invalid-argument",
        "Provide targetUid, email, or phone together with newPassword."
      );
    }
    throw e;
  }

  try {
    await auth.updateUser(uid, { password: newPassword });
  } catch (e) {
    if (e.code === "auth/user-not-found") {
      throw new HttpsError("not-found", "User not found.");
    }
    throw new HttpsError("internal", e.message || "Failed to update password.");
  }

  console.log(`[adminResetUserPassword] Caller ${callerUid} reset password for uid ${uid}`);
  return { success: true, targetUid: uid };
});

const SUPPORT_USER_ROLES = [
  "owner",
  "manager",
  "cashier",
  "sales_person",
  "agent",
  "employee",
];

const SUPPORT_RECORD_COLLECTIONS = {
  gmanusers: ["email", "name", "phone", "image", "maxBusiness", "role"],
  businesses: ["email", "name", "phone", "tin", "logo"],
};

/** Support: read one gmanusers or businesses document (Admin SDK). Commission admins only. */
exports.adminSupportGetRecord = onCall({ region: "us-central1" }, async (request) => {
  await assertCommissionAdmin(request);
  const { collection: col, documentId } = request.data || {};
  if (col !== "gmanusers" && col !== "businesses") {
    throw new HttpsError(
      "invalid-argument",
      "collection must be \"gmanusers\" or \"businesses\"."
    );
  }
  if (!documentId || typeof documentId !== "string") {
    throw new HttpsError("invalid-argument", "documentId is required.");
  }
  const snap = await firestore.collection(col).doc(documentId.trim()).get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "Document not found.");
  }
  const data = snap.data() || {};
  let businesses;
  if (col === "gmanusers") {
    businesses = await listBusinessSummariesForUserData(data);
  }
  return { id: snap.id, data, ...(businesses ? { businesses } : {}) };
});

/** Support: resolve gmanusers by phone/email/UID and return profile + business list for picker. Commission admins only. */
exports.adminSupportResolveUser = onCall({ region: "us-central1" }, async (request) => {
  const callerUid = await assertCommissionAdmin(request);
  const { targetUid, email, phone } = request.data || {};
  const uid = await resolveSupportTargetUid({ targetUid, email, phone });
  const userSnap = await firestore.collection("gmanusers").doc(uid).get();
  if (!userSnap.exists) {
    throw new HttpsError(
      "not-found",
      "No gmanusers profile for this account (Auth UID exists but Firestore user doc missing)."
    );
  }
  const data = userSnap.data() || {};
  const businesses = await listBusinessSummariesForUserData(data);
  console.log(`[adminSupportResolveUser] caller=${callerUid} uid=${uid}`);
  return { uid, data, businesses };
});

/** Support: merge allowed fields on gmanusers or businesses; mirrors name/email/phone/role to userEmployees for that user. Commission admins only. */
exports.adminSupportUpdateRecord = onCall({ region: "us-central1" }, async (request) => {
  const adminRecord = await getCommissionAdminRecord(request);
  const callerUid = adminRecord.uid;
  const { collection: col, documentId, patch } = request.data || {};
  if (col !== "gmanusers" && col !== "businesses") {
    throw new HttpsError(
      "invalid-argument",
      "collection must be \"gmanusers\" or \"businesses\"."
    );
  }
  if (!documentId || typeof documentId !== "string") {
    throw new HttpsError("invalid-argument", "documentId is required.");
  }
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new HttpsError("invalid-argument", "patch must be a non-array object.");
  }
  const allowed = SUPPORT_RECORD_COLLECTIONS[col];
  const sanitized = {};
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      const v = patch[key];
      if (key === "maxBusiness") {
        const n =
          typeof v === "number" && Number.isFinite(v)
            ? Math.trunc(v)
            : parseInt(String(v).trim(), 10);
        if (!Number.isFinite(n) || n < 0 || n > 10000) {
          throw new HttpsError(
            "invalid-argument",
            "maxBusiness must be an integer from 0 to 10000."
          );
        }
        sanitized[key] = n;
      } else if (key === "role") {
        const role =
          typeof v === "string" ? v.trim().toLowerCase() : "";
        if (!SUPPORT_USER_ROLES.includes(role)) {
          throw new HttpsError(
            "invalid-argument",
            `role must be one of: ${SUPPORT_USER_ROLES.join(", ")}`
          );
        }
        sanitized.role = role;
        // Match app behavior: role change clears custom permission overrides.
        sanitized.permissions = [];
      } else if (v === null) {
        sanitized[key] = null;
      } else if (typeof v === "string") {
        sanitized[key] = v.trim();
      } else {
        sanitized[key] = v;
      }
    }
  }
  if (Object.keys(sanitized).length === 0) {
    throw new HttpsError(
      "invalid-argument",
      `Provide at least one of: ${allowed.join(", ")}`
    );
  }

  const docRef = firestore.collection(col).doc(documentId.trim());
  const before = await docRef.get();
  if (!before.exists) {
    throw new HttpsError("not-found", "Document not found.");
  }

  // maxBusiness is how many shops a customer may run (a plan upgrade): full admins only.
  // Re-sending the current value is fine (the support form always includes it).
  if (
    sanitized.maxBusiness !== undefined &&
    !isFullAdminRole(adminRecord.data.role) &&
    Number((before.data() || {}).maxBusiness) !== sanitized.maxBusiness
  ) {
    throw new HttpsError(
      "permission-denied",
      "Customer care admins cannot change the number of shops (maxBusiness)."
    );
  }

  await docRef.set(sanitized, { merge: true });

  if (col === "gmanusers") {
    const bizList = (before.data().business || []).filter(
      (b) => typeof b === "string" && b.length > 0
    );
    const empPatch = {};
    if (sanitized.email !== undefined) empPatch.email = sanitized.email;
    if (sanitized.name !== undefined) empPatch.name = sanitized.name;
    if (sanitized.phone !== undefined) empPatch.phone = sanitized.phone;
    if (sanitized.maxBusiness !== undefined) empPatch.maxBusiness = sanitized.maxBusiness;
    if (sanitized.role !== undefined) empPatch.role = sanitized.role;
    if (sanitized.permissions !== undefined) empPatch.permissions = sanitized.permissions;
    if (Object.keys(empPatch).length > 0) {
      for (const bid of bizList) {
        const empRef = firestore
          .collection("employees")
          .doc(bid)
          .collection("userEmployees")
          .doc(documentId.trim());
        const empSnap = await empRef.get();
        if (empSnap.exists) {
          await empRef.set(empPatch, { merge: true });
        }
      }
    }
  }

  console.log(
    `[adminSupportUpdateRecord] caller=${callerUid} collection=${col} id=${documentId.trim()} keys=${Object.keys(sanitized).join(",")}`
  );
  return { success: true, updatedKeys: Object.keys(sanitized) };
});

// Load v2 aggregate functions (write to new 'aggregates' collection only)
const aggregates = require('./aggregates_v2');
Object.assign(exports, aggregates);

// Explicitly export to satisfy Firebase CLI analyzer
exports.aggregateSalesV2 = aggregates.aggregateSalesV2;
exports.aggregateRecoveredV2 = aggregates.aggregateRecoveredV2;
exports.aggregateExpensesV2 = aggregates.aggregateExpensesV2;
exports.aggregateDebtOutstandingV2 = aggregates.aggregateDebtOutstandingV2;
exports.snapshotCurrentPeriodV2 = aggregates.snapshotCurrentPeriodV2;
exports.onBusinessResetTimeChangedV2 = aggregates.onBusinessResetTimeChangedV2;



exports.deleteBusiness = onRequest(
  {
    cors: [
      "https://hesabumauzo.co.tz",
      "https://biashara.hesabumauzo.co.tz",
      "https://hesabumauzo.web.app",
      "https://hesabumauzo.firebaseapp.com",
      "http://localhost:5000",
      "http://127.0.0.1:5000",
    ],
    region: "us-central1",
  },
  async (req, res) => {
    const businessId = req.body.businessId;
    const ownerId = req.body.ownerId;

    if (!businessId || !ownerId) {
      return res.status(400).send({ error: "businessId and ownerId are required." });
    }

    try {
      // Reference to the business document
      const businessRef = admin.firestore().collection('businesses').doc(businessId);
      const businessDoc = await businessRef.get();
      if (!businessDoc.exists) {
        return res.status(404).send({ error: "Business not found." });
      }

      // List of subcollections to delete (derived from FirestoreDb class)
      const subcollections = [
        'transactions/usersTransactions',
        'productReports/userReports',
        'products/userProducts',
        'store/userStore',
        'closedbooks/userClosedBooks',
        'sales/userSales',
        'recovered/userRecovered',
        'debtHistory/clientDebtHistory',
        'expenses/userExpenses',
        'invoices/userInvoices',
        'clients/userClients',
        'employees/userEmployees',
        'carts/userCarts', // From handleWhatsAppMessage function
        'feedback/userFeedback', // From handleWhatsAppMessage function
        'productReports/userReports', // Repeated in FirestoreDb, included for completeness
      ];

      // Remove duplicates from the subcollection list
      const uniqueSubcollections = [...new Set(subcollections.map(path => path.split('/')[0]))];

      // Delete all subcollections
      for (const subcollection of uniqueSubcollections) {
        await deleteCollection(firestore.collection('businesses').doc(businessId).collection(subcollection), 500);
      }

      // Delete the business document itself
      await businessRef.delete();

      // Update the gmanusers collection to remove the businessId from the owner's business list
      const userRef = admin.firestore().collection('gmanusers').doc(ownerId);
      const userDoc = await userRef.get();
      if (userDoc.exists) {
        const userData = userDoc.data();
        const updatedBusinessList = userData.business.filter(id => id !== businessId);
        await userRef.update({ business: updatedBusinessList });
      }

      return res.status(200).send({ success: true, message: `Successfully deleted business ${businessId}, its subcollections, and updated owner ${ownerId}` });
    } catch (error) {
      console.error("Error deleting business:", error);
      return res.status(500).send({ success: false, message: `Error: ${error.message}` });
    }
  }
);

// Helper function to delete a collection in batches
async function deleteCollection(collectionRef, batchSize) {
  const snapshot = await collectionRef.limit(batchSize).get();

  if (snapshot.size === 0) {
    return;
  }

  const batch = firestore.batch();
  snapshot.docs.forEach(doc => {
    batch.delete(doc.ref);
  });

  await batch.commit();

  // Recursively delete remaining documents if any
  if (snapshot.size === batchSize) {
    await deleteCollection(collectionRef, batchSize);
  }
}

exports.makePayment = onRequest(async (req, res) => {
  const origin = req.headers.origin;
  const allowedOrigins = [
    "https://hesabumauzo.co.tz",
    "https://biashara.hesabumauzo.co.tz",
    "https://hesabumauzo.web.app",
    "https://hesabumauzo.firebaseapp.com",
    "http://localhost:5000",
    "http://localhost:8080",
    "http://localhost:5173",
    "http://127.0.0.1:5000",
  ];
  if (origin && allowedOrigins.includes(origin)) {
    res.set("Access-Control-Allow-Origin", origin);
  }
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    return res.status(204).send("");
  }
  try {
    const {
      phone,
      provider,
      amount,
      durationSeconds,
      email,
      businessId,
    } = req.body || {};

    const accountNumber = normalizeAzamPayAccount(phone);
    const payEmail = String(email || "").trim();
    const payAmount = String(amount || "").trim();
    const numberOfDays = durationSecondsToDays(durationSeconds);
    // Auto-detect from phone; ignore client provider for known prefixes so
    // outdated apps (default Tigo) keep working without an update.
    const payProvider = resolveAzamPayProvider(accountNumber, provider);

    if (!accountNumber || !payProvider || !payAmount || !Number.isFinite(numberOfDays) || !payEmail) {
      return res.status(400).json({
        success: false,
        message: "Missing required fields (phone, amount, duration, email) or unsupported network",
      });
    }
    if (!/^0[0-9]{9}$/.test(accountNumber)) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid phone number, e.g. 0765908208",
      });
    }

    // === Step 1: Generate Token ===
    const tokenResponse = await fetch("https://authenticator.azampay.co.tz/AppRegistration/GenerateToken", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        appName: "Hesabu Mauzo",
        clientId: "01963395-6a54-7444-b323-5ee39cdc4326",
        clientSecret: "U2dqWWORy9Aze/MN57++tkkziznBSJkXgqBUg1v3p8EEZT4ruEjRC3Y2B8Wsh8ytm7uG7IVtFR+QtWC5DGUEAM9lbiWxRr8WO7ti68waLl1fsnihtizGce8FvFVlZzasnpCYTn6Bi6EbXoub7quw0y7mlQbYHLFy8prEzqnTZk8uLyct42z2Sa2GBTIjyVV8+lcWke6Z7njuwHs/r1mUWtq5rgAMx2egAZJjzMSijlYQeOFZN6DfQWfJgFw2xrNP/KfnmwMcZ7E0V2hvEmlgSJ5G3qpPOkhAYxjZpd3vEaBX/0T0t41GGsRQ/c6lXcjUi2l6GhtRH/NQSw8B9PqBv0ebsCrDT+5VQyBlSYL4amubN/t2Y4/cRSM7lO3ix2brfsJpcaUO8P+81796rO7tSs8qao1ZMM/TvxXdBKVMV1paotvYyb/CjwIxc2FbRVbdqo2zNR7YbYVs3nA8Wzb4joyGOdjVpE87B4UPTrE1LlyxzU2Z5qSnYsr8Ai6ieRK49o0PpYvfofrGPDF7Z1jO6mr/SNrDP65FplGR2StN69tT6KAMdrZ9S+2pB7EAafrbEUc4Pen1W44thAAwlGJhfth2X+4Rh9VZLMON0bmaAT8YN3ZsJ6VTkoUs0hqy38VW+mojCOkKorAR5Hu7srQcv23xoyDtw6IO+aB5FF2jNNE="
      }),
    });

    if (!tokenResponse.ok) {
      const errText = await tokenResponse.text();
      console.error("Token error:", errText);
      return res.status(500).json({ success: false, message: "Failed to get token" });
    }

    const tokenData = await tokenResponse.json();
    const accessToken = tokenData?.data?.accessToken;

    if (!accessToken) {
      return res.status(500).json({ success: false, message: "Invalid token response" });
    }

    // === Step 2: Send Checkout Request ===
    // AzamPay intermittently answers "could not be initiated" (messageCode
    // 1000) for valid requests, so that specific reply is retried.
    const checkout = await azamPayCheckoutWithRetry({
      fetchImpl: fetch,
      accessToken,
      // Built per attempt: each one needs its own externalId — a fixed id
      // like "123" makes later checkouts fail.
      buildPayload: () => ({
        accountNumber,
        amount: payAmount,
        currency: "TZS",
        externalId: buildSubscriptionExternalId({ email: payEmail }),
        provider: payProvider,
        additionalProperties: {
          email: payEmail,
          // AzamPay callbacks are more reliable when additional props are strings.
          numberOfDays: String(numberOfDays),
          source: "HesabuMauzo",
          ...(businessId ? { businessId: String(businessId).trim() } : {}),
        },
      }),
      // Record what was sent and how AzamPay answered, so gateway-side
      // failures can be told apart from bad requests.
      onAttemptFailed: (attempt) =>
        console.error(
          "Checkout failed:",
          JSON.stringify({
            attempt: attempt.attempts,
            ...describeAzamPayCheckoutFailure({
              payload: attempt.payload,
              httpStatus: attempt.httpStatus,
              elapsedMs: attempt.elapsedMs,
              response: attempt.data,
            }),
          })
        ),
    });
    const checkoutData = checkout.data;

    if (checkout.ok) {
      console.log(`Checkout success (attempt ${checkout.attempts}):`, checkoutData);
      return res.status(200).json({
        success: true,
        message: "Payment initiated successfully",
        transactionId: checkoutData.transactionId,
        provider: payProvider,
      });
    } else {
      return res.status(400).json({
        success: false,
        message: friendlyAzamPayCheckoutMessage(checkoutData.message, {
          phone: accountNumber,
          provider: payProvider,
        }),
      });
    }
  } catch (error) {
    console.error("Payment function error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
});


// Callable Function


    exports.loginAdmin = onRequest(async (req, res) => {
      // Set CORS headers
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.set("Access-Control-Allow-Headers", "Content-Type");

      // Handle preflight (OPTIONS) request
      if (req.method === "OPTIONS") {
        return res.status(204).send(""); // No Content
      }

      try {
        // Validate request method
        if (req.method !== "POST") {
          return res.status(405).json({ message: "Method not allowed. Use POST." });
        }

        const { username, password } = req.body;

        // Accept two different credentials
        if (
          (username === "admin" && password === "wanasa1243") ||
          (username === "luth" && password === "luth1234")
        ) {
          return res.status(200).json({ message: "Login successful!" });
        } else {
          return res.status(401).json({ message: "Invalid username or password." });
        }
      } catch (error) {
        console.error("Error in loginAdmin:", error);
        return res.status(500).json({ error: "Internal Server Error" });
      }
    });


                     // Add your allowed origins here

                    exports.getAllBusinesses = onRequest(async (req, res) => {
                      // Get the origin of the request
                      const origin = req.headers.origin;

                      // Check if the origin is in the list of allowed origins
                      if (allowedOrigins.includes(origin)) {
                        res.set("Access-Control-Allow-Origin", origin);
                      } else {
                        res.set("Access-Control-Allow-Origin", ""); // Block the request if the origin is not allowed
                      }

                      res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
                      res.set("Access-Control-Allow-Headers", "Content-Type");

                      // Handle preflight (OPTIONS) request
                      if (req.method === "OPTIONS") {
                        return res.status(204).send(""); // No Content
                      }

                      try {
                        console.log("Fetching all businesses");

                        // Query Firestore to get all businesses sorted by the 'date' field in descending order
                        const businessesSnapshot = await firestore
                          .collection("businesses")
                          .orderBy("date", "desc")
                          .get();

                        console.log("Query executed, snapshot size:", businessesSnapshot.size);

                        if (businessesSnapshot.empty) {
                          console.log("No businesses found");
                          return res.status(404).json({ message: "No businesses found." });
                        }

                        const businesses = businessesSnapshot.docs.map(doc => ({
                          id: doc.id,
                          ...doc.data(),
                        }));
                        console.log("Businesses fetched:", businesses);

                        return res.status(200).json(businesses);
                      } catch (error) {
                        console.error("Error fetching businesses:", error);
                        return res.status(500).json({ error: "Internal Server Error" });
                      }
                    });

                   const allowedOrigins = [
                     "https://hesabumauzo.co.tz",
                     "https://biashara.hesabumauzo.co.tz",
                     "https://hesabumauzo.web.app",
                     "https://hesabumauzo.firebaseapp.com",
                     "http://localhost:5000",
                     "http://127.0.0.1:5000",
                   ];

                   exports.getAllUsers = onRequest(
                     {
                       cors: allowedOrigins, // Use the array of allowed origins directly
                       region: "us-central1", // If you've set a region
                     },
                     async (req, res) => {
                       // No need for manual CORS header setting or OPTIONS handling here
                       try {
                         console.log("Fetching all users");
                         const usersSnapshot = await firestore
                           .collection("gmanusers")
                           .orderBy("date", "desc") // Ensure 'gmanusers' has an index on 'date'
                           .get();

                         if (usersSnapshot.empty) {
                           console.log("No users found");
                           return res.status(404).json({ message: "No users found." });
                         }

                         const users = usersSnapshot.docs.map(doc => ({
                           id: doc.id,
                           ...doc.data(),
                         }));
                         console.log("Users fetched:", users);
                         return res.status(200).json(users);

                       } catch (error) {
                         console.error("Error fetching users:", error);
                         // The declarative 'cors' option handles headers for error responses too
                         return res.status(500).json({ error: "Internal Server Error", details: error.message });
                       }
                     }
                   );

exports.addSale = onCall(async (request) => {
  const { businessId, saleData, products } = request.data;

  if (!businessId) {
    throw new HttpsError("invalid-argument", "Business ID is required.");
  }

  try {
    const fullSaleData = {
      ...saleData,
      price: parseFloat(saleData.price) || 0.0,
      buyingPrice: parseFloat(saleData.buyingPrice) || 0.0,
      payment: parseFloat(saleData.payment) || 0.0,
      debt: parseFloat(saleData.debt) || 0.0,
      discount: parseFloat(saleData.discount) || 0.0,
      products,
      date: admin.firestore.Timestamp.now(),
    };

    const saleRef = firestore.collection("sales").doc(businessId).collection("userSales").doc();
    const saleId = saleRef.id;
    fullSaleData.id = saleId;
    await saleRef.set(fullSaleData);

    if (fullSaleData.debt > 0) {
      const debtHistoryRef = firestore
        .collection("debtHistory")
        .doc(businessId)
        .collection("clientDebtHistory")
        .doc(saleId);

      const debtHistoryData = {
        id: saleId,
        client: fullSaleData.client || "",
        name: fullSaleData.clientName || "",
        owner: businessId,
        saleId,
        initialDebtAmount: fullSaleData.debt,
        remainingDebtAmount: fullSaleData.debt,
        paymentRecords: [],
        dateIncurred: admin.firestore.Timestamp.now(),
        status: "PENDING",
        comment: fullSaleData.comment || "",
      };

      await debtHistoryRef.set(debtHistoryData);
    }

    return { success: true, saleId };
  } catch (error) {
    console.error("Error adding sale:", error);
    throw new HttpsError("internal", "Failed to add sale.");
  }
});

// HTTP Functions
exports.deleteUser = onRequest(async (req, res) => {
  const origin = req.headers.origin;
  const allowedOrigins = [
    "https://hesabumauzo.co.tz",
    "https://biashara.hesabumauzo.co.tz",
    "http://localhost:5000",
    "http://localhost:8080",
    "http://localhost:5173"
  ];
  if (origin && allowedOrigins.includes(origin)) {
    res.set("Access-Control-Allow-Origin", origin);
  }
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    return res.status(204).send("");
  }
  const userId = req.body.userId;
  const businessId = req.body.businessId;

  if (!userId || !businessId) {
    return res.status(400).send({ error: "userId and businessId are required." });
  }

  try {
    await admin.firestore().collection('employees').doc(businessId).collection('userEmployees').doc(userId).delete();
    await admin.firestore().collection('users').doc(userId).delete();
    await admin.auth().deleteUser(userId);
    return res.status(200).send({ success: true, message: `Successfully deleted user ${userId} for business: ${businessId}` });
  } catch (error) {
    console.error("Error deleting user:", error);
    return res.status(500).send({ success: false, message: `Error: ${error.message}` });
  }
});



exports.registerUser = onRequest({ region: 'us-central1' }, async (req, res) => {
  // CORS: allow production domains (and common localhost ports for dev) and handle preflight
  const origin = req.headers.origin;
  const allowedOrigins = [
    "https://hesabumauzo.co.tz",
    "https://biashara.hesabumauzo.co.tz",
    "http://localhost:5000",
    "http://localhost:8080",
    "http://localhost:5173"
  ];
  if (origin && allowedOrigins.includes(origin)) {
    res.set("Access-Control-Allow-Origin", origin);
  }
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    return res.status(204).send("");
  }

  const { name, password, business, role } = req.body;
  // Single field from app: phoneOrEmail. Legacy clients may still send `email` only.
  const phoneOrEmail = String(
    req.body.phoneOrEmail || req.body.email || ""
  ).trim();

  if (!name) return res.status(400).send('Missing name');
  if (!phoneOrEmail) return res.status(400).send('Missing phone or email');
  if (!password) return res.status(400).send('Missing password');
  if (!business) return res.status(400).send('Missing business');

  let authEmail;
  let profileEmail = "";
  let profilePhone = "";

  if (phoneOrEmail.includes("@")) {
    authEmail = phoneOrEmail;
    profileEmail = phoneOrEmail;
  } else {
    const digits = normalizePhoneDigitsForDerivedEmail(phoneOrEmail);
    if (digits.length < 10) {
      return res.status(400).send('Invalid phone number');
    }
    authEmail = `${digits}@hesabumauzo.app`;
    profilePhone = `+${digits}`;
  }

  try {
    const userRecord = await auth.createUser({
      email: authEmail,
      password,
      displayName: name,
    });

    const userId = userRecord.uid;
    const userData = {
      id: userId,
      email: profileEmail,
      role: role || "employee",
      phone: profilePhone,
      name,
      password: String(password),
      maxBusiness: 2,
      business: [business],
      image: "",
      date: new Date(),
    };

    await firestore.collection("gmanusers").doc(userId).set(userData);
    await firestore
      .collection("employees")
      .doc(business)
      .collection("userEmployees")
      .doc(userId)
      .set(userData);

    return res.status(201).send({ message: "User created", userId });
  } catch (error) {
    console.error("Error:", error);
    if (error.code === "auth/email-already-exists") {
      return res.status(400).send("Email exists");
    }
    if (error.code === "auth/weak-password") {
      return res.status(400).send("Weak password");
    }
    return res.status(500).send("Server error");
  }
});

exports.registerUserWithBusiness = onCall(async (data, context) => {
  try {
    // Optional: Check if the user is authenticated
    if (!context.auth) {
      throw new HttpsError('unauthenticated', 'User must be authenticated to register a business.');
    }

    const {
      name,
      email,
      phone,
      password,
      business,
      mainCurrency,
      secondaryCurrency,
      shopCountry,
      shopCity,
      shopStreet,
    } = data;

    if (!name || !email || !password || !business || !mainCurrency) {
      throw new HttpsError('invalid-argument', 'Missing required fields.');
    }

    // ✅ Create Firebase Auth user
    const userRecord = await admin.auth().createUser({
      email,
      password,
      displayName: name,
      phoneNumber: phone || undefined,
    });

    const userId = userRecord.uid;

    // ✅ Create a new business doc
    const businessRef = admin.firestore().collection('businesses').doc();
    const businessId = businessRef.id;
    const uniqueStoreId = `${businessId}_${Date.now()}`;
    const co = (shopCountry || "").toString().trim();
    const shopLoc = {
      shopCountry: co || "Tanzania",
      shopCity: (shopCity || "").toString().trim(),
      shopStreet: (shopStreet || "").toString().trim(),
    };

    await businessRef.set({
      name: business,
      email,
      phone,
      subscriptionStatus: 'subscription_ontrial',
      tin: 'TIN',
      categories: [],
      manufacturer: [],
      location: [],
      debtEnabled: true,
      discountPercent: 10,
      mainCurrency,
      reset_time: admin.firestore.FieldValue.serverTimestamp(),
      expireWarning: 30,
      allowSalesView: true,
      secondaryCurrency,
      date: admin.firestore.FieldValue.serverTimestamp(),
      id: businessId,
      ownerId: userId,
      reserve: 0.0,
      additionalDouble1: 0.0,
      additionalDouble2: 0.0,
      additionalString1: 'true',
      additionalString2: uniqueStoreId,
      additionalList1: [],
      additionalList2: [],
      ...shopLoc,
    });

    // ✅ Add user to 'gmanusers'
    await admin.firestore().collection('gmanusers').doc(userId).set({
      id: userId,
      email,
      role: 'owner',
      phone,
      name,
      maxBusiness: 2,
      business: [businessId],
      image: '',
      date: admin.firestore.FieldValue.serverTimestamp(),
      // password field removed for security
    });

    // ✅ Add user to employees subcollection
    await admin.firestore()
      .collection('employees')
      .doc(businessId)
      .collection('userEmployees')
      .doc(userId)
      .set({
        id: userId,
        email,
        role: 'owner',
        phone,
        name,
        maxBusiness: 2,
        business: [businessId],
        image: '',
        date: admin.firestore.FieldValue.serverTimestamp(),
        // password field removed for security
      }, { merge: true });

    // ✅ Return a success response
    return {
      success: true,
      message: 'User and business created successfully.',
      userId,
      businessId,
    };

  } catch (error) {
    console.error('Error in registerUserWithBusiness:', error);
    throw new HttpsError('internal', error.message || 'Unknown error occurred');
  }
});



exports.checkSubscriptionStatusBusiness = onSchedule(
  { schedule: "every 24 hours" },
  async (event) => {
    const businessesRef = firestore.collection('businesses');
    const now = admin.firestore.Timestamp.now();
    const month = 30 * 86400;

    try {
      const snapshot = await businessesRef.get();
      if (snapshot.empty) return;

      const updates = [];
      for (const doc of snapshot.docs) {
        const business = doc.data();
        // Trial logic
        if (!business.paid) {
          if (!business.trialStart) {
            updates.push(doc.ref.update({ trialStart: now }));
          } else {
            const trialDuration = now.seconds - business.trialStart.seconds;
            const status = trialDuration > month ? 'trial_expired' : 'subscription_ontrial';
            updates.push(doc.ref.update({ subscriptionStatus: status }));
          }
        }
        // Paid logic
        if (business.paid && business.paymentStart && business.paymentLast) {
          const nowDate = now.toDate();
          const expired = nowDate < business.paymentStart.toDate() || nowDate > business.paymentLast.toDate();
          updates.push(doc.ref.update({
            paid: !expired,
            subscriptionStatus: expired ? 'subscription_ended' : 'subscription_ok'
          }));
        }
      }
      await Promise.all(updates);
      console.log('Business subscriptions updated');
    } catch (error) {
      console.error('Error:', error);
    }
  }
);


/**
 * Admin hub / support-reset: add or remove subscription days for every business with an email.
 * Full admins only (customer care is refused). Same renewal rules as paymentCallbackEmail2,
 * which stays open and unchanged because the payment gateway calls it.
 */
exports.adminAdjustSubscriptionDays = onCall({ region: "us-central1" }, async (request) => {
  const callerUid = await assertFullCommissionAdmin(request);
  const email = String((request.data || {}).email || "").trim();
  const businessId = String((request.data || {}).businessId || "").trim();
  const numberOfDays = parseFloat(String((request.data || {}).numberOfDays));

  if ((!email && !businessId) || !Number.isFinite(numberOfDays) || numberOfDays === 0) {
    throw new HttpsError(
      "invalid-argument",
      "Provide businessId or email, and a non-zero numberOfDays."
    );
  }
  if (Math.abs(numberOfDays) > 3650) {
    throw new HttpsError("invalid-argument", "numberOfDays must be between -3650 and 3650.");
  }

  let businessDocs = [];
  if (businessId) {
    const snap = await firestore.collection("businesses").doc(businessId).get();
    if (!snap.exists) {
      throw new HttpsError("not-found", `Business ${businessId} not found.`);
    }
    businessDocs = [snap];
  } else {
    // Prefer exact email, then lowercase — Firestore equality is case-sensitive.
    let businessesSnapshot = await firestore
      .collection("businesses")
      .where("email", "==", email)
      .get();
    if (businessesSnapshot.empty && email !== email.toLowerCase()) {
      businessesSnapshot = await firestore
        .collection("businesses")
        .where("email", "==", email.toLowerCase())
        .get();
    }
    if (businessesSnapshot.empty) {
      throw new HttpsError(
        "not-found",
        `No businesses found with email ${email}. Use the business id if the shop email is missing.`
      );
    }
    businessDocs = businessesSnapshot.docs;
  }

  const nowTs = admin.firestore.Timestamp.now();
  const now = nowTs.toDate();
  const reduceDays = numberOfDays < 0;
  const DAY_MS = 24 * 60 * 60 * 1000;

  await Promise.all(
    businessDocs.map((businessDoc) => {
      const business = businessDoc.data();

      if (reduceDays) {
        const existingPaymentLast = business.paymentLast ? business.paymentLast.toDate() : now;
        const paymentLastDate = new Date(existingPaymentLast.getTime() + numberOfDays * DAY_MS);
        const expired = paymentLastDate <= now;
        return businessDoc.ref.update({
          paid: !expired,
          subscriptionStatus: expired ? "subscription_ended" : "subscription_ok",
          paymentLast: admin.firestore.Timestamp.fromDate(paymentLastDate),
        });
      }

      // Start from the latest of: now, paid expiry, trial expiry (trialStart + 30 days).
      const existingPaymentLast = business.paymentLast ? business.paymentLast.toDate() : null;
      const trialStart = business.trialStart ? business.trialStart.toDate() : null;
      const trialExpiry = trialStart ? new Date(trialStart.getTime() + 30 * DAY_MS) : null;
      let startDate = now;
      if (existingPaymentLast && existingPaymentLast > startDate) startDate = existingPaymentLast;
      if (trialExpiry && trialExpiry > startDate) startDate = trialExpiry;

      return businessDoc.ref.update({
        paid: true,
        subscriptionStatus: "subscription_ok",
        paymentStart: nowTs,
        paymentLast: admin.firestore.Timestamp.fromDate(
          new Date(startDate.getTime() + numberOfDays * DAY_MS)
        ),
      });
    })
  );

  if (!reduceDays) {
    try {
      await recordReferralPaymentEventsForDocs(businessDocs, nowTs, numberOfDays);
    } catch (referralErr) {
      // Subscription was already extended — do not fail the admin action for commission logging.
      console.error(
        "[adminAdjustSubscriptionDays] referral logging failed",
        referralErr
      );
    }
  }
  const label = businessId || email;
  console.log(
    `[adminAdjustSubscriptionDays] caller=${callerUid} target=${label} days=${numberOfDays}`
  );

  return {
    success: true,
    message: reduceDays
      ? `Reduced ${Math.abs(numberOfDays)} day(s) for ${label}`
      : `Added ${numberOfDays} day(s) for ${label}`,
  };
});

exports.paymentCallbackEmail2 = onRequest(
  {
    cors: [
      "https://hesabumauzo.co.tz",
      "https://biashara.hesabumauzo.co.tz",
      "https://hesabumauzo.web.app",
      "https://hesabumauzo.firebaseapp.com",
      "http://localhost:5000",
      "http://127.0.0.1:5000",
    ],
    region: "us-central1",
  },
  async (req, res) => {
    // Handle preflight (OPTIONS) request
    if (req.method === "OPTIONS") {
      res.set("Access-Control-Allow-Methods", "GET");
      res.set("Access-Control-Allow-Headers", "Content-Type");
      return res.status(204).send(""); // No Content
    }

    try {
      // Ensure CORS headers are set for all responses
      res.set("Access-Control-Allow-Origin", req.headers.origin || "https://hesabumauzo.co.tz");

      const email = req.query.email;
      const numberOfDays = parseFloat(String(req.query.numberOfDays));

      // Validate inputs
      if (!email || !Number.isFinite(numberOfDays) || numberOfDays === 0) {
        console.error("Missing or invalid parameters", { email, numberOfDays });
        return res.status(400).json({
          error: "Missing or invalid email or numberOfDays parameter.",
        });
      }
      if (Math.abs(numberOfDays) > 3650) {
        return res.status(400).json({
          error: "numberOfDays must be between -3650 and 3650.",
        });
      }

      // Search for businesses by email
      const businessesSnapshot = await firestore
        .collection("businesses")
        .where("email", "==", email)
        .get();

      if (businessesSnapshot.empty) {
        console.log(`No businesses found with email ${email}`);
        return res.status(404).json({
          error: `No businesses found with email ${email}`,
        });
      }

      const nowTs = admin.firestore.Timestamp.now();
      const reduceDays = numberOfDays < 0;

      // Update businesses with fair renewal logic
      const updatePromises = businessesSnapshot.docs.map((businessDoc) => {
        const business = businessDoc.data();
        const now = nowTs.toDate();

        if (reduceDays) {
          const existingPaymentLast = business.paymentLast
            ? business.paymentLast.toDate()
            : now;
          const paymentLastDate = new Date(
            existingPaymentLast.getTime() + numberOfDays * 24 * 60 * 60 * 1000
          );
          const expired = paymentLastDate <= now;
          return businessDoc.ref.update({
            paid: !expired,
            subscriptionStatus: expired ? "subscription_ended" : "subscription_ok",
            paymentLast: admin.firestore.Timestamp.fromDate(paymentLastDate),
          });
        }
        
        // Check paid subscription end date
        const existingPaymentLast = business.paymentLast ? business.paymentLast.toDate() : null;
        
        // Check trial end date (trialStart + 30 days)
        const trialStart = business.trialStart ? business.trialStart.toDate() : null;
        const trialExpiry = trialStart ? new Date(trialStart.getTime() + 30 * 24 * 60 * 60 * 1000) : null;
        
        // Determine start date: use the latest of now, paid expiry, or trial expiry
        let startDate = now;
        
        // Check if paid subscription extends beyond current startDate
        if (existingPaymentLast && existingPaymentLast > startDate) {
          startDate = existingPaymentLast;
        }
        
        // Check if trial extends beyond current startDate (could be later than paid)
        if (trialExpiry && trialExpiry > startDate) {
          startDate = trialExpiry;
        }
        
        const paymentLast = admin.firestore.Timestamp.fromDate(
          new Date(startDate.getTime() + numberOfDays * 24 * 60 * 60 * 1000)
        );

        return businessDoc.ref.update({
          paid: true,
          subscriptionStatus: "subscription_ok",
          paymentStart: nowTs,
          paymentLast,
        });
      });

      await Promise.all(updatePromises);
      if (!reduceDays) {
        await recordReferralPaymentEventsForDocs(
          businessesSnapshot.docs,
          nowTs,
          numberOfDays
        );
      }
      console.log(`Updated businesses with email ${email}`);

      return res.status(200).json({
        success: true,
        message: reduceDays
          ? `Reduced ${Math.abs(numberOfDays)} day(s) for ${email}`
          : `Added ${numberOfDays} day(s) for ${email}`,
      });
    } catch (error) {
      console.error("Error in paymentCallbackEmail2:", error);
      res.set("Access-Control-Allow-Origin", req.headers.origin || "https://hesabumauzo.co.tz");
      return res.status(500).json({
        error: `Internal server error: ${error.message}`,
      });
    }
  }
);

exports.paymentCallbackEmail = onRequest(async (req, res) => {
  const callbackData = req.body; // ✅ FIXED: use `req`, not `request`
  const additionalProps = callbackData.additionalProperties || {};

  const numberOfDays = parseFloat(String(additionalProps.numberOfDays));
  const email = additionalProps.email;
  const status = (callbackData.transactionstatus || '').toLowerCase();

  if (status !== 'success') {
    console.log(`Payment status is not success: ${status}`);
    res.status(400).send('Payment not successful.');
    return;
  }

  // SMS credit packs: money is ours; gateway is paid separately.
  try {
    const wasSms = await applySmsPaymentFromCallback(
      firestore,
      admin,
      additionalProps,
      {
        amount: callbackData.amount || callbackData.transamount,
        transactionId:
          callbackData.transactionId ||
          callbackData.reference ||
          callbackData.externalId,
      }
    );
    if (wasSms) {
      console.log(
        `SMS credits added for business ${additionalProps.businessId}`
      );
      res.status(200).send('SMS credits processed');
      return;
    }
  } catch (smsPayErr) {
    console.error('Error applying SMS payment callback:', smsPayErr);
    res.status(500).send('Error processing SMS payment.');
    return;
  }

  const businessIdFromProps = String(additionalProps.businessId || "").trim();

  if ((!email && !businessIdFromProps) || !Number.isFinite(numberOfDays)) {
    console.log("Missing email/businessId or numberOfDays");
    res.status(400).send('Missing required fields.');
    return;
  }

  try {
    let docs = [];
    if (businessIdFromProps) {
      const one = await firestore.collection("businesses").doc(businessIdFromProps).get();
      if (one.exists) docs = [one];
    }
    if (docs.length === 0 && email) {
      let snapshot = await firestore
        .collection("businesses")
        .where("email", "==", email)
        .get();
      if (snapshot.empty && email !== String(email).toLowerCase()) {
        snapshot = await firestore
          .collection("businesses")
          .where("email", "==", String(email).toLowerCase())
          .get();
      }
      docs = snapshot.docs;
    }

    if (docs.length === 0) {
      console.log(`No businesses found for payment callback`, {
        email,
        businessIdFromProps,
      });
      res.status(404).send('No businesses found.');
      return;
    }

    const paymentStart = admin.firestore.Timestamp.now();

    const updatePromises = docs.map((businessDoc) => {
      const business = businessDoc.data();
      const now = paymentStart.toDate();

      const existingPaymentLast = business.paymentLast ? business.paymentLast.toDate() : null;

      const trialStart = business.trialStart ? business.trialStart.toDate() : null;
      const trialExpiry = trialStart ? new Date(trialStart.getTime() + 30 * 24 * 60 * 60 * 1000) : null;

      let startDate = now;

      if (existingPaymentLast && existingPaymentLast > startDate) {
        startDate = existingPaymentLast;
      }

      if (trialExpiry && trialExpiry > startDate) {
        startDate = trialExpiry;
      }

      const paymentLast = admin.firestore.Timestamp.fromDate(
        new Date(startDate.getTime() + (numberOfDays * 24 * 60 * 60 * 1000))
      );

      return businessDoc.ref.update({
        paid: true,
        subscriptionStatus: 'subscription_ok',
        paymentStart: paymentStart,
        paymentLast: paymentLast
      });
    });

    await Promise.all(updatePromises);
    try {
      await recordReferralPaymentEventsForDocs(docs, paymentStart, numberOfDays);
    } catch (referralErr) {
      console.error("[paymentCallbackEmail] referral logging failed", referralErr);
    }
    console.log(`Updated businesses for payment`, {
      email,
      businessIdFromProps,
      count: docs.length,
    });
    res.status(200).send(`Payment processed for ${email || businessIdFromProps}`);
  } catch (error) {
    console.error('Error in paymentCallbackEmail:', error);
    res.status(500).send('Error processing payment.');
  }
});


exports.resetProductQuantities = onRequest(async (req, res) => {
  const origin = req.headers.origin;
  const allowedOrigins = [
    "https://hesabumauzo.co.tz",
    "https://biashara.hesabumauzo.co.tz",
    "http://localhost:5000",
    "http://localhost:8080",
    "http://localhost:5173"
  ];
  if (origin && allowedOrigins.includes(origin)) {
    res.set("Access-Control-Allow-Origin", origin);
  }
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    return res.status(204).send("");
  }
 const profile = req.query.profile || req.query.business;  // Get the profile from the query parameter

    if (!profile) {
        console.error('Missing profile parameter');
        return res.status(400).send('Missing profile parameter');
    }

    const userProductsRef = admin.firestore().collection('products').doc(profile).collection('userProducts');

    try {
        const querySnapshot = await userProductsRef.get();

        const promises = querySnapshot.docs.map(doc => {
            const data = doc.data();
            if (data && data.hasOwnProperty('quantity')) {
                const quantity = data['quantity'];
                return doc.ref.update({ total: quantity });
            } else {
                return Promise.resolve();
            }
        });

        await Promise.all(promises);

        console.log('Product quantities successfully updated.');

        // Set the reset_time in the user's document
        const userRef = admin.firestore().collection('users').doc(profile);
        console.log(`Updating reset_time for user: ${profile}`);
        await userRef.update({
            reset_time: admin.firestore.Timestamp.now()
        });
        console.log('Reset time successfully updated.');

        res.status(200).send('Product quantities and reset time successfully updated.');
    } catch (error) {
        console.error('Error updating product quantities and reset time:', error.message);
        res.status(500).send('Error updating product quantities and reset time');
    }
});

exports.resetBusinessResetTime = onRequest(async (req, res) => {
    const profile = req.query.profile;  // Get the profile from the query parameter

    if (!profile) {
        console.error('Missing profile parameter');
        return res.status(400).send('Missing profile parameter');
    }

    // Reference to the business document in the 'businesses' collection
    const businessRef = admin.firestore().collection('businesses').doc(profile);

    try {
        // Update the reset_time field to the current timestamp
        console.log(`Updating reset_time for business: ${profile}`);
        await businessRef.update({
            reset_time: admin.firestore.Timestamp.now()
        });
        console.log('Reset time successfully updated.');

        res.status(200).send('Business reset time successfully updated.');
    } catch (error) {
        console.error('Error updating reset time:', error.message);
        res.status(500).send('Error updating reset time');
    }
});

// One-time migration function to fix paid users stuck in trial status
exports.fixPaidTrialUsers = onRequest(
  {
    cors: ["https://hesabumauzo.co.tz", "https://biashara.hesabumauzo.co.tz"],
    region: "us-central1",
  },
  async (req, res) => {
    // Handle preflight (OPTIONS) request
    if (req.method === "OPTIONS") {
      res.set("Access-Control-Allow-Methods", "GET, POST");
      res.set("Access-Control-Allow-Headers", "Content-Type");
      return res.status(204).send("");
    }

    try {
      console.log('=== Starting Paid Trial Users Migration ===');
      
      const businessesRef = firestore.collection('businesses');
      const snapshot = await businessesRef.get();
      
      if (snapshot.empty) {
        console.log('No businesses found in database');
        return res.status(200).json({
          success: true,
          message: 'No businesses found',
          fixed: 0,
          details: []
        });
      }

      const fixedBusinesses = [];
      const updates = [];
      
      for (const doc of snapshot.docs) {
        const business = doc.data();
        const businessId = doc.id;
        
        // Find businesses with payment data but still on trial status
        if (business.paymentStart && 
            business.paymentLast && 
            business.subscriptionStatus === 'subscription_ontrial') {
          
          console.log(`Found business stuck in trial: ${businessId}`);
          console.log(`- Email: ${business.email || 'N/A'}`);
          console.log(`- Business Name: ${business.name || 'N/A'}`);
          console.log(`- Payment Start: ${business.paymentStart.toDate()}`);
          console.log(`- Payment Last: ${business.paymentLast.toDate()}`);
          
          // Update to subscription_ok and set paid flag
          updates.push(
            doc.ref.update({
              subscriptionStatus: 'subscription_ok',
              paid: true
            })
          );
          
          fixedBusinesses.push({
            businessId: businessId,
            businessName: business.name || 'N/A',
            email: business.email || 'N/A',
            paymentStart: business.paymentStart.toDate().toISOString(),
            paymentLast: business.paymentLast.toDate().toISOString()
          });
        }
      }
      
      // Execute all updates
      if (updates.length > 0) {
        await Promise.all(updates);
        console.log(`Successfully fixed ${updates.length} businesses`);
      } else {
        console.log('No businesses needed fixing');
      }
      
      return res.status(200).json({
        success: true,
        message: `Migration completed. Fixed ${fixedBusinesses.length} businesses.`,
        fixed: fixedBusinesses.length,
        details: fixedBusinesses
      });
      
    } catch (error) {
      console.error('Error in fixPaidTrialUsers:', error);
      return res.status(500).json({
        success: false,
        error: error.message,
        message: 'Migration failed'
      });
    }
  }
);

async function executeLargeBatchWrite(productUpdates) {
  const batchSize = 500;
  const totalUpdates = productUpdates.length;
  for (let i = 0; i < totalUpdates; i += batchSize) {
    const batch = firestore.batch();
    const chunk = productUpdates.slice(i, i + batchSize);
    for (const update of chunk) {
      const { businessId, productId, productData } = update;
      const docRef = firestore
        .collection('products')
        .doc(businessId)
        .collection('userProducts')
        .doc(productId);
      batch.set(docRef, productData, { merge: true });
    }
    await batch.commit();
    console.log(`Batch ${Math.floor(i / batchSize) + 1} committed successfully.`);
  }
}
exports.dailyProductReport = onSchedule(
  { schedule: "every 24 hours" },
  async (context) => {
    try {
      // Fetch only businesses with subscriptionStatus = "subscription_ok"
      const businessesSnapshot = await firestore
        .collection('businesses')
        .where('subscriptionStatus', '==', 'subscription_ok')
        .get();

      const currentReportDate = new Date();

      for (const businessDoc of businessesSnapshot.docs) {
        const businessId = businessDoc.id;

        // Get all products for this business.
        const productsSnapshot = await firestore
          .collection('products')
          .doc(businessId)
          .collection('userProducts')
          .get();

        for (const productDoc of productsSnapshot.docs) {
          const productId = productDoc.id;
          const productData = productDoc.data();

          // Query for the previous day's report for this product.
          const previousReportQuery = await firestore
            .collection('productReports')
            .doc(businessId)
            .collection('userReports')
            .where('productId', '==', productId)
            .orderBy('reportDate', 'desc')
            .limit(1)
            .get();

          let openingQuantity = 0;
          let previousReportTimestamp = new Date(0);
          let breakdown = [];

          if (!previousReportQuery.empty) {
            // If previous report exists, use its final quantity and timestamp
            const previousReport = previousReportQuery.docs[0].data();
            openingQuantity = previousReport.finalQuantity;
            previousReportTimestamp = previousReport.reportDate.toDate();
          } else {
            // No previous report → no breakdown, use product's current quantity as opening quantity
            openingQuantity = productData.quantity || 0;
          }

          // Query all transactions for this product after the last report date
          const txnSnapshot = await firestore
            .collection('transactions')
            .doc(businessId)
            .collection('usersTransactions')
            .where('productId', '==', productId)
            .where('timestamp', '>', admin.firestore.Timestamp.fromDate(previousReportTimestamp))
            .orderBy('timestamp', 'asc')
            .get();

          if (!previousReportQuery.empty) {
            // Only process breakdown if there is a previous report
            let previousTotal = openingQuantity;

            txnSnapshot.forEach(doc => {
              const txn = doc.data();
              let change = txn.quantity - previousTotal;
              let newTotal = txn.quantity;

              breakdown.push({
                timestamp: txn.timestamp,
                transactionOrigin: txn.transactionOrigin,
                transactionType: txn.transactionType,
                change: change,
                previousTotal: previousTotal,
                newTotal: newTotal,
              });

              previousTotal = newTotal;
            });
          }

          // Save the report with Firestore auto-ID
          await firestore
            .collection('productReports')
            .doc(businessId)
            .collection('userReports')
            .add({
              businessId: businessId,
              productId: productId,
              reportDate: admin.firestore.Timestamp.fromDate(currentReportDate),
              openingQuantity: openingQuantity,
              breakdown: breakdown, // Empty if it's the first report
              finalQuantity: openingQuantity, // If no transactions, finalQuantity = openingQuantity
              productName: productData.name || "",
              productCategory: productData.category || "",
              productPrice: productData.price || 0
            });

          console.log(`Report generated for product ${productId} of business ${businessId}`);
        }
      }

      console.log('Daily product reports generated successfully.');
      return null;
    } catch (error) {
      console.error('Error generating daily product reports:', error);
      return null;
    }
  }
);



exports.syncProductsAcrossAllBusinesses = onRequest(async (req, res) => {
  const userId = req.body.userId;
  if (!userId) {
    return res.status(400).send({ error: "userId is required." });
  }
  try {
    // Step 1: Fetch the user's businesses.
    const userDoc = await firestore.collection('gmanusers').doc(userId).get();
    if (!userDoc.exists) {
      return res.status(404).send({ error: "User not found." });
    }
    const userData = userDoc.data();
    const businessList = userData.business || [];
    if (businessList.length === 0) {
      return res.status(400).send({ error: "User is not associated with any businesses." });
    }

    // Step 2: Collect all products across all businesses.
    const allProducts = new Map(); // Map<productId, productData>
    const businessProducts = {};   // Object mapping businessId -> array of product IDs

    for (const businessId of businessList) {
      const productsSnapshot = await firestore
        .collection('products')
        .doc(businessId)
        .collection('userProducts')
        .get();
      const productsInBusiness = [];
      productsSnapshot.forEach(doc => {
        const productData = doc.data();
        const productId = doc.id;
        productsInBusiness.push(productId);
        // Save unique product data if not already stored.
        if (!allProducts.has(productId)) {
          allProducts.set(productId, productData);
        }
      });
      businessProducts[businessId] = productsInBusiness;
    }

    // Step 3: Prepare missing product data for batch writes.
    const batchUpdates = [];
    for (const businessId of businessList) {
      const productsInBusiness = businessProducts[businessId] || [];
      for (const [productId, productData] of allProducts.entries()) {
        if (!productsInBusiness.includes(productId)) {
          // Product missing in this business; prepare an update with quantity 0.
          batchUpdates.push({
            businessId: businessId,
            productId: productId,
            productData: {
              ...productData,
              owner: businessId,
              businessId: businessId,
              quantity: 0,
            }
          });
        }
      }
    }

    // Step 4: Execute batch updates.
    await executeLargeBatchWrite(batchUpdates);
    return res.status(200).send({ success: true, message: "Products synchronized across all businesses." });
  } catch (error) {
    console.error("Error synchronizing products:", error);
    return res.status(500).send({ error: `Error synchronizing products: ${error.message}` });
  }
});


exports.saveProductToUserStore = onRequest(async (req, res) => {
  const origin = req.headers.origin;
  const allowedOrigins = [
    "https://hesabumauzo.co.tz",
    "https://biashara.hesabumauzo.co.tz",
    "http://localhost:5000",
    "http://localhost:8080",
    "http://localhost:5173"
  ];
  if (origin && allowedOrigins.includes(origin)) {
    res.set("Access-Control-Allow-Origin", origin);
  }
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    return res.status(204).send("");
  }
  const {
    id,
    storeId,
    businessId,
    manufacturer,
    name,
    details,
    location,
    buyingPrice,
    understock,
    code,
    price,
    quantity,
    category,
    imageUrl,
    expireDate, // New field
    reserveString1,
    reserveString2,
    reserveDouble1,
    reserveDouble2,
    reserveList1,
    reserveList2,
  } = req.body;

  // Ensure required fields are present
  if (!id || !storeId || !businessId || !name || !buyingPrice || !price) {
    return res.status(400).send({
      error: "id, storeId, businessId, name, buyingPrice, and price are required fields.",
    });
  }

  try {
    // Parse expireDate as Firestore Timestamp if provided
    let parsedExpireDate = null;
    if (expireDate) {
      parsedExpireDate = new Date(expireDate); // Convert string to Date
      if (isNaN(parsedExpireDate)) {
        return res.status(400).send({ error: "Invalid expireDate format." });
      }
    }

    // Create a reference to the product document within the specific store using the provided id
    const productRef = admin
      .firestore()
      .collection("store")
      .doc(storeId)
      .collection("userStore")
      .doc(id); // Use the provided id for the product document

    // Prepare product data with storeId included
    const productData = {
      id: id,
      storeId: storeId, // Include the storeId field in product data
      owner: businessId,
      businessId: businessId,
      manufacturer: manufacturer || "",
      name: name,
      details: details || "",
      location: location || "",
      buyingPrice: buyingPrice,
      understock: parseInt(understock || "10", 10),
      code: code || "",
      price: price,
      quantity: 0, // FIXED: Store should start with zero quantity
      total: 0, // FIXED: Store should start with zero total
      category: category || "",
      image: imageUrl || "",
      expireDate: parsedExpireDate ? admin.firestore.Timestamp.fromDate(parsedExpireDate) : null, // Save as Firestore Timestamp

      // New fields with default values
      storeQuantity: 0, // Default store quantity set to 0
      reserveString1: reserveString1 || "", // Default empty string for reserveString1
      reserveString2: reserveString2 || "", // Default empty string for reserveString2
      reserveDouble1: reserveDouble1 || 0.0, // Default value for reserveDouble1
      reserveDouble2: reserveDouble2 || 0.0, // Default value for reserveDouble2
      reserveList1: reserveList1 || [], // Default empty list for reserveList1
      reserveList2: reserveList2 || [], // Default empty list for reserveList2
    };

    // Save product data to Firestore
    await productRef.set(productData);

    return res.status(200).send({
      success: true,
      message: "Product saved to userStore within store collection.",
      data: productData,
    });
  } catch (error) {
    console.error("Error saving product to userStore:", error);
    return res.status(500).send({ error: `Failed to save product: ${error.message}` });
  }
});



// Localization messages (English and Swahili)
const messages = {
  en: {
    welcome: (name, business) => `Hi ${name || 'there'}! Welcome to ${business} 🎉\nPlease select an option by replying with the number:\n1. Get Product Price\n2. Add to Cart\n3. List Products\n4. Show Cart\n5. Help`,
    selectBusiness: 'Multiple businesses found. Please select one by replying with the number:\n',
    noBusiness: 'Sorry, no registered businesses found for this number.',
    productNotFound: (productName, suggestions) => `Sorry, we couldn't find the product: ${productName}\n${suggestions}\n\nReply with:\n0. Go Back`,
    productDetails: (product) => `Product: ${product.name}\nPrice: ${product.price} TZS\nDescription: ${product.details || 'No description available'}\nReply with:\n1. Add to Cart\n2. Give Feedback\n0. Go Back`,
    addedToCart: (productName) => `${productName} has been added to your cart! ✅\nReply "4" to view your cart.`,
    cartEmpty: 'Your cart is empty.\nReply with:\n0. Go Back',
    cartDetails: (items, total) => `Your Cart:\n\n${items}\nTotal: ${total} TZS\nReply with:\n1. Checkout\n2. Clear Cart\n0. Go Back`,
    noProducts: 'No products available at the moment.\nReply with:\n0. Go Back',
    productList: 'Available Products:\n\n',
    help: (business) => `I'm here to help you with ${business}!\nReply with the number:\n1. Check product prices\n2. Add items to your cart\n3. List available products\n4. View your cart\n0. Go Back`,
    error: (suggestions) => `Sorry, I didn't understand that. Did you mean: ${suggestions.join(' or ')}?\nReply with:\n5. Help\n0. Go Back`,
    enterProductName: 'Please enter the product name (e.g., "iPhone").\nReply with:\n0. Go Back',
    feedbackPrompt: 'How was your experience with this product?\nReply with:\n1. Satisfied\n2. Not Satisfied\n0. Go Back',
    feedbackSuccess: 'Thank you for your feedback! ✅',
    checkoutPrompt: 'Would you like to proceed to checkout?\nReply with:\n1. Yes\n2. No\n0. Go Back',
    checkoutSuccess: 'Thank you for your purchase! Your order has been placed successfully. ✅',
    checkoutFailed: 'Sorry, there was an error processing your payment. Please try again.\nReply with:\n0. Go Back',
    errorProcessing: 'Sorry, there was an error processing your request. Please try again.\nReply with:\n0. Go Back',
    imageSendingFailed: 'Here are the product details (image unavailable):\n',
    sessionExpired: 'Your session has expired due to inactivity. Lets start over!\nReply with:\n1. Get Product Price\n2. Add to Cart\n3. List Products\n4. Show Cart\n5. Help',
  },
  sw: {
    welcome: (name, business) => `Habari ${name || 'yako'}! Karibu ${business} 🎉\nTafadhali chagua kwa kujibu na nambari:\n1. Pata Bei ya Bidhaa\n2. Ongeza kwenye Kikapu\n3. Orodhesha Bidhaa\n4. Angalia Kikapu\n5. Msaada`,
    selectBusiness: 'Biashara nyingi zimepatikana. Tafadhali chagua moja kwa kujibu na nambari:\n',
    noBusiness: 'Samahani, hakuna Biashara zilizosajiliwa kwa namba hii.',
    productNotFound: (productName, suggestions) => `Samahani, hatukuweza kupata bidhaa: ${productName}\n${suggestions}\n\nJibu na:\n0. Rudi Nyuma`,
    productDetails: (product) => `Bidhaa: ${product.name}\nBei: ${product.price} TZS\nMaelezo: ${product.details || 'Hakuna maelezo yanayopatikana'}\nJibu na:\n1. Ongeza kwenye Kikapu\n2. Toa Maoni\n0. Rudi Nyuma`,
    addedToCart: (productName) => `${productName} imeongezwa kwenye kikapu chako! ✅\nJibu "4" kuona kikapu chako.`,
    cartEmpty: 'Kikapu chako ni tupu.\nJibu na:\n0. Rudi Nyuma',
    cartDetails: (items, total) => `Kikapu Chako:\n\n${items}\nJumla: ${total} TZS\nJibu na:\n1. Maliza Ununuzi\n2. Futa Kikapu\n0. Rudi Nyuma`,
    noProducts: 'Hakuna bidhaa zinazopatikana kwa sasa.\nJibu na:\n0. Rudi Nyuma',
    help: (business) => `Niko hapa kukusaidia na ${business}!\nJibu na nambari:\n1. Angalia bei za bidhaa\n2. Ongeza bidhaa kwenye kikapu\n3. Orodhesha bidhaa zinazopatikana\n4. Angalia kikapu chako\n0. Rudi Nyuma`,
    error: (suggestions) => `Samahani, sikuweza kuelewa. Ulimaanisha: ${suggestions.join(' au ')}?\nJibu na:\n5. Msaada\n0. Rudi Nyuma`,
    enterProductName: 'Tafadhali andika jina la bidhaa (k.m., "iPhone").\nJibu na:\n0. Rudi Nyuma',
    feedbackPrompt: 'Uzoefu wako na bidhaa hii ulikuwaje?\nJibu na:\n1. Nimeridhika\n2. Sijaridhika\n0. Rudi Nyuma',
    feedbackSuccess: 'Asante kwa maoni yako! ✅',
    checkoutPrompt: 'Je, ungependa kuendelea na malipo?\nJibu na:\n1. Ndio\n2. Hapana\n0. Rudi Nyuma',
    checkoutSuccess: 'Asante kwa ununuzi wako! Agizo lako limefanikiwa. ✅',
    checkoutFailed: 'Samahani, kulikuwa na hitilafu wakati wa kulipia. Tafadhali jaribu tena.\nJibu na:\n0. Rudi Nyuma',
    errorProcessing: 'Samahani, kulikuwa na hitilafu katika kuchakata ombi lako. Tafadhali jaribu tena.\nJibu na:\n0. Rudi Nyuma',
    imageSendingFailed: 'Hapa kuna maelezo ya bidhaa (picha haipatikani):\n',
    sessionExpired: 'Muda wako umeisha kwa sababu ya kutokuwa na shughuli. Anza tena!\nJibu na:\n1. Pata Bei ya Bidhaa\n2. Ongeza kwenye Kikapu\n3. Orodhesha Bidhaa\n4. Angalia Kikapu\n5. Msaada',
  }
};

// Session timeout (10 minutes = 600,000 milliseconds)
const SESSION_TIMEOUT_MS = 600000;

// WhatsApp message handler
exports.handleWhatsAppMessage = onRequest(
  {
    cors: ["https://hesabumauzo.co.tz", "https://biashara.hesabumauzo.co.tz"],
    maxInstances: 10,
    timeoutSeconds: 60,
    memory: "256MiB"
  },
  async (req, res) => {
    console.log('Received WhatsApp message:', req.body);

    // Validate Twilio signature
    const twilioSignature = req.headers['x-twilio-signature'];
    const url = req.protocol + '://' + req.get('host') + req.originalUrl;
    const params = req.body;
    const isValidRequest = twilio.validateRequest(authToken, twilioSignature, url, params);

    //if (!isValidRequest) {
     // console.error('Invalid Twilio request');
     // return res.status(403).send('Invalid request');
   // }

    const { Body, From, ProfileName } = req.body;
    const customerPhone = From.replace('whatsapp:', '');
    const businessPhone = req.body.To?.replace('whatsapp:', '') || '';

    try {
      // Validate required fields
      if (!Body || !From || !req.body.To) {
        console.error('Missing required fields');
        throw new Error('Missing required fields');
      }

      // Get or initialize user state
      const userStateRef = admin.firestore().collection('userStates').doc(customerPhone);
      const userStateDoc = await userStateRef.get();
      let userState = userStateDoc.exists ? userStateDoc.data() : {
        lastInteraction: null,
        step: 'initial',
        language: 'en',
        cart: [],
        businessId: null
      };
      const lang = userState.language || 'en';

      // Handle session timeout
      if (userState.lastInteraction) {
        const lastInteractionTime = userState.lastInteraction.toMillis();
        const currentTime = Date.now();
        if (currentTime - lastInteractionTime > SESSION_TIMEOUT_MS) {
          if (Body.trim() !== '' && !['0','9'].includes(Body.trim())) {
            // User is responding to something - process their message normally
            console.log('Processing message after timeout');
          } else {
            await userStateRef.set({
              step: 'main_menu',
              language: lang,
              lastInteraction: admin.firestore.Timestamp.now()
            }, { merge: true });
            await sendWhatsAppMessage(From, messages[lang].sessionExpired);
            return res.status(200).send('OK');
          }
        }
      }

      // Find businesses associated with this number
      const businessesSnapshot = await admin.firestore()
        .collection('businesses')
        .where('phone', '==', businessPhone)
        .get();

      if (businessesSnapshot.empty) {
        await sendWhatsAppMessage(From, messages[lang].noBusiness);
        return res.status(200).send('OK');
      }

      // Business selection logic
      let selectedBusiness = null;
      let remainingMessage = Body.toLowerCase().trim();

      // Check for explicit business name in message
      for (const doc of businessesSnapshot.docs) {
        const business = doc.data();
        if (remainingMessage.startsWith(business.name.toLowerCase())) {
          selectedBusiness = { id: doc.id, data: business };
          remainingMessage = remainingMessage.slice(business.name.length).trim();
          break;
        }
      }

      // Handle multiple businesses
      if (!selectedBusiness && businessesSnapshot.size > 1) {
        if (userState.step === 'select_business' && /^\d+$/.test(remainingMessage)) {
          const businessIndex = parseInt(remainingMessage) - 1;
          if (businessIndex >= 0 && businessIndex < businessesSnapshot.docs.length) {
            selectedBusiness = {
              id: businessesSnapshot.docs[businessIndex].id,
              data: businessesSnapshot.docs[businessIndex].data()
            };
            remainingMessage = '';
          } else {
            await sendWhatsAppMessage(From, messages[lang].error(['select a valid number']));
            return res.status(200).send('OK');
          }
        } else {
          let businessList = messages[lang].selectBusiness;
          businessesSnapshot.forEach((doc, index) => {
            businessList += `${index + 1}. ${doc.data().name}\n`;
          });
          businessList += '\n0️⃣ Go Back\n9️⃣ Restart';
          await sendWhatsAppMessage(From, businessList);
          await userStateRef.set({
            step: 'select_business',
            lastInteraction: admin.firestore.Timestamp.now(),
            language: lang
          }, { merge: true });
          return res.status(200).send('OK');
        }
      } else if (!selectedBusiness && businessesSnapshot.size === 1) {
        selectedBusiness = {
          id: businessesSnapshot.docs[0].id,
          data: businessesSnapshot.docs[0].data()
        };
      }

      // Update user state with selected business
      if (selectedBusiness && userState.businessId !== selectedBusiness.id) {
        await userStateRef.update({ businessId: selectedBusiness.id });
        userState.businessId = selectedBusiness.id;
      }

      // Main state machine
      switch (userState.step) {
        case 'initial':
        case 'main_menu':
          await handleMainMenu(remainingMessage, selectedBusiness, From, ProfileName, userStateRef, lang);
          break;

        case 'awaiting_product_name':
          await handleProductNameInput(remainingMessage, userState, selectedBusiness, From, customerPhone, userStateRef, lang);
          break;

        case 'awaiting_product_selection':
          await handleProductSelection(remainingMessage, selectedBusiness, From, userStateRef, lang);
          break;

        case 'awaiting_product_details':
          await handleProductDetails(remainingMessage, userState, selectedBusiness, From, customerPhone, userStateRef, lang);
          break;

        case 'awaiting_cart_action':
          await handleCartAction(remainingMessage, selectedBusiness, From, customerPhone, userStateRef, lang);
          break;

        case 'awaiting_checkout_confirmation':
          await handleCheckoutConfirmation(remainingMessage, selectedBusiness, From, customerPhone, userStateRef, lang);
          break;

        case 'checkout_complete':
          await handlePostCheckout(remainingMessage, selectedBusiness, From, customerPhone, userStateRef, lang);
          break;

        case 'awaiting_feedback':
          await handleFeedbackInput(remainingMessage, selectedBusiness, From, customerPhone, userStateRef, lang);
          break;

        default:
          await sendWhatsAppMessage(From, messages[lang].errorProcessing);
          await userStateRef.set({ step: 'initial' }, { merge: true });
      }

      res.status(200).send('OK');
    } catch (error) {
      console.error('Error processing message:', error);
      await sendWhatsAppMessage(From, `⚠️ Error: ${error.message}\n\n9️⃣ Restart`);
      res.status(500).send('Error');
    }
  }
);

// ==================== SUPPORTING FUNCTIONS ====================

async function handleMainMenu(message, business, from, profileName, userStateRef, lang) {
  if (message === '0' || message === '9') {
    await userStateRef.set({
      step: 'initial',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(profileName, business.data.name));
    return;
  }

  const options = {
    '1': async () => {
      await sendWhatsAppMessage(from, messages[lang].enterProductName);
      await userStateRef.set({
        step: 'awaiting_product_name',
        action: 'get_price',
        lastInteraction: admin.firestore.Timestamp.now()
      }, { merge: true });
    },
    '2': async () => {
      await sendWhatsAppMessage(from, messages[lang].enterProductName);
      await userStateRef.set({
        step: 'awaiting_product_name',
        action: 'add_to_cart',
        lastInteraction: admin.firestore.Timestamp.now()
      }, { merge: true });
    },
    '3': async () => {
      await handleProductListRequest(business.id, from, lang);
      await userStateRef.set({
        step: 'awaiting_product_selection',
        lastInteraction: admin.firestore.Timestamp.now()
      }, { merge: true });
    },
    '4': async () => {
      await handleCartOperation(null, 'show', business.id, from.replace('whatsapp:', ''), from, lang);
      await userStateRef.set({
        step: 'awaiting_cart_action',
        lastInteraction: admin.firestore.Timestamp.now()
      }, { merge: true });
    },
    '5': async () => {
      await handleHelpRequest(from, business.data.name, lang);
      await userStateRef.set({
        step: 'main_menu',
        lastInteraction: admin.firestore.Timestamp.now()
      }, { merge: true });
    }
  };

  if (options[message]) {
    await options[message]();
  } else {
    const suggestions = suggestCommand(message);
    await sendWhatsAppMessage(from, messages[lang].error(suggestions));
    await userStateRef.set({
      step: 'main_menu',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
  }
}

async function handleProductNameInput(message, userState, business, from, customerPhone, userStateRef, lang) {
  if (message === '0') {
    await userStateRef.set({
      step: 'main_menu',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
    return;
  }

  if (message === '9') {
    await userStateRef.set({
      step: 'initial',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
    return;
  }

  if (!message) {
    await sendWhatsAppMessage(from, messages[lang].enterProductName);
    return;
  }

  if (userState.action === 'get_price') {
    await handleProductPriceQuery(message, business.id, from, lang);
  } else if (userState.action === 'add_to_cart') {
    await handleCartOperation(message, 'add', business.id, customerPhone, from, lang);
  }

  await userStateRef.set({
    step: 'main_menu',
    lastInteraction: admin.firestore.Timestamp.now()
  }, { merge: true });
}

async function handleProductSelection(message, business, from, userStateRef, lang) {
  if (message === '0') {
    await userStateRef.set({
      step: 'main_menu',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
    return;
  }

  if (message === '9') {
    await userStateRef.set({
      step: 'initial',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
    return;
  }

  if (/^\d+$/.test(message)) {
    const productIndex = parseInt(message) - 1;
    const productsSnapshot = await admin.firestore()
      .collection('products')
      .doc(business.id)
      .collection('userProducts')
      .orderBy('name', 'asc')
      .limit(5)
      .get();

    const productDocs = productsSnapshot.docs;
    if (productIndex >= 0 && productIndex < productDocs.length) {
      const product = productDocs[productIndex].data();
      const message = messages[lang].productDetails(product);

      if (product.image) {
        await sendMediaMessage(from, product.image, message);
      } else {
        await sendWhatsAppMessage(from, message);
      }

      await userStateRef.set({
        step: 'awaiting_product_details',
        lastProduct: product.name,
        lastInteraction: admin.firestore.Timestamp.now()
      }, { merge: true });
    } else {
      await sendWhatsAppMessage(from, messages[lang].error(['select a valid number']));
    }
  } else {
    await sendWhatsAppMessage(from, messages[lang].error(['select a valid number']));
  }
}

async function handleProductDetails(message, userState, business, from, customerPhone, userStateRef, lang) {
  if (message === '0') {
    await handleProductListRequest(business.id, from, lang);
    await userStateRef.set({
      step: 'awaiting_product_selection',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    return;
  }

  if (message === '9') {
    await userStateRef.set({
      step: 'initial',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
    return;
  }

  if (message === '1') {
    await handleCartOperation(userState.lastProduct, 'add', business.id, customerPhone, from, lang);
    await userStateRef.set({
      step: 'main_menu',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
  } else if (message === '2') {
    await sendWhatsAppMessage(from, messages[lang].feedbackPrompt);
    await userStateRef.set({
      step: 'awaiting_feedback',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
  } else {
    await sendWhatsAppMessage(from, messages[lang].error(['select a valid option']));
  }
}

async function handleCartAction(message, business, from, customerPhone, userStateRef, lang) {
  if (message === '0') {
    await userStateRef.set({
      step: 'main_menu',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
    return;
  }

  if (message === '9') {
    await userStateRef.set({
      step: 'initial',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
    return;
  }

  if (message === '1') {
    await sendWhatsAppMessage(from, messages[lang].checkoutPrompt);
    await userStateRef.set({
      step: 'awaiting_checkout_confirmation',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
  } else if (message === '2') {
    await handleCartOperation(null, 'clear', business.id, customerPhone, from, lang);
    await userStateRef.set({
      step: 'main_menu',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
  } else {
    await sendWhatsAppMessage(from, messages[lang].error(['select a valid option']));
  }
}

async function handleCheckoutConfirmation(message, business, from, customerPhone, userStateRef, lang) {
  if (message === '0') {
    await handleCartOperation(null, 'show', business.id, customerPhone, from, lang);
    await userStateRef.set({
      step: 'awaiting_cart_action',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    return;
  }

  if (message === '9') {
    await userStateRef.set({
      step: 'initial',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
    return;
  }

  if (message === '1') {
    try {
      // In a real implementation, you would process payment here
      // This is a mock implementation
      await handleCheckout(business.id, customerPhone, from, lang);
      await userStateRef.set({
        step: 'checkout_complete',
        lastInteraction: admin.firestore.Timestamp.now()
      }, { merge: true });
    } catch (error) {
      await sendWhatsAppMessage(from, messages[lang].checkoutFailed);
      await userStateRef.set({
        step: 'awaiting_cart_action',
        lastInteraction: admin.firestore.Timestamp.now()
      }, { merge: true });
    }
  } else if (message === '2') {
    await userStateRef.set({
      step: 'awaiting_cart_action',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].checkoutCancelled);
  } else {
    await sendWhatsAppMessage(from, messages[lang].error(['select a valid option']));
  }
}

async function handlePostCheckout(message, business, from, customerPhone, userStateRef, lang) {
  if (message === '0') {
    await userStateRef.set({
      step: 'main_menu',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
    return;
  }

  if (message === '9') {
    await userStateRef.set({
      step: 'initial',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
    return;
  }

  if (message === '1') {
    await userStateRef.set({
      step: 'main_menu',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
  } else if (message === '2') {
    await handleViewReceipt(business.id, customerPhone, from, lang);
  } else {
    await sendWhatsAppMessage(from, messages[lang].error(['select a valid option']));
  }
}

async function handleFeedbackInput(message, business, from, customerPhone, userStateRef, lang) {
  if (message === '0') {
    await userStateRef.set({
      step: 'main_menu',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
    return;
  }

  if (message === '9') {
    await userStateRef.set({
      step: 'initial',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
    await sendWhatsAppMessage(from, messages[lang].welcome(null, business.data.name));
    return;
  }

  if (message.match(/^[1-2]$/)) {
    await handleFeedback(message, customerPhone, business.id, from, lang);
    await userStateRef.set({
      step: 'main_menu',
      lastInteraction: admin.firestore.Timestamp.now()
    }, { merge: true });
  } else {
    await sendWhatsAppMessage(from, messages[lang].error(['select a valid option']));
  }
}

// ==================== HELPER FUNCTIONS ====================

async function sendWhatsAppMessage(to, message) {
  try {
    console.log('Sending message to:', to);
    await client.messages.create({
      body: message,
      from: 'whatsapp:+14155238886',
      to: to
    });
    await new Promise(resolve => setTimeout(resolve, 1000)); // Rate limiting
  } catch (error) {
    console.error('Error sending message:', error);
    throw error;
  }
}

async function sendMediaMessage(to, mediaUrl, caption) {
  try {
    await client.messages.create({
      body: caption,
      from: 'whatsapp:+14155238886',
      to: to,
      mediaUrl: [mediaUrl]
    });
    await new Promise(resolve => setTimeout(resolve, 1000)); // Rate limiting
  } catch (error) {
    console.error('Error sending media:', error);
    await sendWhatsAppMessage(to, messages[lang].imageSendingFailed + caption);
  }
}

async function handleProductPriceQuery(productName, businessId, customerPhone, lang) {
  const productsSnapshot = await admin.firestore()
    .collection('products')
    .doc(businessId)
    .collection('userProducts')
    .orderBy('name', 'asc')
    .get();

  const matchingProduct = productsSnapshot.docs.find(doc =>
    doc.data().name?.toLowerCase().includes(productName.toLowerCase())
  );

  if (!matchingProduct) {
    const suggestions = productsSnapshot.docs
      .map(doc => doc.data().name)
      .filter(name => name.toLowerCase().startsWith(productName.toLowerCase().charAt(0)))
      .slice(0, 3);
    const suggestionMessage = suggestions.length > 0
      ? `Did you mean one of these? ${suggestions.join(', ')}`
      : 'No similar products found.';
    await sendWhatsAppMessage(customerPhone, messages[lang].productNotFound(productName, suggestionMessage));
    return;
  }

  const product = matchingProduct.data();
  const message = messages[lang].productDetails(product);
  if (product.image) {
    await sendMediaMessage(customerPhone, product.image, message);
  } else {
    await sendWhatsAppMessage(customerPhone, message);
  }
}

async function handleCartOperation(productName, action, businessId, customerPhone, from, lang) {
  const cartRef = admin.firestore()
    .collection('carts')
    .doc(businessId)
    .collection('userCarts')
    .doc(customerPhone);

  if (action === 'add') {
    const productSnapshot = await admin.firestore()
      .collection('products')
      .doc(businessId)
      .collection('userProducts')
      .get();

    const matchingProduct = productSnapshot.docs.find(doc =>
      doc.data().name?.toLowerCase().includes(productName.toLowerCase())
    );

    if (!matchingProduct) {
      const suggestions = productSnapshot.docs
        .map(doc => doc.data().name)
        .filter(name => name.toLowerCase().startsWith(productName.toLowerCase().charAt(0)))
        .slice(0, 3);
      const suggestionMessage = suggestions.length > 0
        ? `Did you mean one of these? ${suggestions.join(', ')}`
        : 'No similar products found.';
      await sendWhatsAppMessage(from, messages[lang].productNotFound(productName, suggestionMessage));
      return;
    }

    const product = matchingProduct.data();
    const cartDoc = await cartRef.get();

    if (!cartDoc.exists) {
      await cartRef.set({
        items: [{
          productId: matchingProduct.id,
          name: product.name,
          price: product.price,
          quantity: 1
        }],
        total: product.price,
        updatedAt: admin.firestore.Timestamp.now()
      });
    } else {
      const cart = cartDoc.data();
      const existingItem = cart.items.find(item => item.productId === matchingProduct.id);

      if (existingItem) {
        existingItem.quantity += 1;
      } else {
        cart.items.push({
          productId: matchingProduct.id,
          name: product.name,
          price: product.price,
          quantity: 1
        });
      }

      cart.total = cart.items.reduce((sum, item) => sum + (item.price * item.quantity), 0);
      cart.updatedAt = admin.firestore.Timestamp.now();

      await cartRef.update(cart);
    }

    await sendWhatsAppMessage(from, messages[lang].addedToCart(product.name));
  } else if (action === 'show') {
    const cartDoc = await cartRef.get();

    if (!cartDoc.exists || !cartDoc.data().items?.length) {
      await sendWhatsAppMessage(from, messages[lang].cartEmpty);
      return;
    }

    const cart = cartDoc.data();
    const items = cart.items.map(item =>
      `➡️ ${item.name} x${item.quantity} - ${item.price * item.quantity} TZS`
    ).join('\n');

    const message = `🛒 *Your Cart*\n\n${items}\n\n💵 *Total: ${cart.total} TZS*\n\n1️⃣ Checkout\n2️⃣ Clear Cart\n0️⃣ Go Back\n9️⃣ Restart`;
    await sendWhatsAppMessage(from, message);
  } else if (action === 'clear') {
    await cartRef.delete();
    await sendWhatsAppMessage(from, lang === 'en' ? '🛒 Your cart has been cleared.' : '🛒 Kikapu chako kimefutwa.');
  }
}

async function handleProductListRequest(businessId, customerPhone, lang) {
  const productsSnapshot = await admin.firestore()
    .collection('products')
    .doc(businessId)
    .collection('userProducts')
    .orderBy('name', 'asc')
    .limit(5)
    .get();

  if (productsSnapshot.empty) {
    await sendWhatsAppMessage(customerPhone, messages[lang].noProducts);
    return;
  }

  let message = messages[lang].productList;
  productsSnapshot.forEach((doc, index) => {
    const product = doc.data();
    message += `${index + 1}. ${product.name} - ${product.price} TZS${product.image ? ' 📷' : ''}\n`;
  });
  message += '\nReply with the number to get details:\n0️⃣ Go Back\n9️⃣ Restart';
  await sendWhatsAppMessage(customerPhone, message);
}

async function handleCheckout(businessId, customerPhone, from, lang) {
  const cartRef = admin.firestore()
    .collection('carts')
    .doc(businessId)
    .collection('userCarts')
    .doc(customerPhone);

  const cartDoc = await cartRef.get();
  if (!cartDoc.exists || !cartDoc.data().items?.length) {
    await sendWhatsAppMessage(from, messages[lang].cartEmpty);
    return;
  }

  const cart = cartDoc.data();
  const total = cart.total;

  try {
    // In a real implementation, you would process payment here
    // This is a mock implementation
    await admin.firestore()
      .collection('sales')
      .doc(businessId)
      .collection('userSales')
      .add({
        customerPhone,
        items: cart.items,
        total,
        date: admin.firestore.Timestamp.now(),
        status: 'completed'
      });

    await cartRef.delete();
    await sendWhatsAppMessage(from, messages[lang].checkoutSuccess);
  } catch (error) {
    console.error('Checkout error:', error);
    await sendWhatsAppMessage(from, messages[lang].checkoutFailed);
    throw error;
  }
}

async function handleFeedback(message, customerPhone, businessId, from, lang) {
  const feedback = message === '1' ? 'Satisfied' : 'Not Satisfied';
  await admin.firestore()
    .collection('feedback')
    .doc(businessId)
    .collection('userFeedback')
    .add({
      customerPhone,
      feedback,
      timestamp: admin.firestore.Timestamp.now()
    });

  await sendWhatsAppMessage(from, messages[lang].feedbackSuccess);
}

async function handleViewReceipt(businessId, customerPhone, from, lang) {
  const salesSnapshot = await admin.firestore()
    .collection('sales')
    .doc(businessId)
    .collection('userSales')
    .where('customerPhone', '==', customerPhone)
    .orderBy('date', 'desc')
    .limit(1)
    .get();

  if (salesSnapshot.empty) {
    await sendWhatsAppMessage(from, messages[lang].errorProcessing);
    return;
  }

  const sale = salesSnapshot.docs[0].data();
  const items = sale.items.map(item =>
    `➡️ ${item.name} x${item.quantity} - ${item.price * item.quantity} TZS`
  ).join('\n');

  const receiptMessage = `📋 *Your Receipt*\n\n${items}\n\n💵 *Total: ${sale.total} TZS*\n\n1️⃣ New Order\n0️⃣ Go Back\n9️⃣ Restart`;
  await sendWhatsAppMessage(from, receiptMessage);
}

async function handleHelpRequest(customerPhone, businessName, lang) {
  await sendWhatsAppMessage(customerPhone, messages[lang].help(businessName));
}

function suggestCommand(message) {
  const commands = ['price of', 'add to cart', 'list products', 'show cart', 'help'];
  return commands.filter(cmd => cmd.includes(message.split(' ')[0])).slice(0, 2);
}

function transferHistoryId(transferRequestId, productId, direction) {
  const digest = crypto
    .createHash('sha256')
    .update(`${transferRequestId}:${productId}:${direction}`)
    .digest('hex');
  return `transfer_${direction}_${digest}`;
}

function transferRequestRef(businessId, transferRequestId) {
  return firestore
    .collection('product_transfer_requests').doc(businessId)
    .collection('userTransferRequests').doc(transferRequestId);
}

function productRef(businessId, productId) {
  return firestore
    .collection('products').doc(businessId)
    .collection('userProducts').doc(productId);
}

function transferHistoryRef(businessId, transferRequestId, productId, direction) {
  return firestore
    .collection('transactions').doc(businessId)
    .collection('usersTransactions')
    .doc(transferHistoryId(transferRequestId, productId, direction));
}

function transferHistoryData({
  historyRef,
  productId,
  quantity,
  previousQuantity,
  delta,
  origin,
  userId,
  price,
  transferRequestId,
  timestamp,
}) {
  return {
    transactionId: historyRef.id,
    productId,
    delta,
    quantity: Math.abs(quantity),
    previousQuantity,
    newQuantity: previousQuantity + delta,
    transactionType: delta < 0 ? 'removal' : 'addition',
    transactionOrigin: origin,
    timestamp,
    createdAt: timestamp,
    userId,
    price: price || 0.0,
    referenceId: transferRequestId,
    referenceType: 'product_transfer',
    inventoryLocation: 'shop',
  };
}

async function assertTransferRecipientMembership(userId, toBusinessId) {
  const userSnap = await firestore.collection('gmanusers').doc(userId).get();
  const businesses = userSnap.exists && Array.isArray(userSnap.data().business)
    ? userSnap.data().business
    : [];
  if (!businesses.includes(toBusinessId)) {
    throw new HttpsError(
      'permission-denied',
      'User is not a member of the destination business'
    );
  }
}

async function acceptInventoryTransfer({
  fromBusinessId,
  toBusinessId,
  transferRequestId,
  products,
  userId,
  sourceOrigin,
  destinationOrigin,
}) {
  const destinationRequestRef = transferRequestRef(toBusinessId, transferRequestId);
  const sourceRequestRef = transferRequestRef(fromBusinessId, transferRequestId);

  return firestore.runTransaction(async (transaction) => {
    // Firestore requires transaction reads before writes. Read the request first so
    // retries that observe "accepted" return without applying stock a second time.
    const [destinationRequestSnap, sourceRequestSnap] = await transaction.getAll(
      destinationRequestRef,
      sourceRequestRef
    );

    if (!destinationRequestSnap.exists) {
      throw new HttpsError('not-found', 'Transfer request not found');
    }
    if (destinationRequestSnap.data().status === 'accepted') {
      return { alreadyAccepted: true };
    }

    const movementRefs = products.flatMap((product) => [
      productRef(fromBusinessId, product.id),
      productRef(toBusinessId, product.id),
    ]);
    const movementSnaps = await transaction.getAll(...movementRefs);
    const timestamp = admin.firestore.Timestamp.now();

    products.forEach((product, index) => {
      const sourceProductRef = movementRefs[index * 2];
      const destinationProductRef = movementRefs[index * 2 + 1];
      const sourceProductSnap = movementSnaps[index * 2];
      const destinationProductSnap = movementSnaps[index * 2 + 1];
      const productName = product.name || product.id;

      if (!sourceProductSnap.exists) {
        throw new HttpsError(
          'not-found',
          products.length === 1
            ? 'Product not found in sender business'
            : `Product ${productName} not found in sender business`
        );
      }

      const sourceProductData = sourceProductSnap.data();
      const sourceQuantity = Number(sourceProductData.quantity) || 0;
      const destinationQuantity = destinationProductSnap.exists
        ? Number(destinationProductSnap.data().quantity) || 0
        : 0;

      if (sourceQuantity < product.quantity) {
        throw new HttpsError(
          'failed-precondition',
          products.length === 1
            ? 'Not enough stock in sender business'
            : `Not enough stock for ${productName}. Available: ${sourceQuantity}, Requested: ${product.quantity}`
        );
      }

      transaction.update(sourceProductRef, {
        quantity: sourceQuantity - product.quantity,
      });
      if (destinationProductSnap.exists) {
        transaction.update(destinationProductRef, {
          quantity: destinationQuantity + product.quantity,
        });
      } else {
        transaction.set(destinationProductRef, {
          ...sourceProductData,
          quantity: product.quantity,
          owner: toBusinessId,
          id: product.id,
        });
      }

      const sourceHistoryRef = transferHistoryRef(
        fromBusinessId,
        transferRequestId,
        product.id,
        'out'
      );
      const destinationHistoryRef = transferHistoryRef(
        toBusinessId,
        transferRequestId,
        product.id,
        'in'
      );
      transaction.set(sourceHistoryRef, transferHistoryData({
        historyRef: sourceHistoryRef,
        productId: product.id,
        quantity: product.quantity,
        previousQuantity: sourceQuantity,
        delta: -product.quantity,
        origin: sourceOrigin,
        userId,
        price: sourceProductData.price,
        transferRequestId,
        timestamp,
      }));
      transaction.set(destinationHistoryRef, transferHistoryData({
        historyRef: destinationHistoryRef,
        productId: product.id,
        quantity: product.quantity,
        previousQuantity: destinationQuantity,
        delta: product.quantity,
        origin: destinationOrigin,
        userId,
        price: sourceProductData.price,
        transferRequestId,
        timestamp,
      }));
    });

    const statusUpdate = {
      status: 'accepted',
      respondedByUserId: userId,
      respondedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    transaction.update(destinationRequestRef, statusUpdate);
    if (sourceRequestSnap.exists) {
      transaction.update(sourceRequestRef, statusUpdate);
    }

    return { alreadyAccepted: false };
  });
}

exports.acceptTransferRequestV2 = onCall({ region: "us-central1" }, async (request) => {
  const context = request.auth;
  if (!context) {
    throw new HttpsError('unauthenticated', 'User must be authenticated');
  }

  const { fromBusinessId, toBusinessId, productId, transferRequestId, quantity } = request.data;
  const normalizedQuantity = Number(quantity);
  if (
    !fromBusinessId ||
    !toBusinessId ||
    !productId ||
    !transferRequestId ||
    !Number.isFinite(normalizedQuantity) ||
    normalizedQuantity <= 0
  ) {
    throw new HttpsError('invalid-argument', 'Missing required fields');
  }

  try {
    await assertTransferRecipientMembership(context.uid, toBusinessId);
    await acceptInventoryTransfer({
      fromBusinessId,
      toBusinessId,
      transferRequestId,
      products: [{ id: productId, quantity: normalizedQuantity }],
      userId: context.uid,
      sourceOrigin: 'Product Transfer Out',
      destinationOrigin: 'Product Transfer In',
    });
    return { success: true };
  } catch (error) {
    console.error('acceptTransferRequestV2 error:', error);
    if (error instanceof HttpsError) throw error;
    throw new HttpsError('internal', error.message || 'Unknown error occurred');
  }
});

exports.acceptBatchTransferRequestV2 = onCall({ region: "us-central1" }, async (request) => {
  const context = request.auth;
  if (!context) {
    throw new HttpsError('unauthenticated', 'User must be authenticated');
  }

  const { fromBusinessId, toBusinessId, transferRequestId, products } = request.data;
  if (!fromBusinessId || !toBusinessId || !transferRequestId || !Array.isArray(products)) {
    throw new HttpsError('invalid-argument', 'Missing required fields or invalid products array');
  }
  if (products.length === 0) {
    throw new HttpsError('invalid-argument', 'Products array cannot be empty');
  }

  const productsById = new Map();
  for (const product of products) {
    const normalizedQuantity = Number(product.quantity);
    if (!product.id || !Number.isFinite(normalizedQuantity) || normalizedQuantity <= 0) {
      throw new HttpsError('invalid-argument', `Invalid product data: ${JSON.stringify(product)}`);
    }
    const existing = productsById.get(product.id);
    productsById.set(product.id, {
      ...product,
      quantity: normalizedQuantity + (existing?.quantity || 0),
      name: existing?.name || product.name,
    });
  }

  const normalizedProducts = [...productsById.values()];
  // Two request writes plus four writes per unique product must fit Firestore's
  // 500-write transaction limit.
  if (normalizedProducts.length > 124) {
    throw new HttpsError(
      'invalid-argument',
      'A batch transfer cannot contain more than 124 unique products'
    );
  }

  try {
    console.log(`[Batch Transfer] Processing ${products.length} products from ${fromBusinessId} to ${toBusinessId}`);
    await assertTransferRecipientMembership(context.uid, toBusinessId);
    await acceptInventoryTransfer({
      fromBusinessId,
      toBusinessId,
      transferRequestId,
      products: normalizedProducts,
      userId: context.uid,
      sourceOrigin: 'Batch Transfer Out',
      destinationOrigin: 'Batch Transfer In',
    });

    console.log(`[Batch Transfer] Successfully completed batch transfer of ${products.length} products`);
    return {
      success: true,
      message: `Successfully transferred ${products.length} products from ${fromBusinessId} to ${toBusinessId}`,
      processedProducts: products.length
    };
  } catch (error) {
    console.error('acceptBatchTransferRequestV2 error:', error);
    if (error instanceof HttpsError) throw error;
    throw new HttpsError('internal', error.message || 'Unknown error occurred during batch transfer');
  }
});

function ownedBusinessQuery(ownerId) {
  return firestore.collection("businesses").where("ownerId", "==", ownerId);
}

function shopPayloadFromTemplate(template, { businessId, ownerId, name, shopCountry, shopCity, shopStreet }) {
  const source = template || {};
  const country = String(shopCountry || source.shopCountry || "Tanzania").trim() || "Tanzania";
  return {
    name,
    email: source.email || "",
    phone: source.phone || "",
    tin: source.tin || "",
    allowSalesView: source.allowSalesView !== false,
    subscriptionStatus: source.subscriptionStatus || "subscription_ontrial",
    discountPercent: source.discountPercent || 0,
    categories: Array.isArray(source.categories) ? source.categories : [],
    manufacturer: Array.isArray(source.manufacturer) ? source.manufacturer : [],
    location: Array.isArray(source.location) ? source.location : [],
    debtEnabled: source.debtEnabled !== false,
    expireWarning: source.expireWarning || 30,
    mainCurrency: source.mainCurrency || "TZS",
    reset_time: admin.firestore.FieldValue.serverTimestamp(),
    secondaryCurrency: source.secondaryCurrency || "",
    date: admin.firestore.FieldValue.serverTimestamp(),
    id: businessId,
    ownerId,
    reserve: 0,
    additionalDouble1: 0,
    additionalDouble2: 0,
    additionalString1: "false",
    additionalString2: "",
    additionalList1: [],
    additionalList2: [],
    shopCountry: country,
    shopCity: String(shopCity || "").trim(),
    shopStreet: String(shopStreet || "").trim(),
    ...(source.trialStart != null ? { trialStart: source.trialStart } : {}),
    ...(source.paymentStart != null ? { paymentStart: source.paymentStart } : {}),
    ...(source.paymentLast != null ? { paymentLast: source.paymentLast } : {}),
    ...(source.paid != null ? { paid: source.paid } : {}),
  };
}

/**
 * Backstop for already installed apps that still create a shop from the device.
 * Counts shops by ownerId. If this create goes past maxBusiness, the shop is removed
 * and taken off the login list. Signup is left alone when the profile does not exist yet.
 */
exports.enforceBusinessOwnerLimit = onDocumentCreated(
  { document: "businesses/{businessId}", region: "us-central1" },
  async (event) => {
    const businessId = event.params.businessId;
    const data = event.data?.data() || {};
    const ownerId = typeof data.ownerId === "string" ? data.ownerId.trim() : "";
    if (!ownerId) return;

    const userRef = firestore.collection("gmanusers").doc(ownerId);
    const businessRef = firestore.collection("businesses").doc(businessId);

    await firestore.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);
      const ownedSnap = await tx.get(ownedBusinessQuery(ownerId));
      const reject = shouldRejectNewBusiness({
        userExists: userSnap.exists,
        ownedCountIncludingNew: ownedSnap.size,
        maxBusiness: userSnap.exists ? userSnap.data().maxBusiness : null,
      });
      if (!userSnap.exists || !reject) {
        if (userSnap.exists) {
          const list = Array.isArray(userSnap.data().business) ? userSnap.data().business : [];
          if (!list.includes(businessId)) {
            tx.update(userRef, {
              business: admin.firestore.FieldValue.arrayUnion(businessId),
            });
          }
        }
        return;
      }
      tx.delete(businessRef);
      const list = Array.isArray(userSnap.data().business) ? userSnap.data().business : [];
      if (list.includes(businessId)) {
        tx.update(userRef, {
          business: admin.firestore.FieldValue.arrayRemove(businessId),
        });
      }
    });
  }
);

exports.createOwnedBusiness = onCall({ region: "us-central1" }, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "Sign in required.");
  }
  const uid = request.auth.uid;
  const name = String(request.data?.name || "").trim();
  if (!name) {
    throw new HttpsError("invalid-argument", "Shop name is required.");
  }
  const currentBusinessId = String(request.data?.currentBusinessId || "").trim();
  const userRef = firestore.collection("gmanusers").doc(uid);
  const businessRef = firestore.collection("businesses").doc();

  const created = await firestore.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) {
      throw new HttpsError("failed-precondition", "User profile not found.");
    }
    const user = userSnap.data() || {};
    if (String(user.role || "") !== "owner") {
      throw new HttpsError("permission-denied", "Only the owner can add a shop.");
    }
    const ownedSnap = await tx.get(ownedBusinessQuery(uid));
    const max = resolvedMaxBusiness(user.maxBusiness);
    if (ownedSnap.size >= max) {
      throw new HttpsError(
        "resource-exhausted",
        `You have reached your maximum business limit (${max}). Contact support to increase your limit.`
      );
    }
    const templateDoc =
      ownedSnap.docs.find((doc) => doc.id === currentBusinessId) || ownedSnap.docs[0];
    tx.set(
      businessRef,
      shopPayloadFromTemplate(templateDoc ? templateDoc.data() : null, {
        businessId: businessRef.id,
        ownerId: uid,
        name,
        shopCountry: request.data?.shopCountry,
        shopCity: request.data?.shopCity,
        shopStreet: request.data?.shopStreet,
      })
    );
    const list = Array.isArray(user.business) ? user.business.filter((id) => id !== businessRef.id) : [];
    tx.update(userRef, { business: [businessRef.id, ...list] });
    return {
      businessId: businessRef.id,
      user,
      max,
    };
  });

  await firestore
    .collection("employees")
    .doc(created.businessId)
    .collection("userEmployees")
    .doc(uid)
    .set(
      {
        id: uid,
        name: created.user.name || "",
        email: created.user.email || "",
        phone: created.user.phone || "",
        role: "owner",
        maxBusiness: created.max,
        business: [created.businessId],
        image: created.user.image || "",
        date: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

  return { businessId: created.businessId };
});

exports.reconcileNegativeShopStockV2 = onDocumentWritten(
  {
    document: 'products/{businessId}/userProducts/{productId}',
    region: 'us-central1',
  },
  async (event) => {
    const { businessId, productId } = event.params;
    const beforeData = event.data.before.exists ? event.data.before.data() : null;
    const afterData = event.data.after.exists ? event.data.after.data() : null;
    const beforeQuantity = beforeData ? Number(beforeData.quantity) || 0 : null;
    const afterQuantity = afterData ? Number(afterData.quantity) || 0 : null;
    const alertRef = firestore
      .collection('inventory_reconciliation_alerts').doc(businessId)
      .collection('alerts').doc(productId);

    if (afterData && afterQuantity < 0) {
      const eventTimestamp = event.time
        ? admin.firestore.Timestamp.fromDate(new Date(event.time))
        : admin.firestore.Timestamp.now();
      const alert = {
        type: 'negative_stock',
        status: 'open',
        businessId,
        productId,
        productName: afterData.name || '',
        inventoryLocation: 'shop',
        quantity: afterQuantity,
        updatedAt: eventTimestamp,
      };
      if (beforeQuantity === null || beforeQuantity >= 0) {
        alert.createdAt = eventTimestamp;
      }
      await alertRef.set(alert, { merge: true });
      return;
    }

    if ((!afterData && beforeQuantity < 0) || (beforeQuantity < 0 && afterQuantity >= 0)) {
      await alertRef.delete();
    }
  }
);

exports.updateUserDetailsV2 = onCall(async (request) => {
  try {
    const { userId, updateData } = request.data;
    
    // Validate required parameters
    if (!userId) {
      throw new HttpsError("invalid-argument", "userId is required");
    }
    
    if (!updateData || typeof updateData !== 'object') {
      throw new HttpsError("invalid-argument", "updateData must be a valid object");
    }

    // Define allowed fields that can be updated
    const allowedFields = [
      'name', 
      'email', 
      'phone', 
      'role', 
      'maxBusiness', 
      'image', 
      'business'
    ];
    
    // Filter updateData to only include allowed fields
    const filteredUpdateData = {};
    Object.keys(updateData).forEach(key => {
      if (allowedFields.includes(key)) {
        filteredUpdateData[key] = updateData[key];
      }
    });
    
    if (Object.keys(filteredUpdateData).length === 0) {
      throw new HttpsError("invalid-argument", "No valid fields to update");
    }

    // Check if user exists in gmanusers collection
    const userRef = firestore.collection('gmanusers').doc(userId);
    const userDoc = await userRef.get();
    
    if (!userDoc.exists) {
      throw new HttpsError("not-found", "User not found in gmanusers collection");
    }

    const currentUserData = userDoc.data();
    
    // Update gmanusers collection
    await userRef.update(filteredUpdateData);
    
    // If user has businesses, update their records in employees subcollections
    if (currentUserData.business && Array.isArray(currentUserData.business)) {
      const businessUpdatePromises = currentUserData.business.map(async (businessId) => {
        const employeeRef = firestore
          .collection('employees')
          .doc(businessId)
          .collection('userEmployees')
          .doc(userId);
        
        // Check if employee record exists before updating
        const employeeDoc = await employeeRef.get();
        if (employeeDoc.exists) {
          return employeeRef.update(filteredUpdateData);
        }
        return Promise.resolve();
      });
      
      await Promise.all(businessUpdatePromises);
    }

    // If business array was updated, handle employee collection changes
    if (filteredUpdateData.business && Array.isArray(filteredUpdateData.business)) {
      const oldBusinesses = currentUserData.business || [];
      const newBusinesses = filteredUpdateData.business;
      
      // Remove user from businesses they're no longer part of
      const removedBusinesses = oldBusinesses.filter(id => !newBusinesses.includes(id));
      const removePromises = removedBusinesses.map(businessId => {
        return firestore
          .collection('employees')
          .doc(businessId)
          .collection('userEmployees')
          .doc(userId)
          .delete();
      });
      
      // Add user to new businesses
      const addedBusinesses = newBusinesses.filter(id => !oldBusinesses.includes(id));
      const addPromises = addedBusinesses.map(businessId => {
        const updatedUserData = { ...currentUserData, ...filteredUpdateData };
        return firestore
          .collection('employees')
          .doc(businessId)
          .collection('userEmployees')
          .doc(userId)
          .set(updatedUserData, { merge: true });
      });
      
      await Promise.all([...removePromises, ...addPromises]);
    }

    return {
      success: true,
      message: "User details updated successfully",
      updatedFields: Object.keys(filteredUpdateData)
    };

  } catch (error) {
    console.error("Error updating user details:", error);
    
    if (error instanceof HttpsError) {
      throw error;
    }
    
    throw new HttpsError("internal", `Failed to update user details: ${error.message}`);
  }
});

// Get subscription pricing configuration
exports.getSubscriptionPricing = onRequest(async (req, res) => {
  const origin = req.headers.origin;
  const allowedOrigins = [
    "https://hesabumauzo.co.tz",
    "https://biashara.hesabumauzo.co.tz",
    "http://localhost:5000",
    "http://localhost:8080",
    "http://localhost:5173"
  ];
  if (origin && allowedOrigins.includes(origin)) {
    res.set("Access-Control-Allow-Origin", origin);
  }
  res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  
  if (req.method === "OPTIONS") {
    return res.status(204).send("");
  }

  try {
    const pricingDoc = await admin.firestore()
      .collection('subscriptionPricing')
      .doc('config')
      .get();

    if (pricingDoc.exists) {
      return res.status(200).json(pricingDoc.data());
    } else {
      // Return default pricing if not set
      const defaultPricing = {
        tier1: { week: 5000, month: 15000, sixMonths: 75000, year: 130000 },
        tier2: { week: 10000, month: 30000, sixMonths: 150000, year: 260000 },
        tier3: { week: 15000, month: 45000, sixMonths: 225000, year: 390000 },
        tier4: { week: 20000, month: 60000, sixMonths: 300000, year: 520000 },
        tier5Plus: { week: 25000, month: 75000, sixMonths: 375000, year: 650000 },
        durationSeconds: {
          week: '604800',
          month: '2592000',
          sixMonths: '15552000',
          year: '31622400'
        }
      };
      return res.status(200).json(defaultPricing);
    }
  } catch (error) {
    console.error("Error fetching subscription pricing:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Update subscription pricing configuration
exports.updateSubscriptionPricing = onRequest(async (req, res) => {
  const origin = req.headers.origin;
  const allowedOrigins = [
    "https://hesabumauzo.co.tz",
    "https://biashara.hesabumauzo.co.tz",
    "http://localhost:5000",
    "http://localhost:8080",
    "http://localhost:5173"
  ];
  if (origin && allowedOrigins.includes(origin)) {
    res.set("Access-Control-Allow-Origin", origin);
  }
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  
  if (req.method === "OPTIONS") {
    return res.status(204).send("");
  }

  try {
    const pricingData = req.body;

    // Validate required fields
    const requiredTiers = ['tier1', 'tier2', 'tier3', 'tier4', 'tier5Plus'];
    const requiredPackages = ['week', 'month', 'sixMonths', 'year'];

    for (const tier of requiredTiers) {
      if (!pricingData[tier]) {
        return res.status(400).json({ error: `Missing ${tier} pricing data` });
      }
      for (const pkg of requiredPackages) {
        if (typeof pricingData[tier][pkg] !== 'number') {
          return res.status(400).json({ error: `Invalid price for ${tier}.${pkg}` });
        }
      }
    }

    // Add metadata
    const dataToSave = {
      ...pricingData,
      lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
      updatedBy: 'admin'
    };

    await admin.firestore()
      .collection('subscriptionPricing')
      .doc('config')
      .set(dataToSave);

    console.log("Subscription pricing updated successfully");
    return res.status(200).json({ 
      success: true, 
      message: "Subscription pricing updated successfully" 
    });
  } catch (error) {
    console.error("Error updating subscription pricing:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Commission agent portal (callable from web/agent-portal) ─────────────

/**
 * Count shop/business registrations per normalized installReferrerCode.
 * @param {string[]} normalizedCodes
 * @returns {Promise<Map<string, number>>}
 */
async function countBusinessesByInstallReferrerCodes(normalizedCodes) {
  const unique = [...new Set(normalizedCodes.filter(Boolean))];
  const counts = new Map();
  for (const c of unique) counts.set(c, 0);
  for (let i = 0; i < unique.length; i += 10) {
    const chunk = unique.slice(i, i + 10);
    if (chunk.length === 0) continue;
    const bs = await firestore
      .collection("businesses")
      .where("installReferrerCode", "in", chunk)
      .get();
    for (const doc of bs.docs) {
      const code = normalizeCommissionPromoCode((doc.data() || {}).installReferrerCode);
      if (code && counts.has(code)) {
        counts.set(code, (counts.get(code) || 0) + 1);
      }
    }
  }
  return counts;
}

exports.commissionAdminListAgents = onCall({ region: "us-central1" }, async (request) => {
  await assertCommissionAdmin(request);
  const snap = await firestore.collection("commission_agents").get();
  const agents = snap.docs.map((d) => ({ uid: d.id, ...d.data() }));

  const allCodes = [];
  for (const a of agents) {
    for (const c of a.promoCodes || []) {
      const n = normalizeCommissionPromoCode(c);
      if (n) allCodes.push(n);
    }
  }
  const codeCountsMap = await countBusinessesByInstallReferrerCodes(allCodes);

  const enriched = agents.map((a) => {
    const codes = [...new Set((a.promoCodes || []).map(normalizeCommissionPromoCode).filter(Boolean))];
    const promoCodeCounts = {};
    let registrationCount = 0;
    for (const c of codes) {
      const n = codeCountsMap.get(c) || 0;
      promoCodeCounts[c] = n;
      registrationCount += n;
    }
    return {
      ...a,
      promoCodes: codes.length ? codes : a.promoCodes,
      promoCodeCounts,
      registrationCount,
    };
  });

  enriched.sort((x, y) => (y.registrationCount || 0) - (x.registrationCount || 0));

  return { agents: enriched };
});

/**
 * Agent phone → E.164 (+digits). Must match Flutter [normalizePhoneToE164] defaultCountryCode 255
 * so phone-only Auth emails match login (digits@hesabumauzo.app).
 * Example: 0712345678 → +255712345678 (not +0712345678).
 */
function normalizeAgentPhone(raw, defaultCountryCode = "255") {
  let digits = String(raw ?? "").trim().replace(/[^0-9]/g, "");
  if (!digits) return null;
  if (digits.startsWith("0") && digits.length === 10) {
    digits = `${defaultCountryCode}${digits.slice(1)}`;
  }
  if (!/^[0-9]{8,20}$/.test(digits)) return null;
  return `+${digits}`;
}

/** Same as Flutter [emailDerivedFromPhoneE164] — phone-only accounts use this Auth email. */
function emailDerivedFromPhoneE164(phoneE164) {
  const digits = String(phoneE164 || "").replace(/\D/g, "");
  if (!digits) return null;
  return `${digits}@hesabumauzo.app`;
}

exports.commissionAdminCreateAgent = onCall({ region: "us-central1" }, async (request) => {
  await assertCommissionAdmin(request);
  const registrationMode =
    String(request.data?.registrationMode || "email").toLowerCase() === "phone"
      ? "phone"
      : "email";
  const {
    email,
    password,
    displayName,
    promoCodes,
    commissionPercent,
    phone,
    loginPhone,
    bankAccountName,
    bankAccountNumber,
    bankType,
  } = request.data || {};
  if (!password || String(password).length < 8) {
    throw new HttpsError("invalid-argument", "Password must be at least 8 characters.");
  }
  const rawCodes = Array.isArray(promoCodes) ? promoCodes : [];
  const codes = await assertPromoCodesAvailableForAgent(rawCodes, null);
  if (codes.length === 0) {
    throw new HttpsError(
      "invalid-argument",
      "Add at least one promo code (2–40 chars: letters, numbers, _ or -)."
    );
  }
  const pct =
    typeof commissionPercent === "number" && commissionPercent >= 0 && commissionPercent <= 100
      ? commissionPercent
      : 20;

  let authEmail = "";
  let phoneNorm = "";
  let display = (displayName || "").toString().trim();

  if (registrationMode === "phone") {
    phoneNorm = normalizeAgentPhone(loginPhone ?? phone);
    if (!phoneNorm) {
      throw new HttpsError(
        "invalid-argument",
        "Agent phone is required (8–20 digits, optional leading +)."
      );
    }
    const derived = emailDerivedFromPhoneE164(phoneNorm);
    if (!derived) {
      throw new HttpsError("invalid-argument", "Could not derive login email from phone.");
    }
    authEmail = derived;
    if (!display) display = phoneNorm;
  } else {
    if (!email || typeof email !== "string" || !email.includes("@")) {
      throw new HttpsError("invalid-argument", "Valid email is required.");
    }
    authEmail = email.trim();
    phoneNorm = normalizeAgentPhone(phone);
    if (!phoneNorm) {
      throw new HttpsError(
        "invalid-argument",
        "Agent contact phone is required (8–20 digits, optional leading +)."
      );
    }
    if (!display) display = authEmail;
  }

  let uid;
  try {
    const rec = await auth.createUser({
      email: authEmail,
      password: String(password),
      displayName: display,
    });
    uid = rec.uid;
  } catch (e) {
    if (e.code === "auth/email-already-in-use") {
      throw new HttpsError(
        "already-exists",
        registrationMode === "phone"
          ? "That phone is already registered (Firebase Auth)."
          : "That email is already registered in Firebase Auth."
      );
    }
    throw new HttpsError("internal", e.message || "Failed to create agent user.");
  }
  const ban = (bankAccountName != null ? String(bankAccountName) : "").trim();
  const bnum = (bankAccountNumber != null ? String(bankAccountNumber) : "").trim();
  const btype = (bankType != null ? String(bankType) : "").trim();

  await firestore.collection("commission_agents").doc(uid).set({
    email: authEmail,
    displayName: display || authEmail,
    phone: phoneNorm,
    registrationMode,
    bankAccountName: ban,
    bankAccountNumber: bnum,
    bankType: btype,
    promoCodes: codes,
    commissionPercent: pct,
    active: true,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return {
    uid,
    email: authEmail,
    phone: phoneNorm,
    registrationMode,
    promoCodes: codes,
    commissionPercent: pct,
  };
});

exports.commissionAdminUpdateAgent = onCall({ region: "us-central1" }, async (request) => {
  await assertCommissionAdmin(request);
  const {
    agentUid,
    displayName,
    promoCodes,
    commissionPercent,
    active,
  } = request.data || {};
  if (!agentUid || typeof agentUid !== "string") {
    throw new HttpsError("invalid-argument", "agentUid is required.");
  }
  const ref = firestore.collection("commission_agents").doc(agentUid);
  const ex = await ref.get();
  if (!ex.exists) {
    throw new HttpsError("not-found", "Agent not found.");
  }
  const patch = { updatedAt: admin.firestore.FieldValue.serverTimestamp() };
  const dataIn = request.data || {};
  if (displayName != null) patch.displayName = String(displayName).trim();
  if (typeof dataIn.phone === "string") {
    const phoneNorm = normalizeAgentPhone(dataIn.phone);
    if (!phoneNorm) {
      throw new HttpsError(
        "invalid-argument",
        "Valid agent phone is required (8–20 digits, optional leading +)."
      );
    }
    patch.phone = phoneNorm;
  }
  if ("bankAccountName" in dataIn) {
    patch.bankAccountName = String(dataIn.bankAccountName ?? "").trim();
  }
  if ("bankAccountNumber" in dataIn) {
    patch.bankAccountNumber = String(dataIn.bankAccountNumber ?? "").trim();
  }
  if ("bankType" in dataIn) {
    patch.bankType = String(dataIn.bankType ?? "").trim();
  }
  if (typeof commissionPercent === "number" && commissionPercent >= 0 && commissionPercent <= 100) {
    patch.commissionPercent = commissionPercent;
  }
  if (typeof active === "boolean") patch.active = active;
  if (Array.isArray(promoCodes)) {
    const codes = await assertPromoCodesAvailableForAgent(promoCodes, agentUid);
    if (codes.length === 0) {
      throw new HttpsError("invalid-argument", "promoCodes must include at least one valid code.");
    }
    patch.promoCodes = codes;
  }
  await ref.set(patch, { merge: true });
  const latest = await ref.get();
  return { agent: { uid: agentUid, ...latest.data() } };
});

/** Permanently remove agent: deletes commission_agents/{uid} and Firebase Auth user (portal login). */
exports.commissionAdminDeleteAgent = onCall({ region: "us-central1" }, async (request) => {
  await assertCommissionAdmin(request);
  const agentUid = (request.data?.agentUid || "").toString().trim();
  if (!agentUid || typeof agentUid !== "string") {
    throw new HttpsError("invalid-argument", "agentUid is required.");
  }
  if (agentUid === request.auth.uid) {
    throw new HttpsError("invalid-argument", "Cannot delete your own Firebase Auth user.");
  }
  const ref = firestore.collection("commission_agents").doc(agentUid);
  const ex = await ref.get();
  if (!ex.exists) {
    throw new HttpsError("not-found", "Agent not found.");
  }
  await ref.delete();
  let authDeleteError = "";
  try {
    await auth.deleteUser(agentUid);
  } catch (e) {
    if (e.code !== "auth/user-not-found") {
      authDeleteError = e.message || String(e);
      console.error("[commissionAdminDeleteAgent] auth.deleteUser", e);
    }
  }
  return { ok: true, ...(authDeleteError ? { authDeleteError } : {}) };
});

/** Lightweight auth check for commission admin (e.g. support-reset sign-in gate). */
exports.commissionAdminPing = onCall({ region: "us-central1" }, async (request) => {
  const { data } = await getCommissionAdminRecord(request);
  const full = isFullAdminRole(data.role);
  return {
    ok: true,
    role: full ? "admin" : "customer_care",
    canManageSubscriptions: full,
    canGrantSms: full,
  };
});

function serializeFirestoreTs(value) {
  if (!value) return null;
  if (typeof value.toDate === "function") {
    const d = value.toDate();
    return { _seconds: Math.floor(d.getTime() / 1000), _nanoseconds: 0 };
  }
  if (typeof value._seconds === "number") {
    return { _seconds: value._seconds, _nanoseconds: value._nanoseconds || 0 };
  }
  if (value instanceof Date) {
    return { _seconds: Math.floor(value.getTime() / 1000), _nanoseconds: 0 };
  }
  return null;
}

function parseAdminDateBound(raw, endOfDay) {
  if (raw == null || raw === "") return null;
  const s = String(raw).trim();
  if (!s) return null;
  // YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split("-").map((x) => parseInt(x, 10));
    if (endOfDay) return new Date(y, m - 1, d, 23, 59, 59, 999);
    return new Date(y, m - 1, d, 0, 0, 0, 0);
  }
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) return null;
  return dt;
}

function serializeAdminBusiness(doc) {
  const b = doc.data() || {};
  return {
    id: doc.id,
    name: b.name || "",
    email: b.email || "",
    phone: b.phone || "",
    ownerId: b.ownerId || "",
    debtEnabled: b.debtEnabled,
    subscriptionStatus: b.subscriptionStatus || "",
    reset_time: serializeFirestoreTs(b.reset_time),
    date: serializeFirestoreTs(b.date),
    paymentStart: serializeFirestoreTs(b.paymentStart),
    paymentLast: serializeFirestoreTs(b.paymentLast),
    smsCredits: Number(b.smsCredits) || 0,
    smsCreditsUsed: Number(b.smsCreditsUsed) || 0,
    smsCreditsTotalPurchased: Number(b.smsCreditsTotalPurchased) || 0,
  };
}

/**
 * Paginated businesses for admin-hub (no full-collection dump).
 * - sortBy "date": recently registered first
 * - sortBy "paymentStart": recently paid first (use with subscription_ok)
 * Optional filters: subscriptionStatus, dateFrom/dateTo (registration), email, name
 * (email/name are partial, case-insensitive matches; see admin_search.js)
 */
exports.adminListBusinesses = onCall({ region: "us-central1" }, async (request) => {
  await assertCommissionAdmin(request);
  const data = request.data || {};
  const pageSizeRaw = parseInt(data.pageSize, 10);
  const pageSize = Number.isFinite(pageSizeRaw)
    ? Math.min(Math.max(pageSizeRaw, 1), 50)
    : 20;

  const subscriptionStatus = (data.subscriptionStatus || "").toString().trim();
  const email = (data.email || "").toString().trim();
  const name = (data.name || "").toString().trim();
  let sortBy = (data.sortBy || "").toString().trim();
  if (sortBy !== "date" && sortBy !== "paymentStart") {
    sortBy =
      subscriptionStatus === "subscription_ok" && !data.dateFrom && !data.dateTo
        ? "paymentStart"
        : "date";
  }

  const dateFrom = parseAdminDateBound(data.dateFrom, false);
  const dateTo = parseAdminDateBound(data.dateTo, true);
  if ((data.dateFrom && !dateFrom) || (data.dateTo && !dateTo)) {
    throw new HttpsError("invalid-argument", "dateFrom/dateTo must be YYYY-MM-DD.");
  }
  // Registration-date range forces orderBy date (Firestore inequality rules).
  if (dateFrom || dateTo) {
    sortBy = "date";
  }

  // Partial, case-insensitive email/name search (Firestore has no substring query,
  // so scan a small projection and fetch full docs only for the matches).
  if (email || name) {
    const MAX_SCAN = 40000;
    const MAX_MATCHES = 100;
    const matched = [];
    let scanned = 0;
    let last = null;
    let scanComplete = true;
    while (true) {
      let q = firestore
        .collection("businesses")
        .select("name", "email", "date", "subscriptionStatus")
        .orderBy(admin.firestore.FieldPath.documentId())
        .limit(1000);
      if (last) q = q.startAfter(last);
      const page = await q.get();
      if (page.empty) break;
      for (const d of page.docs) {
        const b = d.data() || {};
        if (subscriptionStatus && (b.subscriptionStatus || "") !== subscriptionStatus) continue;
        if (email && !matchesSearch(b.email, email)) continue;
        if (name && !matchesSearch(b.name, name)) continue;
        const ts = b.date && typeof b.date.toMillis === "function" ? b.date.toMillis() : 0;
        matched.push({ ref: d.ref, ts });
      }
      scanned += page.size;
      last = page.docs[page.docs.length - 1];
      if (page.size < 1000) break;
      if (scanned >= MAX_SCAN) {
        scanComplete = false;
        break;
      }
    }
    matched.sort((a, b) => b.ts - a.ts);
    const top = matched.slice(0, MAX_MATCHES);
    const fullDocs = top.length ? await firestore.getAll(...top.map((m) => m.ref)) : [];
    return {
      businesses: fullDocs.filter((d) => d.exists).map(serializeAdminBusiness),
      pageSize,
      sortBy: "date",
      hasMore: false,
      nextCursor: null,
      search: {
        totalMatches: matched.length,
        shown: top.length,
        scanComplete,
      },
    };
  }

  const orderField = sortBy === "paymentStart" ? "paymentStart" : "date";
  let query = firestore.collection("businesses");

  if (subscriptionStatus) {
    query = query.where("subscriptionStatus", "==", subscriptionStatus);
  }
  if (dateFrom) {
    query = query.where("date", ">=", admin.firestore.Timestamp.fromDate(dateFrom));
  }
  if (dateTo) {
    query = query.where("date", "<=", admin.firestore.Timestamp.fromDate(dateTo));
  }

  query = query.orderBy(orderField, "desc");

  const cursorId = data.cursor?.id ? String(data.cursor.id).trim() : "";
  if (cursorId) {
    const cursorDoc = await firestore.collection("businesses").doc(cursorId).get();
    if (!cursorDoc.exists) {
      throw new HttpsError("invalid-argument", "Pagination cursor document not found.");
    }
    query = query.startAfter(cursorDoc);
  }

  let snap;
  try {
    snap = await query.limit(pageSize + 1).get();
  } catch (err) {
    console.error("adminListBusinesses query failed:", err);
    const msg = err?.message || String(err);
    if (/index/i.test(msg)) {
      throw new HttpsError(
        "failed-precondition",
        `Firestore index required for this filter/sort. Deploy indexes or open the link in the function logs. (${msg})`
      );
    }
    throw new HttpsError("internal", msg);
  }

  const docs = snap.docs.slice(0, pageSize);
  const hasMore = snap.docs.length > pageSize;
  const businesses = docs.map(serializeAdminBusiness);

  let nextCursor = null;
  if (hasMore && docs.length > 0) {
    nextCursor = { id: docs[docs.length - 1].id, orderField };
  }

  return {
    businesses,
    pageSize,
    sortBy: orderField,
    hasMore,
    nextCursor,
  };
});

/** Lightweight auth check for the agent portal (no Firestore composite indexes required). */
exports.commissionAgentPing = onCall({ region: "us-central1" }, async (request) => {
  await assertCommissionAgent(request);
  return { ok: true };
});

/**
 * Referrals, payment events in month, and estimated commission for a commission_agents profile.
 * @param {object} agentData Firestore commission_agents document fields
 * @param {string} yearMonth YYYY-MM
 */
async function buildCommissionDashboardForAgentData(agentData, yearMonth) {
  if (!/^\d{4}-\d{2}$/.test(yearMonth)) {
    throw new HttpsError("invalid-argument", "yearMonth must be YYYY-MM");
  }
  const rawCodes = Array.isArray(agentData?.promoCodes) ? agentData.promoCodes : [];
  const codes = [...new Set(rawCodes.map(normalizeCommissionPromoCode).filter(Boolean))];
  const percentRaw = agentData?.commissionPercent;
  const percent =
    typeof percentRaw === "number" && percentRaw >= 0 && percentRaw <= 100 ? percentRaw : 20;

  const [y, mo] = yearMonth.split("-").map((x) => parseInt(x, 10));
  const monthStart = admin.firestore.Timestamp.fromDate(new Date(y, mo - 1, 1, 0, 0, 0, 0));
  const monthEnd = admin.firestore.Timestamp.fromDate(new Date(y, mo, 1, 0, 0, 0, 0));

  const referralsMap = new Map();

  for (let i = 0; i < codes.length; i += 10) {
    const chunk = codes.slice(i, i + 10);
    if (chunk.length === 0) continue;
    const bs = await firestore.collection("businesses").where("installReferrerCode", "in", chunk).get();
    for (const doc of bs.docs) {
      const b = doc.data() || {};
      referralsMap.set(doc.id, {
        businessId: doc.id,
        businessName: b.name || "",
        email: b.email || "",
        phone: b.phone || "",
        installReferrerCode: (b.installReferrerCode || "").toString(),
        subscriptionStatus: b.subscriptionStatus || "",
        trialStart: b.trialStart || null,
        paymentStart: b.paymentStart || null,
        paymentLast: b.paymentLast || null,
      });
    }
  }

  const paymentEvents = [];
  const paidBusinessIds = new Set();
  let totalBasis = 0;
  let paymentEventsQueryError = "";

  try {
    for (let i = 0; i < codes.length; i += 10) {
      const chunk = codes.slice(i, i + 10);
      if (chunk.length === 0) continue;
      const evSnap = await firestore
        .collection("referralPaymentEvents")
        .where("installReferrerCode", "in", chunk)
        .where("paidAt", ">=", monthStart)
        .where("paidAt", "<", monthEnd)
        .get();
      for (const evDoc of evSnap.docs) {
        const e = evDoc.data() || {};
        paymentEvents.push({
          id: evDoc.id,
          businessId: e.businessId,
          installReferrerCode: e.installReferrerCode,
          paidAt: e.paidAt,
          periodDays: e.periodDays,
          commissionBasisTzs: e.commissionBasisTzs,
        });
        if (e.businessId) paidBusinessIds.add(e.businessId);
        const b = typeof e.commissionBasisTzs === "number" ? e.commissionBasisTzs : 0;
        totalBasis += b;
      }
    }
  } catch (err) {
    console.error("buildCommissionDashboardForAgentData referralPaymentEvents query", err);
    paymentEventsQueryError =
      err?.message || "Could not load payment events for this month.";
  }

  const businessNameById = new Map();
  for (const v of referralsMap.values()) {
    businessNameById.set(v.businessId, String(v.businessName || "").trim());
  }
  const uniquePayBizIds = [...new Set(paymentEvents.map((e) => e.businessId).filter(Boolean))];
  const idsNeedingLookup = uniquePayBizIds.filter((id) => !businessNameById.get(id));
  for (let i = 0; i < idsNeedingLookup.length; i += 100) {
    const slice = idsNeedingLookup.slice(i, i + 100);
    const refs = slice.map((id) => firestore.collection("businesses").doc(id));
    const snaps = await firestore.getAll(...refs);
    snaps.forEach((snap, idx) => {
      const bid = slice[idx];
      if (snap.exists) {
        const nm = String((snap.data() || {}).name || "").trim();
        businessNameById.set(bid, nm);
      } else if (!businessNameById.has(bid)) {
        businessNameById.set(bid, "");
      }
    });
  }

  const paymentEventsNamed = paymentEvents.map((pe) => ({
    ...pe,
    businessName: businessNameById.get(pe.businessId) || "",
  }));

  const estimatedCommissionTzs = Math.round(totalBasis * (percent / 100) * 100) / 100;

  const baseNote = "Commission figures are estimates.";
  const commissionNote = paymentEventsQueryError ? `${baseNote} ${paymentEventsQueryError}` : baseNote;

  return {
    yearMonth,
    commissionPercent: percent,
    promoCodes: codes,
    referrals: [...referralsMap.values()],
    paidInMonthBusinessCount: paidBusinessIds.size,
    paidInMonthEventCount: paymentEventsNamed.length,
    estimatedCommissionTzs,
    commissionNote,
    paymentEvents: paymentEventsNamed.slice(0, 500),
  };
}

/** Commission admin: same dashboard payload as the agent sees, for any agent UID. */
exports.commissionAdminGetAgentDashboard = onCall({ region: "us-central1" }, async (request) => {
  await assertCommissionAdmin(request);
  const agentUid = (request.data?.agentUid || "").toString().trim();
  if (!agentUid) {
    throw new HttpsError("invalid-argument", "agentUid is required.");
  }
  let yearMonth = (request.data?.yearMonth || "").toString().trim();
  if (!yearMonth) {
    const d = new Date();
    yearMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }
  const snap = await firestore.collection("commission_agents").doc(agentUid).get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "Agent not found.");
  }
  const agentRow = snap.data() || {};
  const payload = await buildCommissionDashboardForAgentData(agentRow, yearMonth);
  return {
    ...payload,
    agentUid,
    agentEmail: typeof agentRow.email === "string" ? agentRow.email : "",
    agentDisplayName: typeof agentRow.displayName === "string" ? agentRow.displayName : "",
    agentPhone: typeof agentRow.phone === "string" ? agentRow.phone : "",
    agentActive: agentRow.active !== false,
  };
});

exports.commissionAgentGetDashboard = onCall({ region: "us-central1" }, async (request) => {
  const { data } = await assertCommissionAgent(request);
  let yearMonth = (request.data?.yearMonth || "").toString().trim();
  if (!yearMonth) {
    const d = new Date();
    yearMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }
  return buildCommissionDashboardForAgentData(data, yearMonth);
});