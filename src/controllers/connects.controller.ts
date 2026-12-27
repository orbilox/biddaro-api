import crypto from 'crypto';
import { Request, Response } from 'express';
import { prisma } from '../config/database';
import { sendSuccess, sendError, sendNotFound } from '../utils/response';
import { getPagination, buildPaginatedResult } from '../utils/pagination';
import { razorpay } from '../utils/razorpay';
import { stripe, stripeEnabled } from '../utils/stripe';
import {
  CONNECT_PACKAGES,
  PackageKey,
  getConnectCost,
  resolveConnectCost,
  CURRENCY_META,
  currencyForCountry,
  normalizeCurrency,
} from '../utils/connectCost';
import type { AuthenticatedRequest } from '../types';

// ─── Get packages (public) ────────────────────────────────────────────────────

export async function getConnectPackages(req: Request, res: Response): Promise<void> {
  // Public route. Resolve the display currency from an explicit ?currency=,
  // else from a ?country= hint, else default (INR). The response stays an
  // ARRAY and keeps priceInPaise/priceInRupees for backward compatibility.
  const currency = req.query.currency
    ? normalizeCurrency(String(req.query.currency))
    : currencyForCountry(req.query.country ? String(req.query.country) : null);
  const meta = CURRENCY_META[currency];

  const packages = Object.entries(CONNECT_PACKAGES).map(([key, p]) => {
    const amountMinor = p.prices[currency];
    const amount = amountMinor / meta.minorPerMajor;
    return {
      key,
      connects: p.connects,
      label: `${p.connects} Connects`,
      // Localized pricing
      currency,
      symbol: meta.symbol,
      gateway: meta.gateway,
      amountMinor,
      amount,                                   // major units: 149, 7, 2.5 …
      display: `${meta.symbol}${amount}`,
      perConnect: Math.round((amount / p.connects) * 100) / 100,
      // Legacy INR fields (web/mobile clients still read these)
      priceInPaise: p.prices.INR,
      priceInRupees: p.prices.INR / 100,
    };
  });
  sendSuccess(res, packages);
}

// ─── Get my balance + history ─────────────────────────────────────────────────

export async function getMyConnects(req: AuthenticatedRequest, res: Response): Promise<void> {
  const userId = req.user!.userId;
  const { page, limit, skip } = getPagination(req);

  const [user, txns, total] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { connectsBalance: true } }),
    prisma.connectTransaction.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    }),
    prisma.connectTransaction.count({ where: { userId } }),
  ]);

  if (!user) { sendNotFound(res, 'User'); return; }

  sendSuccess(res, {
    balance: user.connectsBalance,
    transactions: buildPaginatedResult(txns, total, { page, limit, skip }),
  });
}

// ─── Step 1: Create Razorpay order ───────────────────────────────────────────

export async function createConnectOrder(req: AuthenticatedRequest, res: Response): Promise<void> {
  const { packageKey } = req.body as { packageKey: PackageKey };
  const pkg = CONNECT_PACKAGES[packageKey];

  if (!pkg) { sendError(res, 'Invalid package key', 400); return; }

  // Currency is determined by the contractor's signup country, not the client,
  // so the price can't be tampered with from the app.
  const user = await prisma.user.findUnique({
    where: { id: req.user!.userId },
    select: { country: true },
  });
  const currency = currencyForCountry(user?.country);
  const meta = CURRENCY_META[currency];
  const amountMinor = pkg.prices[currency];

  try {
    // ── India → Razorpay (INR) ──────────────────────────────────────────────
    if (meta.gateway === 'razorpay') {
      const order = await razorpay.orders.create({
        amount: amountMinor,
        currency,
        receipt: `connects_${packageKey}_${Date.now()}`,
        notes: { packageKey, connects: String(pkg.connects) },
      });

      sendSuccess(res, {
        gateway: 'razorpay',
        orderId: order.id,
        amount: order.amount,
        currency: order.currency,
        key: process.env.RAZORPAY_KEY_ID,
        packageKey,
      });
      return;
    }

    // ── International → Stripe (AED/SGD …) ─────────────────────────────────────
    if (!stripeEnabled()) {
      sendError(
        res,
        'International checkout is launching soon for your region. Please contact support to buy connects.',
        503,
      );
      return;
    }

    const intent = await stripe.paymentIntents.create({
      amount: amountMinor,
      currency: currency.toLowerCase(),
      automatic_payment_methods: { enabled: true },
      metadata: { userId: req.user!.userId, packageKey, connects: String(pkg.connects) },
    });

    sendSuccess(res, {
      gateway: 'stripe',
      clientSecret: intent.client_secret,
      paymentIntentId: intent.id,
      amount: amountMinor,
      currency,
      key: process.env.STRIPE_PUBLISHABLE_KEY,
      packageKey,
    });
  } catch (err: unknown) {
    console.error('[Connects] createConnectOrder error:', err);
    sendError(res, 'Failed to create payment order', 500);
  }
}

// ─── Step 2: Verify payment + credit connects ─────────────────────────────────

export async function verifyAndCreditConnects(req: AuthenticatedRequest, res: Response): Promise<void> {
  const userId = req.user!.userId;
  const {
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    packageKey,
  } = req.body as {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
    packageKey: PackageKey;
  };

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    sendError(res, 'Missing payment verification fields', 400); return;
  }

  const pkg = CONNECT_PACKAGES[packageKey];
  if (!pkg) { sendError(res, 'Invalid package key', 400); return; }

  // Verify HMAC signature
  const expectedSig = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  if (expectedSig !== razorpay_signature) {
    sendError(res, 'Payment verification failed', 400); return;
  }

  // Idempotency guard: prevent double-crediting same payment
  const existing = await prisma.connectTransaction.findFirst({
    where: { razorpayPaymentId: razorpay_payment_id },
  });
  if (existing) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { connectsBalance: true } });
    sendSuccess(res, { balance: user?.connectsBalance ?? 0 }, 'Already credited');
    return;
  }

  // Razorpay path is always INR.
  const amountMinor = pkg.prices.INR;

  // Credit connects atomically
  const [updatedUser] = await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: { connectsBalance: { increment: pkg.connects } },
      select: { connectsBalance: true },
    }),
    prisma.connectTransaction.create({
      data: {
        userId,
        type: 'purchase',
        amount: pkg.connects,
        description: `Purchased ${pkg.connects} connects (${packageKey} package) — ₹${amountMinor / 100}`,
        razorpayOrderId:   razorpay_order_id,
        razorpayPaymentId: razorpay_payment_id,
        razorpaySignature: razorpay_signature,
        packageKey,
        currency: 'INR',
        gateway: 'razorpay',
        amountMinor,
      },
    }),
  ]);

  sendSuccess(res, { balance: updatedUser.connectsBalance }, `${pkg.connects} connects added to your account`);
}

// ─── Step 2 (international): confirm Stripe payment + credit connects ──────────

export async function verifyStripePayment(req: AuthenticatedRequest, res: Response): Promise<void> {
  const userId = req.user!.userId;
  const { paymentIntentId, packageKey } = req.body as {
    paymentIntentId: string;
    packageKey: PackageKey;
  };

  if (!stripeEnabled()) { sendError(res, 'International payments are not configured', 503); return; }
  if (!paymentIntentId) { sendError(res, 'Missing paymentIntentId', 400); return; }

  const pkg = CONNECT_PACKAGES[packageKey];
  if (!pkg) { sendError(res, 'Invalid package key', 400); return; }

  // Verify the payment with Stripe directly — never trust the client.
  let intent;
  try {
    intent = await stripe.paymentIntents.retrieve(paymentIntentId);
  } catch (err) {
    console.error('[Connects] stripe retrieve error:', err);
    sendError(res, 'Could not verify payment', 502);
    return;
  }

  if (intent.status !== 'succeeded') { sendError(res, 'Payment not completed', 400); return; }
  if (intent.metadata?.userId && intent.metadata.userId !== userId) {
    sendError(res, 'Payment does not belong to this user', 403); return;
  }

  // Idempotency guard: one credit per PaymentIntent
  const existing = await prisma.connectTransaction.findFirst({
    where: { stripePaymentIntentId: paymentIntentId },
  });
  if (existing) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { connectsBalance: true } });
    sendSuccess(res, { balance: user?.connectsBalance ?? 0 }, 'Already credited');
    return;
  }

  const currency = (intent.currency ?? 'inr').toUpperCase();

  const [updatedUser] = await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: { connectsBalance: { increment: pkg.connects } },
      select: { connectsBalance: true },
    }),
    prisma.connectTransaction.create({
      data: {
        userId,
        type: 'purchase',
        amount: pkg.connects,
        description: `Purchased ${pkg.connects} connects (${packageKey} package) — ${currency} ${intent.amount / 100}`,
        stripePaymentIntentId: paymentIntentId,
        packageKey,
        currency,
        gateway: 'stripe',
        amountMinor: intent.amount,
      },
    }),
  ]);

  sendSuccess(res, { balance: updatedUser.connectsBalance }, `${pkg.connects} connects added to your account`);
}

// ─── Get connect cost for a specific job ─────────────────────────────────────

export async function getConnectCostForJob(req: AuthenticatedRequest, res: Response): Promise<void> {
  // GET /connects/cost/:jobId?isPriority=true
  const job = await prisma.job.findUnique({
    where: { id: req.params.jobId },
    select: { budget: true, budgetType: true, currency: true, isSponsored: true },
  });
  if (!job) { sendNotFound(res, 'Job'); return; }
  const isPriority = req.query.isPriority === 'true';
  // Same resolver the charge uses, so preview and charge can never disagree.
  const cost = resolveConnectCost({
    budget: (job as any).budget,
    budgetType: (job as any).budgetType,
    currency: (job as any).currency,
    isPriority,
    isSponsored: (job as any).isSponsored,
  });
  if (cost === 0) { sendSuccess(res, { cost: 0, sponsored: true, balance: undefined, sufficient: true }); return; }
  const user = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { connectsBalance: true } });
  sendSuccess(res, { cost, balance: user?.connectsBalance ?? 0, sufficient: (user?.connectsBalance ?? 0) >= cost, sponsored: false });
}

// ─── Admin: refund all pending bidders on a job ───────────────────────────────

export async function adminRefundJob(req: AuthenticatedRequest, res: Response): Promise<void> {
  // POST /connects/admin/refund-job/:jobId
  const { jobId } = req.params;
  const pendingBids = await prisma.bid.findMany({
    where: { jobId, status: 'pending' },
    include: {
      job: { select: { title: true, budget: true, budgetType: true, currency: true } },
    },
  });
  if (pendingBids.length === 0) { sendSuccess(res, { refunded: 0 }, 'No pending bids to refund'); return; }

  const ops: any[] = [];
  for (const bid of pendingBids) {
    const cost = (bid as any).connectCost || getConnectCost(
      (bid.job as any).budget,
      (bid.job as any).budgetType ?? 'fixed',
      (bid.job as any).currency ?? 'USD',
    );
    ops.push(
      prisma.user.update({ where: { id: bid.contractorId }, data: { connectsBalance: { increment: cost } } }),
      prisma.connectTransaction.create({
        data: {
          userId: bid.contractorId,
          type: 'refund',
          amount: cost,
          bidId: bid.id,
          description: `Connects refunded: job "${(bid.job as any).title}" was cancelled by admin`,
        },
      }),
    );
  }
  await prisma.$transaction(ops);
  sendSuccess(res, { refunded: pendingBids.length }, `Refunded ${pendingBids.length} bidder(s)`);
}

// ─── Admin: connect usage stats ───────────────────────────────────────────────

export async function adminGetConnectStats(_req: AuthenticatedRequest, res: Response): Promise<void> {
  // GET /connects/admin/stats
  const [totalPurchased, totalDebited, totalRefunded, topBuyers, purchasesByPackage] = await Promise.all([
    prisma.connectTransaction.aggregate({ where: { type: 'purchase' }, _sum: { amount: true }, _count: true }),
    prisma.connectTransaction.aggregate({ where: { type: 'debit' }, _sum: { amount: true }, _count: true }),
    prisma.connectTransaction.aggregate({ where: { type: 'refund' }, _sum: { amount: true }, _count: true }),
    prisma.connectTransaction.groupBy({
      by: ['userId'],
      where: { type: 'purchase' },
      _sum: { amount: true },
      orderBy: { _sum: { amount: 'desc' } },
      take: 10,
    }),
    // Purchases grouped by package — correctly named (was "monthlyRevenue", which was wrong)
    prisma.connectTransaction.groupBy({
      by: ['packageKey'],
      where: { type: 'purchase' },
      _sum: { amount: true },
      _count: true,
    }),
  ]);

  // Real monthly revenue: purchases grouped by calendar month (last 12 months)
  const twelveMonthsAgo = new Date();
  twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);
  const monthlyRevenue = await prisma.$queryRaw<Array<{ month: string; connects: number; transactions: number }>>`
    SELECT
      TO_CHAR(DATE_TRUNC('month', "createdAt"), 'YYYY-MM') AS month,
      SUM(amount)::int                                      AS connects,
      COUNT(*)::int                                         AS transactions
    FROM "ConnectTransaction"
    WHERE type = 'purchase'
      AND "createdAt" >= ${twelveMonthsAgo}
    GROUP BY DATE_TRUNC('month', "createdAt")
    ORDER BY DATE_TRUNC('month', "createdAt") DESC
  `;

  sendSuccess(res, { totalPurchased, totalDebited, totalRefunded, topBuyers, purchasesByPackage, monthlyRevenue });
}

// ─── Admin: manually grant connects to a user ─────────────────────────────────

export async function adminGrantConnects(req: AuthenticatedRequest, res: Response): Promise<void> {
  // POST /connects/admin/grant/:userId
  const { userId } = req.params;
  const { amount, reason } = req.body as { amount: number; reason?: string };

  if (!amount || typeof amount !== 'number' || amount <= 0 || !Number.isInteger(amount)) {
    sendError(res, 'amount must be a positive integer', 400); return;
  }

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, firstName: true, lastName: true, role: true } });
  if (!user) { sendNotFound(res, 'User'); return; }

  const [updatedUser] = await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: { connectsBalance: { increment: amount } },
      select: { connectsBalance: true },
    }),
    prisma.connectTransaction.create({
      data: {
        userId,
        type: 'grant',
        amount,
        description: reason
          ? `Admin grant: ${reason}`
          : `Admin manually granted ${amount} connects`,
      },
    }),
  ]);

  sendSuccess(res, {
    userId,
    name: `${user.firstName} ${user.lastName}`,
    newBalance: updatedUser.connectsBalance,
    granted: amount,
  }, `Granted ${amount} connects to ${user.firstName} ${user.lastName}`);
}
