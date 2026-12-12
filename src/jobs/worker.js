/**
 * Background worker — BullMQ queues + cron schedules.
 *
 * Started in-process by `src/server.js` when ENABLE_WORKERS=true,
 * or independently by `npm run workers:start` for a dedicated worker
 * dyno in production.
 *
 * Queues:
 *   media-processing   — FFmpeg compress, poster gen
 *   email-send         — outbound transactional + campaign emails
 *   whatsapp-send      — Smartcomm outbound WA messages
 *   webhooks-replay    — failed inbound webhook retries
 *   ai-embed           — RAG ingest jobs
 *   report-generate    — weekly Sales + Customer reports (V2.2 §6.30)
 *   cos-plan-exec      — Chief-of-Staff batch-plan execution (PR3)
 *
 * Cron jobs (timezone Africa/Lagos):
 *   daily 07:00      — AI Briefing
 *   daily 02:00      — Layaway abandonment check (V2.2 §6.2 — auto-cancel 60d)
 *   Sat 20:00        — Weekly Sales & Customer Reports
 *   daily 06:00      — FX rate refresh
 *   twice/day        — Low-stock alerts
 *   every 15m        — Pending action expiry sweep (Praxis)
 *   every 30m        — Layaway gentle payment reminder
 *   every 30m        — Invoice reminder sweep (F-10)
 *   every 2m         — Workspace task/event reminder sweep (remind_at)
 *   every 1m         — HR clock-out reminders (−5 / at / +5 min of close time)
 *   every 30m        — Webhook replay sweep (H-4 — re-drive stuck webhooks)
 *   every 10m        — Nomba ledger reconciliation (pull-based webhook safety net)
 *   every 5m         — Temporary discount expiry (restore sale prices at period end)
 *   daily 03:00      — Soft-FK reconciliation sweep (F-13)
 *   daily 03:30      — Catalogue Trash purge (15-day grace window)
 *   Sun 02:00        — GeoLite2-Country database auto-update (MaxMind)
 *   09:00 & 18:00    — Social Studio Apify metrics sync (follower count + bio)
 */

"use strict";

const cron = require("node-cron");
const { Queue, Worker } = require("bullmq");
const { config } = require("../config/env");
const { logger } = require("../config/logger");
const { getClient: getRedisClient } = require("../config/redis");
const { refreshBrands } = require("../config/brands");
const { withCronLock } = require("./cron-lock");
const { captureError } = require("../modules/kaizen/errors/errors.capture");

const queueNames = [
  "media-processing",
  "email-send",
  "whatsapp-send",
  "instagram-send",
  "webhooks-replay",
  "ai-embed",
  "report-generate",
  "cart-ttl",
  "kaizen-backup",
  "calls-lifecycle",
  "cos-plan-exec",
];

const queues = new Map();
const workers = [];
const cronJobs = [];
let outboxTimer = null;

// How often the worker drains committed outbox rows (H-2). Fast enough that a
// paid order's GL post lands within seconds of commit.
const OUTBOX_POLL_MS = 5000;

function getQueue(name) {
  if (!queues.has(name)) throw new Error(`queue ${name} not initialised`);
  return queues.get(name);
}

async function startWorkers() {
  const connection = getRedisClient();

  // Load the brand registry before any cron fans out across brands. Safe to
  // call even if the host process already refreshed it at boot.
  await refreshBrands();

  // Initialise queues
  for (const name of queueNames) {
    queues.set(name, new Queue(name, { connection }));
  }

  // Workers — each pulls in its processor lazily
  const handlers = {
    "media-processing": require("./processors/media-processor"),
    "email-send": require("./processors/email-processor"),
    "whatsapp-send": require("./processors/whatsapp-processor"),
    "instagram-send": require("./processors/instagram-processor"),
    "webhooks-replay": require("./processors/webhooks-replay-processor"),
    "ai-embed": require("./processors/ai-embed-processor"),
    "report-generate": require("./processors/report-processor"),
    "cart-ttl": require("./processors/cart-ttl-processor").processCartTtl,
    "kaizen-backup": require("./processors/kaizen-backup-processor"),
    "calls-lifecycle": require("./processors/calls-processor"),
    "cos-plan-exec": require("./processors/cos-plan-exec-processor"),
  };

  for (const [name, processor] of Object.entries(handlers)) {
    const worker = new Worker(name, processor, { connection, concurrency: 4 });
    worker.on("failed", (job, err) => {
      logger.error({ queue: name, jobId: job?.id, err }, "job failed");
      // Report to Kaizen (grouped) — fire-and-forget, never throws.
      captureError(err, null, {
        source: "worker",
        code: `JOB_${job?.name || name}`,
        severity: "error",
        context: { queue: name, jobId: job?.id, job_name: job?.name },
      });
    });
    worker.on("completed", (job) =>
      logger.debug({ queue: name, jobId: job?.id }, "job completed"),
    );
    workers.push(worker);
  }

  // ── Cron schedules ─────────────────────────────────────
  // Every job runs under a Postgres advisory lock (jobs/cron-lock.js) so a
  // second worker instance — or ENABLE_WORKERS=true on the API alongside a
  // dedicated worker — cannot double-run it (double email sends, double
  // billing). `perInstance: true` opts a job OUT of the lock: jobs that
  // maintain per-PROCESS state (in-memory brand registry, local mmdb file)
  // must run in every instance, not once per fleet.
  const scheduleCron = (name, expr, fn, { perInstance = false } = {}) => {
    const run = perInstance ? fn : () => withCronLock(name, fn);
    const job = cron.schedule(
      expr,
      async () => {
        try {
          await run();
        } catch (err) {
          logger.error({ err, cron: name }, "cron job failed");
        }
      },
      { timezone: config.TZ },
    );
    cronJobs.push({ name, job });
    logger.info({ cron: name, expr, locked: !perInstance }, "cron scheduled");
  };

  const { runDailyAiBriefing } = require("./schedulers/ai-briefing");
  const {
    runWeeklySalesReport,
    runWeeklyCustomerReport,
  } = require("./schedulers/weekly-reports");
  const {
    runLayawayAbandonmentSweep,
  } = require("./schedulers/layaway-abandonment");
  const { runFxRateRefresh } = require("./schedulers/fx-rates");
  const { runLowStockAlerts } = require("./schedulers/low-stock");
  const {
    runPendingActionExpirySweep,
  } = require("./schedulers/ai-pending-expiry");
  const { runLayawayReminders } = require("./schedulers/layaway-reminders");
  const {
    runAbandonedCheckoutSweep,
  } = require("./schedulers/abandoned-checkout");
  const { runBirthdayWishes } = require("./schedulers/birthday-wishes");
  const { runWorkflowTimeoutSweep } = require("./schedulers/workflow-timeout");
  const {
    runCampaignStateTransitions,
  } = require("./schedulers/campaign-state-transition");
  const {
    runCampaignMetricsRollup,
  } = require("./schedulers/campaign-metrics-rollup");
  const { runUgcIngestionSweep } = require("./schedulers/ugc-ingest");
  const {
    runScheduledEmailSends,
  } = require("./schedulers/email-campaign-send");
  const {
    runInboundEmailPoll,
  } = require("./schedulers/email-imap-poll");
  const { runAiInsightsSweep } = require("./schedulers/ai-insights-sweep");
  const {
    runRetentionStrategyTick,
  } = require("./schedulers/retention-strategy-tick");
  const {
    runRetentionStrategyScan,
  } = require("./schedulers/retention-strategy-scan");
  const { runCrownStreakScan } = require("./schedulers/crown-streak-scan");
  const {
    runSubscriptionBilling,
  } = require("./schedulers/subscription-billing");
  const { runInvoiceReminderSweep } = require("./schedulers/invoice-reminders");
  const {
    runSoftFkReconciliation,
  } = require("./schedulers/soft-fk-reconciliation");
  const {
    runChemicalReconciliation,
  } = require("./schedulers/chemical-reconciliation");
  const { runMissingWigCheck } = require("./schedulers/missing-wig-check");
  const { runWebhookReplaySweep } = require("./schedulers/webhook-replay");
  const {
    runNombaLedgerSyncSweep,
  } = require("./schedulers/nomba-ledger-sync");
  const { runIgTokenRefreshSweep } = require("./schedulers/ig-token-refresh");
  const {
    runIgEchoSubscriptionWatchdog,
  } = require("./schedulers/ig-echo-watchdog");
  const { runGeoIpDatabaseUpdate } = require("./schedulers/geoip-updater");
  const {
    runCatalogueTrashPurge,
  } = require("./schedulers/catalogue-trash-purge");
  const { runHrAttendanceSweep } = require("./schedulers/hr-attendance");
  const {
    runClockoutReminderSweep,
  } = require("./schedulers/hr-clockout-reminders");
  const {
    runAppraisalAutoScore,
  } = require("./schedulers/hr-appraisal-autoscore");
  const { runEsignReminderSweep } = require("./schedulers/esign-reminders");
  const {
    runWorkspaceReminderSweep,
  } = require("./schedulers/workspace-reminders");
  const {
    runStylistOfferSweep,
    runStylistCertificationSweep,
  } = require("./schedulers/stylist-programme-sweep");
  const { runChurnRiskScoring } = require("./schedulers/churn-risk-scoring");
  const { runSegmentPresetRefresh } = require("./schedulers/segment-presets");
  const {
    runCosAccountabilitySweep,
  } = require("./schedulers/cos-accountability");
  const {
    runSocialDeadlineSweep,
  } = require("./schedulers/social-deadline-sweep");
  const {
    runSocialMetricsSync,
  } = require("./schedulers/social-metrics-sync");

  // Re-sync the brand registry so a business provisioned by the API process
  // reaches this worker's crons without a restart. Per-instance: it refreshes
  // THIS process's in-memory Set — every instance must run it itself.
  scheduleCron("brand-registry-refresh", "*/5 * * * *", refreshBrands, {
    perInstance: true,
  });
  scheduleCron("ugc-ingestion", "*/10 * * * *", runUgcIngestionSweep);

  // ── Kaizen (maintenance console) ─────────────────────────
  scheduleCron(
    "kaizen-health-tick",
    "* * * * *",
    require("./schedulers/kaizen-health-tick").run,
  );
  scheduleCron(
    "kaizen-logical-backup",
    "30 2 * * *",
    require("./schedulers/kaizen-logical-backup").run,
  );
  scheduleCron(
    "kaizen-fullvolume-backup",
    "0 3 * * *",
    require("./schedulers/kaizen-fullvolume-backup").run,
  );
  scheduleCron(
    "kaizen-restore-drill",
    "0 4 * * 0",
    require("./schedulers/kaizen-restore-drill").run,
  );
  scheduleCron(
    "kaizen-maintenance-tick",
    "0 * * * *",
    require("./schedulers/kaizen-maintenance-tick").run,
  );
  // Kaizen alert subscribers (this process emits backup/drill events).
  require("../modules/kaizen/alerts/alerts.subscribers").init();
  scheduleCron(
    "daily-ai-briefing",
    config.CRON_DAILY_AI_BRIEFING,
    runDailyAiBriefing,
  );
  scheduleCron(
    "weekly-sales-report",
    config.CRON_WEEKLY_SALES_REPORT,
    runWeeklySalesReport,
  );
  scheduleCron(
    "weekly-customer-report",
    config.CRON_WEEKLY_CUSTOMER_REPORT,
    runWeeklyCustomerReport,
  );
  // Chief of Staff (PR4): hourly risk radar + follow-up nudges + evening review.
  scheduleCron(
    "cos-accountability",
    config.CRON_COS_ACCOUNTABILITY,
    runCosAccountabilitySweep,
  );
  // Social Studio: hourly nudge/escalate for overdue proof-of-publish posts.
  scheduleCron(
    "social-deadline-sweep",
    config.CRON_SOCIAL_DEADLINE_SWEEP,
    runSocialDeadlineSweep,
  );
  // Social Studio: twice-daily Apify pull of follower count + bio for every
  // connected account (09:00 & 18:00 Lagos by default).
  scheduleCron(
    "social-metrics-sync",
    config.CRON_SOCIAL_METRICS_SYNC,
    runSocialMetricsSync,
  );
  scheduleCron(
    "layaway-abandonment",
    config.CRON_LAYAWAY_ABANDONMENT_CHECK,
    runLayawayAbandonmentSweep,
  );
  scheduleCron(
    "fx-rate-refresh",
    config.CRON_FX_RATE_REFRESH,
    runFxRateRefresh,
  );
  scheduleCron(
    "low-stock-alerts",
    config.CRON_LOW_STOCK_ALERTS,
    runLowStockAlerts,
  );
  scheduleCron(
    "ai-pending-expiry",
    "*/15 * * * *",
    runPendingActionExpirySweep,
  );
  scheduleCron("layaway-reminders", "*/30 * * * *", runLayawayReminders);
  // Pre-order + rewig safety net (owner rule: rewig is always tried before an
  // item is confirmed unavailable) — catches what moves no stock, e.g. Rewig
  // adjacency switched on or a size family linked. Off the hour on purpose.
  {
    const { runPreorderRewigSweep } = require("./schedulers/preorder-rewig-sweep");
    scheduleCron("preorder-rewig-sweep", "23 * * * *", runPreorderRewigSweep);
  }
  // Abandoned checkouts (Flexi Pay D10): nudge at ~2h, expire self-serve at
  // ~48h (staff channels on the slow lane) — windows read live from
  // installment_settings each run.
  scheduleCron("abandoned-checkout", "*/30 * * * *", runAbandonedCheckoutSweep);
  // Birthday wishes — Communications Studio `birthday_wish` automation.
  // 09:00 Africa/Lagos = 08:00 UTC. Dispatcher deduplicates per year, so
  // a restart, retry, or manual re-trigger the same day is a no-op.
  scheduleCron("birthday-wishes", "0 8 * * *", runBirthdayWishes);
  // Nightly HR attendance: reconcile + query reminders + lapsed off-site.
  // 21:00 Africa/Lagos — attendance is now live all day (Socket.io pushes
  // every punch to the Attendance tab), so this only settles the books at
  // day's end rather than being the thing anyone waits on.
  scheduleCron("hr-attendance-sweep", "0 21 * * *", runHrAttendanceSweep);
  // Clock-out reminders: every minute, nudge staff still clocked in as their
  // closing time approaches (−5 / at / +5 min). Cheap indexed no-op when
  // nobody is due; each nudge is claimed once via shared.clockout_reminders.
  scheduleCron("hr-clockout-reminders", "* * * * *", runClockoutReminderSweep);
  scheduleCron("hr-appraisal-autoscore", "30 2 * * *", runAppraisalAutoScore);
  scheduleCron("esign-reminder-sweep", "0 9 * * *", runEsignReminderSweep);
  // Task/event reminders (remind_at) — every 2 min so a "15 minutes before"
  // nudge lands close to on time; the sweep is a cheap indexed no-op when
  // nothing is due.
  scheduleCron(
    "workspace-reminders",
    "*/2 * * * *",
    runWorkspaceReminderSweep,
  );
  scheduleCron("email-campaign-send", "* * * * *", runScheduledEmailSends);
  // Inbound email: poll each brand's Hostinger mailbox over IMAP every 2 min
  // and thread customer replies into the Smartcomm inbox (two-way email
  // without Cloudflare Email Routing). Under the cron lock so a second worker
  // instance can't double-poll.
  scheduleCron("inbound-email-poll", "*/2 * * * *", runInboundEmailPoll);
  scheduleCron("ai-insights-sweep", "*/30 * * * *", runAiInsightsSweep);
  // Hourly synthetic ping against every active AI vendor: green/red status
  // chip on AI Control turns red within an hour of a real outage instead of
  // waiting for a shopper to hit it.
  scheduleCron(
    "ai-vendor-health-ping",
    config.CRON_AI_VENDOR_HEALTH_PING,
    async () => {
      require("../modules/ai_governance/health.service").pingAllVendorsInBackground(
        { source: "cron" },
      );
    },
  );
  // Retention strategy engine: advance due enrolments every minute; scan for
  // time-based triggers + expire stale points nightly (02:30 Lagos). The
  // legacy retention-workflows cron was retired — see migrations/template/000085
  // for the rules-to-strategies migrator.
  scheduleCron(
    "retention-strategy-tick",
    "* * * * *",
    runRetentionStrategyTick,
  );
  scheduleCron(
    "retention-strategy-scan",
    "30 2 * * *",
    runRetentionStrategyScan,
  );
  // Crown streaks: daily nudge/freeze/break sweep (08:15 UTC = 09:15 Lagos).
  scheduleCron("crown-streak-scan", "15 8 * * *", runCrownStreakScan);
  // CRM: nightly churn-risk recency scoring (02:45) feeds the Win-back
  // buckets + contact-360 churn pill; segment presets + counts at 04:00.
  scheduleCron("churn-risk-scoring", "45 2 * * *", runChurnRiskScoring);
  scheduleCron("segment-presets", "0 4 * * *", runSegmentPresetRefresh);
  scheduleCron("subscription-billing", "0 3 * * *", runSubscriptionBilling);
  scheduleCron("workflow-timeout", "*/10 * * * *", runWorkflowTimeoutSweep);
  scheduleCron(
    "campaign-state-transition",
    "* * * * *",
    runCampaignStateTransitions,
  );
  scheduleCron(
    "campaign-metrics-rollup",
    "*/5 * * * *",
    runCampaignMetricsRollup,
  );
  scheduleCron("invoice-reminders", "*/30 * * * *", runInvoiceReminderSweep);
  scheduleCron("webhook-replay", "*/30 * * * *", runWebhookReplaySweep);
  // Nomba ledger reconciliation (owner decision 2026-07): pull-based safety
  // net independent of webhooks — asks the account's own credit/debit ledger
  // every 10 min and parks any unmatched CREDIT into POS Reconciliation.
  scheduleCron(
    "nomba-ledger-sync",
    "*/10 * * * *",
    runNombaLedgerSyncSweep,
  );
  // IG long-lived tokens die after ~60 days; rotate weekly so the two
  // brands' Instagram inboxes never silently disconnect.
  scheduleCron("ig-token-refresh", "20 3 * * *", runIgTokenRefreshSweep);
  // Hourly: re-assert each IG account's webhook-field subscription
  // (messages/reactions/seen) — it lives on Meta's side and drifts; when
  // it does, DMs, app-reply echoes, ticks or badges silently stop syncing.
  scheduleCron("ig-echo-watchdog", "40 * * * *", runIgEchoSubscriptionWatchdog);
  scheduleCron("soft-fk-reconciliation", "0 3 * * *", runSoftFkReconciliation);
  // Every minute — start any scheduled sale whose start date has arrived, and
  // end any sale whose period has closed (restoring the pre-sale prices). The
  // status read also settles both lazily; this is what makes a sale go live
  // (and stop) on the dot without anyone opening the Hub.
  scheduleCron(
    "temporary-discount-expiry",
    "* * * * *",
    require("./schedulers/temporary-discount").runTemporaryDiscountSweep,
  );
  // Daily 03:30 — purge catalogue Trash past its 15-day grace window.
  scheduleCron("catalogue-trash-purge", "30 3 * * *", runCatalogueTrashPurge);
  scheduleCron(
    "chemical-reconciliation",
    "30 3 2 * *",
    runChemicalReconciliation,
  );
  // Daily 08:00 — flag wigs sitting too long with a stylist (accountability).
  scheduleCron("missing-wig-check", "0 8 * * *", runMissingWigCheck);
  // Stylist programme (§6.26): offer expiry + referral hold release every
  // 15 min; certification reminders/auto-lapse nightly (03:15 Lagos).
  scheduleCron("stylist-offer-sweep", "*/15 * * * *", runStylistOfferSweep);
  scheduleCron(
    "stylist-certification-sweep",
    "15 3 * * *",
    runStylistCertificationSweep,
  );
  // Per-instance: downloads the GeoLite2 mmdb to THIS instance's local disk.
  scheduleCron(
    "geoip-db-update",
    config.CRON_GEOIP_DB_UPDATE,
    runGeoIpDatabaseUpdate,
    { perInstance: true },
  );

  // ── Transactional outbox dispatcher (H-2) ──────────────
  // Register the durable event handlers IN THIS PROCESS (the dispatcher runs
  // here), then poll committed outbox rows. The poller is re-entrancy-guarded
  // inside dispatchDue and uses SKIP LOCKED, so it is safe alongside a second
  // instance.
  const outbox = require("../shared/outbox/outbox");
  // Register every durable order.paid consumer in THIS process (the dispatcher
  // runs here). Each registers a named, idempotent handler with the outbox.
  require("../modules/accounting/accounting.subscribers"); // GL post
  require("../modules/invoicing/invoicing.subscribers"); // auto-invoice
  require("../shared/hr_payroll/commission.subscribers"); // commission accrual
  require("../modules/logistics/logistics.subscribers"); // dispatch delivery
  require("../modules/retention/retention.subscribers"); // loyalty + streak
  require("../shared/notifications/notifications.subscribers"); // rep notification
  require("../modules/sales/timeline.subscribers"); // order.paid → timeline event
  require("../modules/sales/receipt.subscribers"); // order.paid → archive receipt PDF
  require("../modules/sales/stock-shortfall.subscribers"); // paid order with nothing to draw → ops + Kaizen
  require("../modules/catalogue/temporary-discount.alerts"); // sale started / ended → executives
  require("../modules/sales/payment-comms.subscribers"); // part-payment receipt + milestone → Comms Studio
  require("../modules/sales/overpayment.subscribers"); // order.overpaid → finance: refund or hold as credit
  require("../modules/sales/order-lifecycle-comms.subscribers"); // order.created → proforma invoice + placement email; order.paid → payment-confirmed email
  require("../modules/sales/duplicate-resolve.subscribers"); // order.paid → cancel pending duplicate twins
  require("../modules/sales/amendment.subscribers"); // order.amended → customer letter + invoice PDF + Studio job
  require("../modules/stock/stock.subscribers"); // variant.created → seed stock level
  require("../modules/sales/preorder-allocation.subscribers"); // stock.received → draw/reserve waiting pre-orders (+ ops/sales notify)
  require("../modules/service_jobs/service-jobs.subscribers"); // order.deposit_met + order.paid → service job
  require("../modules/stylist_programme/stylist.subscribers"); // order.paid → stylist referral accrual
  require("../modules/brand_tracking/tracking.subscribers"); // order.paid → server-side Meta Purchase (CAPI)
  require("../modules/business_setup/webhooks.service"); // webhook.received → dispatch
  // webhook.received → smartcomm inbox ingest (meta_whatsapp / meta_instagram /
  // cloudflare_email). Without this require, a standalone worker completes the
  // outbox event with only webhook-dispatch registered and inbound messages
  // silently never reach the inbox (events are marked done, not retried).
  require("../modules/smartcomm/smartcomm.subscribers");
  // webhook.received → WhatsApp voice-call ingest (durable leg of the calls
  // fast path — same "must register in THIS process" reasoning as above).
  require("../modules/calls/calls.subscribers");
  // Approval inbox wiring — needed here too, because the workflow TIMEOUT
  // sweep runs in this process and escalates stages (which must move the task
  // to the new approver).
  require("../shared/approvals/approvals.subscribers");

  // ── Realtime relays (DEFECT-3) ──────────────────────────
  // The outbox consumers and cron sweeps above emit domain events IN THIS
  // process. Register the realtime relays here too, so those events reach
  // connected clients via the Redis emitter bridge (realtime/emitter.js)
  // instead of dying unheard when the worker runs as a separate process.
  // Each register is idempotent — in-process dev (ENABLE_WORKERS=true on
  // the API) already registered them during socket init.
  require("../realtime/stock-realtime").registerStockRealtime();
  require("../realtime/sales-realtime").registerSalesRealtime();
  require("../realtime/onboarding-realtime").registerOnboardingRealtime();
  require("../realtime/service-jobs-realtime").registerServiceJobsRealtime();
  require("../realtime/workflow-realtime").registerWorkflowRealtime();
  require("../realtime/campaign-realtime").registerCampaignRealtime();
  require("../realtime/praxis-realtime").registerPraxisRealtime();
  require("../realtime/cos-realtime").registerCosRealtime();
  require("../realtime/insights-realtime").registerInsightsRealtime();
  require("../realtime/attendance-realtime").registerAttendanceRealtime();
  require("../shared/goals/goals.subscribers").registerGoalsSubscribers();
  require("../modules/chief_of_staff/cos.memory.subscribers").registerCosMemorySubscribers();
  require("../modules/chief_of_staff/cos.celebrations").registerCosCelebrations();
  require("../modules/smartcomm/smartcomm.realtime"); // self-registers, guarded
  require("../modules/calls/calls.realtime"); // self-registers, guarded

  outboxTimer = setInterval(() => {
    outbox
      .dispatchDue()
      .catch((err) => logger.error({ err }, "outbox dispatch tick failed"));
  }, OUTBOX_POLL_MS);
  outboxTimer.unref();
  logger.info({ pollMs: OUTBOX_POLL_MS }, "outbox dispatcher started");
}

async function stopWorkers() {
  if (outboxTimer) {
    clearInterval(outboxTimer);
    outboxTimer = null;
  }
  for (const { job } of cronJobs) job.stop();
  await Promise.allSettled(workers.map((w) => w.close()));
  await Promise.allSettled([...queues.values()].map((q) => q.close()));
  queues.clear();
  workers.length = 0;
  cronJobs.length = 0;
}

module.exports = { startWorkers, stopWorkers, getQueue };
