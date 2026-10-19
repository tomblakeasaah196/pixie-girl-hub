/**
 * Sales ← Stylist Studio: billing a Studio job through Quick Sale.
 *
 * A job opened by hand in the Studio has no sale behind it. "No sale — notify
 * Sales" sends whoever can raise one a link to Quick Sale carrying the job
 * (`from_job`). Both halves of that hand-off live here:
 *
 *   prefillFromJob — what Quick Sale opens with: the job's customer, its wig
 *     (our hair only — own-hair work sells the styling, never the customer's
 *     own hair back to them) and the styling service at the price agreed on
 *     the job. Read-only. A job that can't be billed comes back with `blocked`
 *     saying why, so the form explains rather than erroring.
 *
 *   lockBillableJob + linkJobToOrder — inside createOrder's transaction: lock
 *     the job, refuse one that can't be billed, then point it at the order
 *     line that bills it. That LINE link is what stops the deposit opening a
 *     second job for the same work: createForOrder only opens the jobs a
 *     styling line is still missing.
 */

"use strict";

const salesRepo = require("./sales.repo");
const serviceJobsRepo = require("../service_jobs/service-jobs.repo");
const serviceCatalogueRepo = require("../service_catalogue/service-catalogue.repo");
const { audit } = require("../../middleware/audit");
const { money, toCurrencyString } = require("../../utils/money");
const { NotFoundError, AppError } = require("../../utils/errors");
const { channelPrice } = require("./pricing/channel-price");

/** A positive amount as a 2dp string, else null. */
function positiveAmount(v) {
  if (v === null || v === undefined || v === "") return null;
  const m = money(v);
  return m.gt(0) ? toCurrencyString(m) : null;
}

/**
 * The price agreed on the job — the figure the "notify Sales" message quoted
 * (agreed, else actual), so the form and the notification never disagree.
 */
function agreedAmount(job) {
  return positiveAmount(job.agreed_cost_ngn) || positiveAmount(job.actual_cost_ngn);
}

/**
 * Why this job can't be billed through a sale, or null when it can. One rule
 * for the read (prefill → `blocked`) and the write (link → 409).
 */
function billingProblem(job) {
  if (job.sales_order_id)
    return {
      code: "ALREADY_LINKED",
      message: job.sales_order_number
        ? `This job is already billed on ${job.sales_order_number}.`
        : "This job already has a sale linked to it.",
    };
  if (job.revenue_kind === "internal")
    return {
      code: "INTERNAL_JOB",
      message:
        "This job is marked internal, so no sale is owed. Change how it's classified in Stylist Studio if that's wrong.",
    };
  if (job.is_intercompany || job.intercompany_transaction_id)
    return {
      code: "INTERCOMPANY_JOB",
      message:
        "This job is billed between the businesses, not through a customer sale.",
    };
  if (job.status === "cancelled" || job.status === "rejected")
    return {
      code: "JOB_VOID",
      message: `This job was ${job.status}, so there's nothing to bill.`,
    };
  return null;
}

/**
 * The service offering that bills this job's type of work — only when exactly
 * one fits, so the form never guesses between two. Strongest evidence first:
 * the same name (or a slug equal to the type's key), then the catalogue
 * category ("install" ↔ installation), then a word in the service's name.
 * A tier with several candidates stops the search: an ambiguous match is left
 * to the operator rather than settled by a weaker rule further down.
 */
function matchServiceOffering(offerings, { service_key, service_type_name }) {
  const norm = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const key = norm(service_key);
  const name = norm(service_type_name);
  const stem = (key || name).split(" ")[0].slice(0, 4);
  const tiers = [
    (o) => (!!name && norm(o.name) === name) || (!!key && norm(o.slug) === key),
    (o) => stem.length === 4 && norm(o.category).split(" ")[0].slice(0, 4) === stem,
    (o) =>
      stem.length === 4 &&
      norm(o.name)
        .split(" ")
        .some((w) => w.slice(0, 4) === stem),
  ];
  for (const fits of tiers) {
    const hits = (offerings || []).filter(fits);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return null;
  }
  return null;
}

/**
 * Which of the new order's lines bills this job. The styling work, not the
 * hair: a styled line for this job's own styled product or wig, then a service
 * line (the styling fee), then any styled line, and only then the wig's plain
 * product line (styling priced into the wig). No match leaves the job on the
 * order without a line.
 */
function pickJobLine(job, lines) {
  const variant = job.reserved_variant_id || job.hair_variant_id || null;
  const all = lines || [];
  const styled = all.filter((l) => l.line_kind === "styled");
  return (
    (job.styled_id && styled.find((l) => l.styled_id === job.styled_id)) ||
    (variant && styled.find((l) => l.variant_id === variant)) ||
    all.find((l) => l.line_kind === "service") ||
    styled[0] ||
    (variant && all.find((l) => l.variant_id === variant)) ||
    null
  );
}

/** The job's wig as a Quick Sale line — our hair only, and only a live SKU. */
async function wigLine({ brand, job }) {
  if (job.revenue_kind === "customer_own_hair") return null;
  // A styled job prices by head size × lace × colour; the operator picks that
  // combination in the styled picker rather than us selling the bare base.
  if (job.styled_id) return null;
  const variant_id = job.reserved_variant_id || job.hair_variant_id;
  if (!variant_id) return null;
  const ctx = await salesRepo.variantContext({ brand, variant_id });
  if (
    !ctx ||
    ctx.variant_active === false ||
    ctx.product_deleted === true ||
    ctx.catalogue_role === "retail"
  )
    return null;
  const price = channelPrice(ctx, "walk_in");
  return {
    kind: "product",
    variant_id,
    // Same shape the product picker gives a base pick, so the cart line and
    // the order snapshot read exactly as if the operator had picked it.
    label: `${ctx.product_name} — ${ctx.variant_name || ctx.sku}`,
    sku: ctx.sku,
    unit_price_ngn:
      price === null || price === undefined ? null : toCurrencyString(money(price)),
    price_source: "catalogue",
  };
}

/** The styling fee as a service line, priced at the agreed amount. */
async function serviceLine({ brand, job, agreed }) {
  const offerings = await serviceCatalogueRepo.listServices({ brand });
  const offering = matchServiceOffering(offerings, job);
  if (!offering) return null;
  return {
    kind: "service",
    service_offering_id: offering.service_id,
    label: offering.name,
    sku: "Service",
    unit_price_ngn: agreed || positiveAmount(offering.base_price_ngn) || "0.00",
    price_source: agreed ? "agreed" : "service",
    image_url: offering.image_url || null,
  };
}

/**
 * GET /sales/quick-sale/from-job/:jobId — what Quick Sale opens with.
 * Served by Sales (sales.create) so the person raising the sale needs no
 * Studio permission to see the job they were sent.
 */
async function prefillFromJob({ brand, job_id }) {
  const job = await serviceJobsRepo.getServiceJob({ brand, id: job_id });
  if (!job) throw new NotFoundError("Service job");
  const agreed = agreedAmount(job);
  const summary = {
    job_id: job.job_id,
    job_number: job.job_number,
    status: job.status,
    revenue_kind: job.revenue_kind || null,
    service_type_name: job.service_type_name || null,
    hair_description: job.hair_description || null,
    tag_code: job.tag_code || null,
    agreed_ngn: agreed,
  };
  const problem = billingProblem(job);
  if (problem) {
    return {
      job: summary,
      blocked: {
        ...problem,
        order_id: job.sales_order_id || null,
        order_number: job.sales_order_number || null,
      },
      contact: null,
      lines: [],
    };
  }
  const lines = [];
  const wig = await wigLine({ brand, job });
  if (wig) lines.push(wig);
  const service = await serviceLine({ brand, job, agreed });
  if (service) lines.push(service);
  return {
    job: summary,
    blocked: null,
    contact: job.customer_contact_id
      ? {
          contact_id: job.customer_contact_id,
          display_name: job.customer_name || null,
        }
      : null,
    lines,
  };
}

/**
 * Lock the job a new sale is billing and refuse one that can't be billed.
 * Runs FIRST in createOrder's transaction, so a refusal costs nothing: no
 * order, lines or stock hold is written before it.
 */
async function lockBillableJob({ client, brand, job_id, contact_id }) {
  const job = await serviceJobsRepo.lockJobForSale({ client, brand, job_id });
  if (!job) throw new NotFoundError("Service job");
  const problem = billingProblem(job);
  if (problem)
    throw new AppError(problem.code, problem.message, 409, {
      user_message: problem.message,
    });
  if (job.customer_contact_id && contact_id && job.customer_contact_id !== contact_id)
    throw new AppError(
      "JOB_OTHER_CUSTOMER",
      "The sale's customer is not the job's customer",
      409,
      {
        user_message: `${job.job_number} is for ${job.customer_name || "a different customer"}. Pick that customer, or raise this sale without the job.`,
      },
    );
  return job;
}

/**
 * Point the locked job at the order (and the line) that bills it, and record
 * it on the job's activity. Same transaction as the order, so the two can't
 * disagree: no order, no link.
 */
async function linkJobToOrder({ client, brand, user, request_id, job, order, lines }) {
  const line = pickJobLine(job, lines);
  const linked = await serviceJobsRepo.linkJobToSale({
    client,
    brand,
    job_id: job.job_id,
    order_id: order.order_id,
    line_id: line ? line.line_id : null,
    contact_id: order.contact_id,
  });
  // Unreachable while the row lock is held — kept so a link can never be
  // reported that the database didn't make.
  if (!linked)
    throw new AppError(
      "ALREADY_LINKED",
      "This job already has a sale linked to it.",
      409,
      { user_message: "This job already has a sale linked to it." },
    );
  await audit({
    business: brand,
    user_id: user.user_id,
    action_key: "service_jobs.sale_linked",
    target_type: "service_job",
    target_id: job.job_id,
    after: {
      order_id: order.order_id,
      order_number: order.order_number,
      line_id: linked.sales_order_line_id,
    },
    request_id,
  });
  return linked;
}

module.exports = {
  prefillFromJob,
  lockBillableJob,
  linkJobToOrder,
  // exported for unit tests
  billingProblem,
  matchServiceOffering,
  pickJobLine,
  agreedAmount,
};
