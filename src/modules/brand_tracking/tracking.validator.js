"use strict";

const { z } = require("zod");

// Meta's own cookie formats: fb.<subdomainIndex>.<creationTime>.<value>
const FB_COOKIE = /^fb\.[0-9]\.[0-9]{10,13}\.[A-Za-z0-9_.-]{1,200}$/;

/** Pixel ids are pasted by humans — keep digits, drop spaces / "ID:" noise. */
const digitsOnly = (s) => String(s ?? "").replace(/[^0-9]/g, "");

// Every key is optional so the modal can flip one switch without re-sending the
// rest. `capi_token` is write-only: sending it rotates the token; omitting it
// leaves the stored one alone; `clear_capi_token` removes it.
const save = z
  .object({
    meta_pixel_id: z
      .string()
      .max(60)
      .transform(digitsOnly)
      .refine((v) => v === "" || /^[0-9]{8,20}$/.test(v), {
        message: "A Meta Pixel ID is 8–20 digits (e.g. 2190655678008533)",
      })
      .optional(),
    website_enabled: z.boolean().optional(),
    landing_enabled: z.boolean().optional(),
    consent_mode: z.enum(["eu_uk", "all", "off"]).optional(),
    capi_enabled: z.boolean().optional(),
    capi_token: z.string().trim().min(20).max(1000).optional(),
    clear_capi_token: z.boolean().optional(),
    test_event_code: z.string().trim().max(40).optional(),
  })
  .strict();

// Ad signals the storefront sends WITH the checkout, only when the visitor may
// be tracked. Strict + format-checked: this lands in a table we later forward
// to Meta, so nothing free-form is accepted.
const checkoutTracking = z
  .object({
    fbp: z.string().regex(FB_COOKIE).optional(),
    fbc: z.string().regex(FB_COOKIE).optional(),
    // zod's .url() also accepts javascript:/data: — Meta (and our own table)
    // should only ever see a real web page.
    event_source_url: z
      .string()
      .max(500)
      .url()
      .refine((u) => /^https?:\/\//i.test(u), { message: "Must be an http(s) URL" })
      .optional(),
  })
  .strict();

const publicQuery = z
  .object({ surface: z.enum(["website", "landing"]).default("website") })
  .strip();

const mk = (schema) => (req, _res, next) => {
  req.body = schema.parse(req.body || {});
  next();
};

module.exports = {
  validateSave: mk(save),
  parsePublicQuery: (q) => publicQuery.parse(q || {}),
  checkoutTracking,
  saveSchema: save,
  FB_COOKIE,
  digitsOnly,
};
