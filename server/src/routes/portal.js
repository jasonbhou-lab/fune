import { createRouter } from "../router.js";
import { supabase, requireSupabase } from "../supabaseClient.js";
import { OFFERING_COLUMNS, ORG_COLUMNS, LOCATION_COLUMNS, REVIEW_COLUMNS, reviewStatsFor, appendAudit } from "../db.js";
import {
  priceDisplay,
  disclosureCompleteness,
  daysSince,
  ratingSummary,
  serializeReview,
  ATTRIBUTE_KEYS,
} from "../serialize.js";
import { requirePortalAccess } from "../auth.js";
import { offeringsToCsv, parseCsv } from "../csv.js";
import { bulkLimiter } from "../rateLimit.js";
import { asString, asEnum, asNumber, asStringArray, asDate, LIMITS } from "../validate.js";

const router = createRouter();
router.use((req, res, next) => (requireSupabase(res) ? next() : undefined));

const MAX_CSV_ROWS = 1000;
// Updates in flight at once during an import: enough to cut a large file's wall
// time several-fold without opening hundreds of connections at once.
const IMPORT_CONCURRENCY = 8;
// Ids per `in` lookup. Filters go in the URL, and a thousand UUIDs would make
// one long enough for a gateway to refuse.
const ID_LOOKUP_CHUNK = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function chunk(items, size) {
  const parts = [];
  for (let i = 0; i < items.length; i += size) parts.push(items.slice(i, i + size));
  return parts;
}

async function mapWithConcurrency(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

const STALE_REVIEW_DAYS = 90;
const LEAD_STATUSES = ["new", "contacted", "appointment_scheduled", "quoted", "converted", "closed_lost", "do_not_contact"];
const VALID_PRICE_TYPES = ["fixed", "starting_at", "range", "quote_required", "included_in_package"];
const VALID_OFFERING_STATUSES = ["draft", "pending_review", "published", "unpublished"];

const ATTRIBUTE_COLUMN_MAP = {
  veteranSupport: "veteran_support",
  greenOptions: "green_options",
  accessibility: "accessibility",
  livestreaming: "livestreaming",
  onlineArrangement: "online_arrangement",
  receptionFacilities: "reception_facilities",
};

const LEAD_DETAIL_COLUMNS = `
  id, clientRequestId:client_request_id, consumerId:consumer_id, locationId:location_id, offeringId:offering_id,
  offeringSnapshot:offering_snapshot, firstName:first_name, lastName:last_name, contactMethod:contact_method,
  phone, email, needType:need_type, timeframe, message,
  consentToContact:consent_to_contact, marketingOptIn:marketing_opt_in, consentVersion:consent_version, consentTimestamp:consent_timestamp,
  status, owner, createdAt:created_at,
  statusHistory:lead_status_history(status, at)
`;

function withSortedHistory(lead) {
  if (!lead) return lead;
  lead.statusHistory = (lead.statusHistory || []).slice().sort((a, b) => new Date(a.at) - new Date(b.at));
  return lead;
}

async function orgLocationIds(orgId) {
  const { data, error } = await supabase.from("locations").select("id").eq("org_id", orgId);
  if (error) throw new Error(error.message);
  return (data || []).map((l) => l.id);
}

async function assertOwnsLocation(orgId, locationId) {
  if (!orgId || !locationId) return false;
  const { data } = await supabase.from("locations").select("id").eq("org_id", orgId).eq("id", locationId).maybeSingle();
  return Boolean(data);
}

/**
 * The org's location ids, for checking ownership of a record fetched at the
 * same time. assertOwnsLocation needs the record's location id first, so it
 * costs a second round trip after the fetch; this runs alongside it. Like
 * assertOwnsLocation it fails closed: an error yields no locations.
 */
async function ownedLocationIds(orgId) {
  if (!orgId) return new Set();
  const { data } = await supabase.from("locations").select("id").eq("org_id", orgId);
  return new Set((data || []).map((l) => l.id));
}

/**
 * A lead's `owner` is a FK to profiles(id), and the FK is the only thing that
 * used to constrain it — so a provider could assign their own leads to any
 * profile in the database, including users at a competing organization or a
 * platform admin. That both leaks the existence of those accounts and writes
 * another org's user into this org's records. Owners must be provider users in
 * the caller's own org.
 */
async function assertOwnsMember(orgId, profileId) {
  if (!orgId || !profileId) return false;
  const { data } = await supabase
    .from("profiles")
    .select("id")
    .eq("id", profileId)
    .eq("org_id", orgId)
    .eq("role", "provider")
    .maybeSingle();
  return Boolean(data);
}

router.use(requirePortalAccess());

// A platform admin working inside someone else's portal is doing something the
// organization did not do. Without this the audit log would attribute a price
// change or a lead edit to the provider, which is exactly the record you would
// want when a provider disputes one.
//
// Reads are recorded too, not only writes. This is a cross-tenant read
// capability: an admin can open any organization's enquiries, which carry a
// bereaved family's name, phone number, email and circumstances. For that kind
// of access the read is the sensitive event — "who looked at this family's
// details" is the question that actually gets asked — and logging only mutations
// would leave it unanswerable. Enquiry routes are singled out rather than
// logging every dashboard poll, so the trail stays readable.
//
// Logged before the handler runs, so it records the attempt rather than only the
// successes — the more useful property for an access trail.
const LEAD_PATH = /^\/leads(\/|$)/;

router.use(async (req, _res, next) => {
  if (req.user?.actingAsOrg) {
    const path = (req.originalUrl || req.url || "").split("?")[0];
    const isWrite = req.method !== "GET";
    const touchesLeads = LEAD_PATH.test(req.path || "");

    if (isWrite || touchesLeads) {
      await appendAudit({
        actor: `${req.user.name} (platform admin)`,
        action: isWrite ? `admin_portal_${req.method.toLowerCase()}` : "admin_portal_read_leads",
        entity: req.user.actingAsOrg.id,
        from: req.user.actingAsOrg.name,
        to: path,
      });
    }
  }
  next();
});

const MAX_PORTAL_REVIEWS = 200;

/**
 * The organization's own reviews, so a provider can read and answer them.
 *
 * Scoped to req.user.orgId, never to an id from the request, so one provider
 * cannot read another's reviews. Admin-hidden reviews are included and labelled:
 * the provider should be able to see that a takedown happened on their own
 * listing, unlike the public, who should not see the review at all.
 */
router.get("/reviews", async (req, res) => {
  const { orgId } = req.user;
  if (!orgId) return res.json({ summary: ratingSummary(null), reviews: [] });

  const { data, error } = await supabase
    .from("reviews")
    .select(`${REVIEW_COLUMNS}, author:profiles!reviews_author_id_fkey(name)`)
    .eq("org_id", orgId)
    .order("created_at", { ascending: false })
    .limit(MAX_PORTAL_REVIEWS);
  if (error) return res.status(500).json({ error: "Couldn't load reviews." });

  const stats = await reviewStatsFor([orgId]);
  res.json({
    summary: ratingSummary(stats.get(orgId)),
    reviews: (data || []).map((r) => ({
      ...serializeReview(r),
      hidden: r.status === "hidden",
      // Answering is the provider's job, so they need to see which are unanswered.
      needsResponse: r.status === "published" && !r.responseBody,
    })),
  });
});

/** Publish or replace the organization's public reply to one of its reviews. */
router.put("/reviews/:id/response", async (req, res) => {
  const { orgId } = req.user;
  const body = asString(req.body?.body, { field: "Response", max: LIMITS.message, required: true });

  const { data, error } = await supabase
    .from("reviews")
    .update({ response_body: body, response_author_id: req.user.id, response_at: new Date().toISOString() })
    // Both conditions matter: the id says which review, the org id says it is
    // theirs to answer. Without the second, any provider could reply on any
    // organization's listing.
    .eq("id", req.params.id)
    .eq("org_id", orgId)
    .select(`${REVIEW_COLUMNS}, author:profiles!reviews_author_id_fkey(name)`)
    .maybeSingle();
  if (error) return res.status(500).json({ error: "Couldn't save your response." });
  if (!data) return res.status(404).json({ error: "Review not found." });
  res.json(serializeReview(data));
});

router.delete("/reviews/:id/response", async (req, res) => {
  const { orgId } = req.user;
  const { data, error } = await supabase
    .from("reviews")
    .update({ response_body: null, response_author_id: null, response_at: null })
    .eq("id", req.params.id)
    .eq("org_id", orgId)
    .select("id")
    .maybeSingle();
  if (error) return res.status(500).json({ error: "Couldn't remove your response." });
  if (!data) return res.status(404).json({ error: "Review not found." });
  res.json({ ok: true });
});

router.get("/dashboard", async (req, res) => {
  const { orgId } = req.user;
  const [{ data: org }, locIds] = await Promise.all([
    supabase.from("orgs").select(ORG_COLUMNS).eq("id", orgId).maybeSingle(),
    orgLocationIds(orgId),
  ]);

  let orgLeads = [];
  let orgOfferings = [];
  if (locIds.length > 0) {
    const [{ data: leadsData }, { data: offeringsData }] = await Promise.all([
      supabase
        .from("leads")
        .select("id, firstName:first_name, lastName:last_name, createdAt:created_at, statusHistory:lead_status_history(status, at)")
        .in("location_id", locIds),
      supabase.from("offerings").select(OFFERING_COLUMNS).in("location_id", locIds),
    ]);
    orgLeads = leadsData || [];
    orgOfferings = offeringsData || [];
  }

  const weekAgo = Date.now() - 7 * 86400000;
  const leadsThisWeek = orgLeads.filter((l) => new Date(l.createdAt).getTime() >= weekAgo).length;

  const responseHours = orgLeads
    .map((l) => {
      const history = (l.statusHistory || []).slice().sort((a, b) => new Date(a.at) - new Date(b.at));
      if (history.length < 2) return null;
      const first = new Date(history[0].at).getTime();
      const second = new Date(history[1].at).getTime();
      return (second - first) / 3600000;
    })
    .filter((h) => h !== null)
    .sort((a, b) => a - b);
  const medianResponseHours = responseHours.length === 0 ? null : responseHours[Math.floor(responseHours.length / 2)];

  const publishedOfferings = orgOfferings.filter((o) => o.status === "published");
  const isComplete = (o) => {
    const { complete, total } = disclosureCompleteness(o);
    return complete === total;
  };
  const reviewedRecently = publishedOfferings.filter(isComplete);
  const catalogCompletenessPct = publishedOfferings.length
    ? Math.round((reviewedRecently.length / publishedOfferings.length) * 100)
    : 100;
  const incompleteOffering = publishedOfferings.find((o) => !isComplete(o));

  const activity = [
    ...orgLeads.map((l) => ({ type: "lead", label: `New lead — ${l.firstName} ${l.lastName}`, at: l.createdAt })),
    ...orgOfferings.map((o) => ({ type: "offering", label: `Price reviewed — ${o.name}`, at: o.reviewedDate })),
  ]
    .sort((a, b) => new Date(b.at) - new Date(a.at))
    .slice(0, 6);

  res.json({
    orgName: org?.name,
    leadsThisWeek,
    medianResponseHours: medianResponseHours === null ? null : Math.round(medianResponseHours * 10) / 10,
    catalogCompletenessPct,
    offeringsReviewed: `${reviewedRecently.length} of ${publishedOfferings.length}`,
    incompleteOfferingName: incompleteOffering ? incompleteOffering.name : null,
    activity,
  });
});

router.get("/locations", async (req, res) => {
  const { data, error } = await supabase.from("locations").select(LOCATION_COLUMNS).eq("org_id", req.user.orgId);
  if (error) return res.status(500).json({ error: "Couldn't load locations." });
  res.json(data);
});

router.patch("/locations/:id", async (req, res) => {
  if (!(await assertOwnsLocation(req.user.orgId, req.params.id))) {
    return res.status(404).json({ error: "Location not found." });
  }
  const patch = {};
  for (const key of ATTRIBUTE_KEYS) {
    if (key in (req.body || {})) patch[ATTRIBUTE_COLUMN_MAP[key]] = Boolean(req.body[key]);
  }
  const { data, error } = await supabase.from("locations").update(patch).eq("id", req.params.id).select(LOCATION_COLUMNS).single();
  if (error) return res.status(500).json({ error: "Couldn't update location." });
  res.json(data);
});

router.get("/catalog", async (req, res) => {
  const locIds = await orgLocationIds(req.user.orgId);
  if (locIds.length === 0) return res.json([]);
  const { data, error } = await supabase.from("offerings").select(OFFERING_COLUMNS).in("location_id", locIds);
  if (error) return res.status(500).json({ error: "Couldn't load catalog." });
  const items = data.map((o) => {
    const reviewedDaysAgo = daysSince(o.reviewedDate);
    return {
      ...o,
      price: priceDisplay(o),
      reviewedDaysAgo,
      stale: o.status === "published" && reviewedDaysAgo !== null && reviewedDaysAgo > STALE_REVIEW_DAYS,
    };
  });
  res.json(items);
});

router.post("/catalog", async (req, res) => {
  const body = req.body || {};
  const locationId = asString(body.locationId, { field: "Location id", max: LIMITS.id, required: true });
  if (!(await assertOwnsLocation(req.user.orgId, locationId))) {
    return res.status(403).json({ error: "That location does not belong to your organization." });
  }
  const category = asString(body.category, { field: "Category", max: LIMITS.shortText, required: true });
  const name = asString(body.name, { field: "Name", max: LIMITS.name, required: true });
  const priceType = asEnum(body.priceType, VALID_PRICE_TYPES, { field: "Price type", required: true });
  const description = asString(body.description, { field: "Description", max: LIMITS.message, allowEmpty: true }) || "";

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("offerings")
    .insert({
      location_id: locationId,
      category,
      name,
      description,
      price_type: priceType,
      amount: asNumber(body.amount, { field: "Amount", min: 0, max: 100000000 }),
      amount_min: asNumber(body.amountMin, { field: "Minimum amount", min: 0, max: 100000000 }),
      amount_max: asNumber(body.amountMax, { field: "Maximum amount", min: 0, max: 100000000 }),
      currency: "USD",
      effective_date: now,
      reviewed_date: now,
      included: asStringArray(body.included, { field: "Included", maxItems: 100 }),
      excluded: asStringArray(body.excluded, { field: "Excluded", maxItems: 100 }),
      third_party: Array.isArray(body.thirdParty) ? body.thirdParty.slice(0, 100) : [],
      status: "draft",
    })
    .select(OFFERING_COLUMNS)
    .single();
  if (error) return res.status(500).json({ error: "Couldn't create offering." });
  res.status(201).json(data);
});

router.put("/catalog/:id", async (req, res) => {
  const [{ data: existing, error: findError }, owned] = await Promise.all([
    supabase.from("offerings").select(OFFERING_COLUMNS).eq("id", req.params.id).maybeSingle(),
    ownedLocationIds(req.user.orgId),
  ]);
  if (findError || !existing || !owned.has(existing.locationId)) {
    return res.status(404).json({ error: "Offering not found." });
  }

  // Spreading the raw body over the existing row is a mass-assignment shape:
  // build an explicit patch of only the fields a provider may change, each
  // validated. Notably `locationId` is not settable here — accepting it would
  // let a provider move an offering into another organization's location.
  const body = req.body || {};
  const next = {
    ...existing,
    // category / name / price_type are NOT NULL in the schema, so an empty
    // value has to be rejected here with a clear 400 rather than becoming a
    // null that the database refuses as an opaque 500.
    ...("category" in body && { category: asString(body.category, { field: "Category", max: LIMITS.shortText, required: true }) }),
    ...("name" in body && { name: asString(body.name, { field: "Name", max: LIMITS.name, required: true }) }),
    ...("description" in body && {
      description: asString(body.description, { field: "Description", max: LIMITS.message, allowEmpty: true }) || "",
    }),
    ...("priceType" in body && { priceType: asEnum(body.priceType, VALID_PRICE_TYPES, { field: "Price type", required: true }) }),
    ...("amount" in body && { amount: asNumber(body.amount, { field: "Amount", min: 0, max: 100000000 }) }),
    ...("amountMin" in body && { amountMin: asNumber(body.amountMin, { field: "Minimum amount", min: 0, max: 100000000 }) }),
    ...("amountMax" in body && { amountMax: asNumber(body.amountMax, { field: "Maximum amount", min: 0, max: 100000000 }) }),
    ...("effectiveDate" in body && { effectiveDate: asDate(body.effectiveDate, { field: "Effective date" }) }),
    ...("included" in body && { included: asStringArray(body.included, { field: "Included", maxItems: 100 }) }),
    ...("excluded" in body && { excluded: asStringArray(body.excluded, { field: "Excluded", maxItems: 100 }) }),
    ...("thirdParty" in body && { thirdParty: Array.isArray(body.thirdParty) ? body.thirdParty.slice(0, 100) : [] }),
    // Previously taken straight from the body with no check, leaving the
    // database CHECK constraint as the only guard against an arbitrary value.
    ...("status" in body && { status: asEnum(body.status, VALID_OFFERING_STATUSES, { field: "Status", required: true }) }),
  };

  if (next.status === "published") {
    const missing = [];
    if (!next.category) missing.push("category");
    if (!next.name) missing.push("name");
    if (!next.priceType) missing.push("price type");
    if (!next.effectiveDate) missing.push("effective date");
    if ((next.included || []).length === 0 && (next.excluded || []).length === 0) {
      missing.push("inclusion/exclusion data");
    }
    if (missing.length > 0) {
      return res.status(400).json({ error: `Cannot publish — missing ${missing.join(", ")}.` });
    }
    if ((next.priceType === "fixed" || next.priceType === "starting_at") && !next.amount) {
      return res.status(400).json({ error: "Currency and amount are required for a fixed or starting-at price." });
    }
  }

  const now = new Date().toISOString();
  await supabase.from("offering_history").insert({ offering_id: existing.id, snapshot: existing, versioned_at: now });

  const { data: updated, error } = await supabase
    .from("offerings")
    .update({
      category: next.category,
      name: next.name,
      description: next.description,
      price_type: next.priceType,
      amount: next.amount,
      amount_min: next.amountMin,
      amount_max: next.amountMax,
      effective_date: next.effectiveDate,
      reviewed_date: now,
      included: next.included || [],
      excluded: next.excluded || [],
      third_party: next.thirdParty || [],
      status: next.status,
    })
    .eq("id", req.params.id)
    .select(OFFERING_COLUMNS)
    .single();
  if (error) return res.status(500).json({ error: "Couldn't update offering." });
  res.json(updated);
});

router.get("/catalog/export", bulkLimiter, async (req, res) => {
  const locIds = await orgLocationIds(req.user.orgId);
  let items = [];
  if (locIds.length > 0) {
    const { data, error } = await supabase.from("offerings").select(OFFERING_COLUMNS).in("location_id", locIds);
    if (error) return res.status(500).json({ error: "Couldn't export catalog." });
    items = data;
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  // Force a download rather than letting a browser render the response inline.
  res.setHeader("Content-Disposition", 'attachment; filename="catalog-export.csv"');
  res.send(offeringsToCsv(items));
});

router.post("/catalog/import", bulkLimiter, async (req, res) => {
  const csv = asString(req.body?.csv, { field: "CSV content", max: LIMITS.csv, required: true });

  const rows = parseCsv(csv);
  if (rows.length > MAX_CSV_ROWS) {
    return res.status(400).json({ error: `Too many rows — import at most ${MAX_CSV_ROWS} at a time.` });
  }
  const locIds = await orgLocationIds(req.user.orgId);

  let created = 0;
  let updated = 0;
  const errors = [];
  const now = new Date().toISOString();
  // Rows that passed validation, written to the database after the loop.
  const valid = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNum = i + 2; // account for the header row
    const locationId = (row.locationId || "").trim();
    const category = (row.category || "").trim();
    const name = (row.name || "").trim();
    const priceType = (row.priceType || "").trim();

    if (!locIds.includes(locationId)) {
      errors.push({ row: rowNum, error: `Location '${locationId || "(blank)"}' does not belong to your organization.` });
      continue;
    }
    const missing = [];
    if (!category) missing.push("category");
    if (!name) missing.push("name");
    if (!priceType) missing.push("priceType");
    if (missing.length) {
      errors.push({ row: rowNum, error: `Missing required field(s): ${missing.join(", ")}.` });
      continue;
    }
    if (!VALID_PRICE_TYPES.includes(priceType)) {
      errors.push({ row: rowNum, error: `Invalid priceType '${priceType}'. Must be one of: ${VALID_PRICE_TYPES.join(", ")}.` });
      continue;
    }
    const status = (row.status || "").trim();
    if (status && !VALID_OFFERING_STATUSES.includes(status)) {
      errors.push({ row: rowNum, error: `Invalid status '${status}'. Must be one of: ${VALID_OFFERING_STATUSES.join(", ")}.` });
      continue;
    }

    // Uploaded cells were previously written through with no bounds: names and
    // descriptions of any length, and `Number("abc")` silently becoming NaN.
    if (name.length > LIMITS.name || category.length > LIMITS.shortText) {
      errors.push({ row: rowNum, error: "Category or name is too long." });
      continue;
    }
    const numeric = {};
    let badNumber = null;
    for (const [csvKey, column] of [
      ["amount", "amount"],
      ["amountMin", "amount_min"],
      ["amountMax", "amount_max"],
    ]) {
      const raw = (row[csvKey] || "").trim();
      if (!raw) {
        numeric[column] = null;
        continue;
      }
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        badNumber = `Invalid ${csvKey} '${raw}'.`;
        break;
      }
      numeric[column] = n;
    }
    if (badNumber) {
      errors.push({ row: rowNum, error: badNumber });
      continue;
    }

    const effectiveRaw = (row.effectiveDate || "").trim();
    if (effectiveRaw && Number.isNaN(Date.parse(effectiveRaw))) {
      errors.push({ row: rowNum, error: `Invalid effectiveDate '${effectiveRaw}'.` });
      continue;
    }

    const splitList = (value) =>
      (value || "")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 100)
        .map((s) => s.slice(0, LIMITS.shortText));

    const fields = {
      location_id: locationId,
      category,
      name,
      description: (row.description || "").slice(0, LIMITS.message),
      price_type: priceType,
      ...numeric,
      effective_date: effectiveRaw ? new Date(Date.parse(effectiveRaw)).toISOString() : now,
      included: splitList(row.included),
      excluded: splitList(row.excluded),
    };
    if (status === "published" && (fields.price_type === "fixed" || fields.price_type === "starting_at") && !fields.amount) {
      errors.push({ row: rowNum, error: "Currency and amount are required to publish a fixed or starting-at price." });
      continue;
    }

    valid.push({ rowNum, fields, status, existingId: (row.id || "").trim() });
  }

  // This used to make two or three sequential round trips per row — a lookup,
  // then a history insert and an update — so a 1,000-row file was ~3,000 calls
  // made one after another, well past a serverless function's time limit.
  // Validation above is unchanged; only the writes are batched.

  // Postgres/PostgREST messages name tables, columns, and constraints: logged
  // server-side, generic to the client.
  const rowFailed = (rowNum, error) => {
    console.error(`catalog import row ${rowNum} failed:`, error.message);
    errors.push({ row: rowNum, error: "Could not save this row." });
  };

  // Every existing offering the file names, in a few queries rather than one
  // per row. Only well-formed UUIDs are asked for: a malformed one makes Postgres
  // reject the whole `in` list, whereas the per-row lookup this replaces simply
  // found nothing and treated the row as new — which is still what happens.
  const ids = [...new Set(valid.map((v) => v.existingId).filter((id) => UUID_RE.test(id)))];
  const lookups = await Promise.all(
    chunk(ids, ID_LOOKUP_CHUNK).map((part) => supabase.from("offerings").select(OFFERING_COLUMNS).in("id", part))
  );
  // Nothing has been written yet, so failing here is safe — unlike carrying on
  // and inserting every row the lookup missed as a duplicate.
  if (lookups.some((r) => r.error)) return res.status(500).json({ error: "Couldn't import catalog." });
  const existingById = new Map();
  for (const { data } of lookups) {
    for (const o of data || []) if (locIds.includes(o.locationId)) existingById.set(o.id, o);
  }

  const inserts = valid.filter((v) => !existingById.has(v.existingId));
  const updates = valid.filter((v) => existingById.has(v.existingId));

  // New rows in one statement. A bulk insert is all-or-nothing, so if it fails
  // the rows are retried one at a time to find which ones were at fault, and
  // the rest still go in — the same per-row outcome as before.
  const insertRow = (v) => ({ ...v.fields, currency: "USD", reviewed_date: now, third_party: [], status: v.status || "draft" });
  if (inserts.length > 0) {
    const { error } = await supabase.from("offerings").insert(inserts.map(insertRow));
    if (!error) {
      created += inserts.length;
    } else {
      await mapWithConcurrency(inserts, IMPORT_CONCURRENCY, async (v) => {
        const { error: rowError } = await supabase.from("offerings").insert(insertRow(v));
        if (rowError) rowFailed(v.rowNum, rowError);
        else created += 1;
      });
    }
  }

  if (updates.length > 0) {
    // Updates differ row to row, so they can't be one statement, but they can
    // run in parallel. Rows naming the same offering are kept together in file
    // order, so the last one still wins.
    const groups = new Map();
    for (const v of updates) {
      if (!groups.has(v.existingId)) groups.set(v.existingId, []);
      groups.get(v.existingId).push(v);
    }

    // Each update is preceded by a history snapshot of the row as it stood. For
    // the first row naming an offering that is the pre-import state, which is
    // already in hand, so those are written together in one insert.
    await supabase.from("offering_history").insert(
      [...groups.keys()].map((id) => ({ offering_id: id, snapshot: existingById.get(id), versioned_at: now }))
    );

    await mapWithConcurrency([...groups.values()], IMPORT_CONCURRENCY, async (group) => {
      let current = existingById.get(group[0].existingId);
      for (let k = 0; k < group.length; k++) {
        const v = group[k];
        // A later row naming the same offering snapshots what the earlier row
        // left, which the update below returns rather than needing a re-read.
        if (k > 0) {
          await supabase.from("offering_history").insert({ offering_id: current.id, snapshot: current, versioned_at: now });
        }
        const { data, error } = await supabase
          .from("offerings")
          .update({ ...v.fields, status: v.status || current.status, reviewed_date: now })
          .eq("id", current.id)
          .select(OFFERING_COLUMNS)
          .maybeSingle();
        if (error) {
          rowFailed(v.rowNum, error);
        } else {
          updated += 1;
          if (data) current = data;
        }
      }
    });
  }

  // Validation errors are found in file order and database errors afterwards;
  // report them all in file order, as before.
  errors.sort((a, b) => a.row - b.row);
  res.json({ created, updated, errors });
});

router.get("/leads", async (req, res) => {
  const locIds = await orgLocationIds(req.user.orgId);
  if (locIds.length === 0) return res.json([]);

  let query = supabase
    .from("leads")
    .select(
      "id, firstName:first_name, lastName:last_name, needType:need_type, locationId:location_id, offeringId:offering_id, offeringSnapshot:offering_snapshot, createdAt:created_at, status, owner"
    )
    .in("location_id", locIds);

  const { status, locationId, needType, offeringId, owner, from, to } = req.query;
  if (status) query = query.eq("status", status);
  if (locationId) query = query.eq("location_id", locationId);
  if (needType) query = query.eq("need_type", needType);
  if (offeringId) query = query.eq("offering_id", offeringId);
  if (owner) query = query.eq("owner", owner);
  if (from) query = query.gte("created_at", from);
  if (to) query = query.lte("created_at", to);
  query = query.order("created_at", { ascending: false });

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: "Couldn't load leads." });

  const leads = data.map((l) => ({
    id: l.id,
    firstName: l.firstName,
    lastName: l.lastName,
    needType: l.needType,
    locationId: l.locationId,
    offeringId: l.offeringId,
    offeringName: l.offeringSnapshot?.name || "—",
    createdAt: l.createdAt,
    status: l.status,
    owner: l.owner,
  }));
  res.json(leads);
});

router.get("/leads/:id", async (req, res) => {
  const [{ data: lead, error }, owned] = await Promise.all([
    supabase.from("leads").select(LEAD_DETAIL_COLUMNS).eq("id", req.params.id).maybeSingle(),
    ownedLocationIds(req.user.orgId),
  ]);
  if (error || !lead || !owned.has(lead.locationId)) {
    return res.status(404).json({ error: "Lead not found." });
  }
  res.json(withSortedHistory(lead));
});

router.patch("/leads/:id", async (req, res) => {
  const [{ data: lead, error: findError }, owned] = await Promise.all([
    supabase.from("leads").select("id, locationId:location_id, status").eq("id", req.params.id).maybeSingle(),
    ownedLocationIds(req.user.orgId),
  ]);
  if (findError || !lead || !owned.has(lead.locationId)) {
    return res.status(404).json({ error: "Lead not found." });
  }
  const body = req.body || {};
  const status = asEnum(body.status, LEAD_STATUSES, { field: "Status" });

  const patch = {};
  if (status && status !== lead.status) {
    patch.status = status;
  }
  if (body.owner !== undefined) {
    if (body.owner === null || body.owner === "") {
      patch.owner = null;
    } else {
      const owner = asString(body.owner, { field: "Owner", max: LIMITS.id, required: true });
      if (!(await assertOwnsMember(req.user.orgId, owner))) {
        return res.status(400).json({ error: "That owner is not a member of your organization." });
      }
      patch.owner = owner;
    }
  }

  if (Object.keys(patch).length === 0) {
    const { data: unchanged } = await supabase.from("leads").select(LEAD_DETAIL_COLUMNS).eq("id", lead.id).single();
    return res.json(withSortedHistory(unchanged));
  }

  const { data: updated, error } = await supabase.from("leads").update(patch).eq("id", req.params.id).select(LEAD_DETAIL_COLUMNS).single();
  if (error) return res.status(500).json({ error: "Couldn't update lead." });

  // Record history only after the status change actually persisted — the
  // previous order wrote the history row first, so a failed update left a
  // status-history entry for a transition that never happened.
  if (patch.status) {
    await supabase.from("lead_status_history").insert({ lead_id: lead.id, status: patch.status, at: new Date().toISOString() });
    const { data: refreshed } = await supabase.from("leads").select(LEAD_DETAIL_COLUMNS).eq("id", lead.id).single();
    return res.json(withSortedHistory(refreshed || updated));
  }

  res.json(withSortedHistory(updated));
});

export default router;
