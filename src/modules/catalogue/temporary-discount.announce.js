/**
 * Temporary discount — the customer announcement email.
 *
 * Owner (Nov 2026): once a sale is set up, "review the message directly in a
 * popup … default should be short and compelling. Lovely. Not very formal …
 * if we agree to send it, it filters all [customers with] email addresses and
 * sends the message out to them. The AI already drafts the message as the
 * campaign is created — Gemini, with a fallback to DeepSeek."
 *
 *   draft    → Praxis writes {subject, body} for THIS sale in the brand's voice
 *              (Gemini → DeepSeek → a written template, so the popup never
 *              comes up empty). Metered under `sale_announcement_ai`.
 *   audience → how many customers would receive it (email on file, not
 *              unsubscribed, not "do not contact" — the Email Campaigns rule).
 *   send     → the owner's (edited) message becomes an Email Campaigns
 *              template + campaign to every such customer; the campaign
 *              pipeline adds the brand frame, the unsubscribe link and the
 *              open/click tracking. Once per sale.
 *   process  → the minute sweep sends it in batches (Email Campaigns sends at
 *              most 1,000 per call) until every recipient has had it.
 */

"use strict";

const tdRepo = require("./temporary-discount.repo");
const { query } = require("../../config/database");
const { assertBrand } = require("../../config/brands");
const { AppError, NotFoundError } = require("../../utils/errors");
const { logger } = require("../../config/logger");
const { audit } = require("../../middleware/audit");

const FEATURE_KEY = "sale_announcement_ai";
const CUSTOMER_FILTER = { contact_type: ["customer"] };

// Lazy requires — these pull in the email/LLM stacks, which the sale engine
// itself never needs (and the sweep only touches when there is work).
const emailService = () => require("../email_campaigns/email-campaigns.service");
const emailRepo = () => require("../email_campaigns/email-campaigns.repo");

const fmtNgn = (n) => `₦${Number(n).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;

/** "₦20,000 off everything" / "10% off everything". */
function offerLine(run) {
  return run.discount_type === "percentage"
    ? `${Number(run.value)}% off everything`
    : `${fmtNgn(run.value)} off everything`;
}

function dateLine(iso) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(new Date(iso));
}

function bundleLine(run) {
  if (run.bundle_mode === "same")
    return `Bundles get it too: ${run.discount_type === "percentage" ? `${Number(run.value)}%` : fmtNgn(run.value)} off each bundle.`;
  if (run.bundle_mode === "own" && run.bundle_discount_type && run.bundle_value)
    return `Bundles get their own treat: ${run.bundle_discount_type === "percentage" ? `${Number(run.bundle_value)}%` : fmtNgn(run.bundle_value)} off each bundle.`;
  return "Bundles keep their usual (already discounted) price.";
}

/** The written fallback — casual, short, never blank. */
function templateDraft({ run, brandName }) {
  const subject =
    run.discount_type === "percentage"
      ? `${Number(run.value)}% off everything at ${brandName} 💕`
      : `${fmtNgn(run.value)} off everything at ${brandName} 💕`;
  const body = [
    "Hi {{first_name}},",
    `Our sale is on! Enjoy ${offerLine(run)} at ${brandName} — your favourite pixies, bobs and curls included.`,
    `It runs until ${dateLine(run.period_end)}, then prices go back to normal. ${bundleLine(run)}`,
    "If you've had your eye on something, now's the time. Tap below and treat yourself.",
    `With love,\n${brandName}`,
  ].join("\n\n");
  return { subject, body };
}

const SYSTEM = [
  "You write short marketing emails for a Nigerian luxury wig brand's own customers.",
  "Voice: warm, friendly, a little playful — like a stylist texting a client she likes. NOT corporate, no stiff phrases, no 'Dear valued customer'.",
  "Keep it SHORT: a punchy subject line (max 60 characters, one emoji allowed) and a body of 50–90 words in 2–4 short paragraphs.",
  "Start the body with exactly: Hi {{first_name}},  — keep {{first_name}} as written (it is filled in per customer).",
  "Say the offer and the end date clearly. Mention how bundles are treated in one short line.",
  "Never invent facts: no fake reviews, no stock claims, no prices other than the ones given, no codes.",
  "Do not add links or buttons — a 'Shop the sale' button is added under the message.",
  'Reply with ONLY a JSON object: {"subject": "...", "body": "..."} — body as plain text with \\n\\n between paragraphs.',
].join("\n");

function userPrompt({ run, brandName, voice }) {
  return [
    `Brand: ${brandName}`,
    voice && voice.tone ? `Brand tone notes: ${voice.tone}` : "",
    `Offer: ${offerLine(run)} (website and in store).`,
    `Starts: ${dateLine(run.period_start)}. Ends: end of ${dateLine(run.period_end)}.`,
    bundleLine(run),
    "Write the announcement email.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Pull {subject, body} out of a model reply (fenced or not). */
function parseDraft(text) {
  if (!text) return null;
  const s = String(text);
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(s.slice(start, end + 1));
    const subject = String(obj.subject || "").trim().slice(0, 150);
    const body = String(obj.body || "").trim().slice(0, 4000);
    if (subject.length < 3 || body.length < 20) return null;
    return { subject, body };
  } catch {
    return null;
  }
}

async function loadRunOr404(brand, discount_id) {
  const run = await tdRepo.loadRun({ brand, discount_id });
  if (!run) throw new NotFoundError("Sale");
  return run;
}

async function brandContext(brand) {
  const { rows } = await query(
    `SELECT display_name, praxis_voice_profile FROM shared.business_config WHERE business_key = $1`,
    [brand],
  );
  const row = rows[0] || {};
  return {
    brandName: row.display_name || (brand === "faitlynhair" ? "Faitlyn Hair" : "Pixie Girl"),
    voice: row.praxis_voice_profile || null,
  };
}

/**
 * Draft the announcement. Never throws for an AI problem — the written
 * template is the last resort, and `provider` says which one answered.
 */
async function draft({ brand, user, discount_id }) {
  const run = await loadRunOr404(brand, discount_id);
  const { brandName, voice } = await brandContext(brand);
  const fallback = { ...templateDraft({ run, brandName }), provider: "template" };

  const governance = require("../ai_governance/governance.service");
  const gate = await governance
    .canUseFeature({
      user_id: user ? user.user_id : null,
      feature_key: FEATURE_KEY,
      is_ceo: !!(user && user.is_ceo),
      business: brand,
    })
    .catch(() => ({ ok: false, reason: "GATE_UNAVAILABLE" }));
  if (!gate.ok) return { ...fallback, note: gate.reason || "AI_UNAVAILABLE" };

  const prompt = userPrompt({ run, brandName, voice });

  // 1. Gemini (metered by the AI-run helper).
  try {
    const aiRun = require("../../services/ai-run.service");
    const r = await aiRun.runGeminiCall({
      feature_key: FEATURE_KEY,
      business: brand,
      user_id: user ? user.user_id : null,
      call_type: "draft_generation",
      gemini: {
        system: SYSTEM,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.8,
        maxOutputTokens: 500,
        thinkingBudget: 0,
        timeoutMs: 20000,
      },
    });
    const parsed = parseDraft(r && r.text);
    if (parsed) return { ...parsed, provider: "gemini" };
  } catch (err) {
    logger.warn({ err: err.message, brand }, "sale announcement: gemini draft failed, trying deepseek");
  }

  // 2. DeepSeek.
  try {
    const llm = require("../../services/llm.service");
    const vendor = await llm.resolveVendor("deepseek");
    if (vendor) {
      const started = Date.now();
      const r = await llm.chat({
        vendor,
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: prompt },
        ],
        temperature: 0.8,
        max_tokens: 500,
      });
      const usage = r.usage || {};
      governance
        .recordUsage({
          usage: {
            user_id: user ? user.user_id : null,
            feature_key: FEATURE_KEY,
            business: brand,
            provider: "deepseek",
            model: r.model || vendor.default_model,
            call_type: "draft_generation",
            input_tokens: usage.prompt_tokens || 0,
            output_tokens: usage.completion_tokens || 0,
            total_tokens: usage.total_tokens || 0,
            cost_native: "0",
            cost_ngn: "0",
            was_successful: true,
            latency_ms: Date.now() - started,
          },
        })
        .catch(() => {});
      const parsed = parseDraft(r && r.content);
      if (parsed) return { ...parsed, provider: "deepseek" };
    }
  } catch (err) {
    logger.warn({ err: err.message, brand }, "sale announcement: deepseek draft failed, using template");
  }

  return fallback;
}

/** How many customers an announcement would reach right now. */
async function audience({ brand, discount_id }) {
  const run = await loadRunOr404(brand, discount_id);
  const count = await emailRepo()
    .emailableContacts({ brand, filter: CUSTOMER_FILTER })
    .then((rows) => (Array.isArray(rows) ? rows.length : 0))
    .catch(() => null);
  return {
    recipients: count,
    status: run.announcement_status || null,
    sent_to: run.announcement_recipients || null,
    announced_at: run.announced_at || null,
  };
}

/** Plain text → the template's HTML (escaped; paragraphs; a CTA button). */
function bodyToHtml(body) {
  const esc = (s) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const paras = String(body)
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 16px;line-height:1.6;">${esc(p).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
  return `${paras}
<p style="margin:24px 0 8px;"><a href="{{cta_url}}" style="display:inline-block;padding:12px 22px;border-radius:999px;background:#690909;color:#ffffff;text-decoration:none;font-weight:600;">{{cta_label}}</a></p>`;
}

/**
 * Send the owner's message to every customer with an email address (consent
 * rules applied), once per sale. Queues the campaign; the minute sweep sends
 * it in batches (processAnnouncements).
 */
async function send({ brand, user, request_id, discount_id, subject, body }) {
  const run = await loadRunOr404(brand, discount_id);
  if (!["scheduled", "active"].includes(run.status))
    throw new AppError("SALE_NOT_OPEN", "Sale is not open", 409, {
      user_message: "This sale has already ended — there is nothing to announce.",
    });
  if (run.announcement_status && run.announcement_status !== "failed")
    throw new AppError("ALREADY_ANNOUNCED", "Sale already announced", 409, {
      user_message: "This sale has already been announced to your customers.",
    });

  const brandUrls = require("../../utils/brand-urls");
  const site = (await brandUrls.publicBaseUrl(brand).catch(() => "")) || "";
  const actor = user || { user_id: null };
  const label = offerLine(run);
  const svc = emailService();

  const tpl = await svc.createTemplate({
    brand,
    user: actor,
    request_id,
    input: {
      template_key: `sale-announcement-${String(discount_id).slice(0, 8)}-${Date.now()}`,
      display_name: `Sale announcement — ${label}`,
      subject_line: subject,
      html_body: bodyToHtml(body),
    },
  });
  const campaign = await svc.createCampaign({
    brand,
    user: actor,
    request_id,
    input: {
      campaign_name: `Sale: ${label} (until ${dateLine(run.period_end)})`,
      default_template_id: tpl.template_id,
      merge_data: {
        sale_url: site || null,
        cta_url: site || null,
        cta_label: "Shop the sale",
        sale_ends_at: new Date(run.period_end).toISOString(),
      },
    },
  });
  const added = await emailRepo().addRecipientsFromContacts({
    brand,
    campaign_id: campaign.campaign_id,
    filter: CUSTOMER_FILTER,
  });
  if (!added)
    throw new AppError("NO_RECIPIENTS", "No customers with email", 409, {
      user_message: "No customers with an email address could receive this (or they have all unsubscribed).",
    });

  await query(
    `UPDATE ${assertBrand(brand)}.catalogue_temporary_discounts
        SET announcement_campaign_id = $2, announcement_status = 'sending',
            announcement_recipients = $3, announced_at = now(), announced_by = $4
      WHERE discount_id = $1`,
    [discount_id, campaign.campaign_id, added, actor.user_id || null],
  );
  await audit({
    business: brand,
    user_id: actor.user_id || null,
    action_key: "catalogue.temporary_discount.announced",
    target_type: "catalogue_temporary_discount",
    target_id: discount_id,
    after: { campaign_id: campaign.campaign_id, recipients: added, subject },
    request_id,
  });
  return { campaign_id: campaign.campaign_id, recipients: added, status: "sending" };
}

/**
 * Sweep step: push every queued announcement one batch further, and mark it
 * sent once the campaign has gone to everyone. Runs only in the advisory-
 * locked minute sweep, so a batch is never sent twice in parallel.
 */
async function processAnnouncements({ brand }) {
  const { rows } = await query(
    `SELECT discount_id, announcement_campaign_id
       FROM ${assertBrand(brand)}.catalogue_temporary_discounts
      WHERE announcement_status = 'sending' AND announcement_campaign_id IS NOT NULL`,
  );
  const done = [];
  for (const r of rows) {
    try {
      const out = await emailService().sendCampaign({
        brand,
        user: { user_id: null },
        request_id: `sale-announce-${r.discount_id}`,
        id: r.announcement_campaign_id,
      });
      const status = out && out.status ? out.status : null;
      const campaign = status ? { status } : await emailRepo().getCampaign({ brand, id: r.announcement_campaign_id });
      if (campaign && campaign.status !== "sending") {
        await query(
          `UPDATE ${assertBrand(brand)}.catalogue_temporary_discounts
              SET announcement_status = 'sent' WHERE discount_id = $1`,
          [r.discount_id],
        );
        done.push(r.discount_id);
      }
    } catch (err) {
      logger.error({ err, brand, discount_id: r.discount_id }, "sale announcement send failed");
      await query(
        `UPDATE ${assertBrand(brand)}.catalogue_temporary_discounts
            SET announcement_status = 'failed' WHERE discount_id = $1`,
        [r.discount_id],
      ).catch(() => {});
    }
  }
  return done;
}

module.exports = {
  draft,
  audience,
  send,
  processAnnouncements,
  // exported for tests
  templateDraft,
  parseDraft,
  bodyToHtml,
  offerLine,
  FEATURE_KEY,
};
