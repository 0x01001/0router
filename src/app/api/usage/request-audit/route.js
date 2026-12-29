import { NextResponse } from "next/server";
import { getAdapter } from "@/lib/db/driver.js";
import { parseJson } from "@/lib/db/helpers/jsonCol.js";
import { getDashboardAuthSession } from "@/lib/auth/dashboardSession";

const HEADERS = { "Cache-Control": "private, no-store" };
const MAX_PARAM_LEN = 256;
const META_COLS = "requestId, apiKeyId, apiKeyName, timestamp, endpoint, status, httpStatus";

const json = (body, status = 200) => NextResponse.json(body, { status, headers: HEADERS });

function parsePositiveInt(raw, fallback) {
  if (raw === null) return fallback;
  return /^[1-9]\d{0,5}$/.test(raw) ? Number(raw) : NaN;
}

/**
 * GET /api/usage/request-audit
 * - ?requestId=ID → full audit record (request + response bodies)
 * - otherwise paginated metadata: page (>=1), pageSize (1-100), apiKeyId, apiKeyName
 * Requires a real dashboard session even when requireLogin is disabled: bodies are sensitive.
 */
export async function GET(request) {
  const session = await getDashboardAuthSession(request.cookies?.get("auth_token")?.value);
  if (session?.authenticated !== true) return json({ error: "Unauthorized" }, 401);

  const { searchParams } = new URL(request.url);
  const requestId = searchParams.get("requestId");
  const apiKeyId = searchParams.get("apiKeyId");
  const apiKeyName = searchParams.get("apiKeyName");
  for (const v of [requestId, apiKeyId, apiKeyName]) {
    if (v !== null && (v === "" || v.length > MAX_PARAM_LEN)) {
      return json({ error: `Filter values must be 1-${MAX_PARAM_LEN} characters` }, 400);
    }
  }

  try {
    const db = await getAdapter();

    if (requestId !== null) {
      const row = db.get(`SELECT ${META_COLS}, request, response FROM requestAudit WHERE requestId = ?`, [requestId]);
      if (!row) return json({ error: "Not found" }, 404);
      return json({ ...row, request: parseJson(row.request), response: parseJson(row.response) });
    }

    const page = parsePositiveInt(searchParams.get("page"), 1);
    const pageSize = parsePositiveInt(searchParams.get("pageSize"), 20);
    if (!(page >= 1)) return json({ error: "Page must be an integer >= 1" }, 400);
    if (!(pageSize >= 1 && pageSize <= 100)) return json({ error: "PageSize must be an integer between 1 and 100" }, 400);

    const conds = [];
    const params = [];
    if (apiKeyId !== null) { conds.push("apiKeyId = ?"); params.push(apiKeyId); }
    if (apiKeyName !== null) { conds.push("apiKeyName = ?"); params.push(apiKeyName); }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";

    const totalItems = Number(db.get(`SELECT COUNT(*) AS c FROM requestAudit ${where}`, params)?.c || 0);
    const items = db.all(
      `SELECT ${META_COLS} FROM requestAudit ${where} ORDER BY timestamp DESC, requestId DESC LIMIT ? OFFSET ?`,
      [...params, pageSize, (page - 1) * pageSize],
    );

    return json({
      items,
      pagination: { page, pageSize, totalItems, totalPages: Math.ceil(totalItems / pageSize) },
    });
  } catch (error) {
    console.error("[API] Failed to get request audit:", error?.message || error);
    return json({ error: "Failed to fetch request audit" }, 500);
  }
}
