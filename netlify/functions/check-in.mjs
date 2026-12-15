// Netlify Function: check-in
// Biweekly client check-in + weigh-in. Clients use the same private code as
// their food log (log.sprayberryfitness.com/checkin?c=CODE). Each check-in is
// saved in Netlify Blobs; the Client Hub's Apps Script pulls them with COACH_KEY.
//
// Config (Netlify env vars, never in this public repo):
//   FOOD_LOG_CLIENTS – same JSON as the food log (code -> {name, ...})
//   COACH_KEY        – secret for the coach export (GET /api/check-in?coach=KEY)

import { getStore } from "@netlify/blobs";

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

function loadClients() {
  try {
    return JSON.parse(process.env.FOOD_LOG_CLIENTS || "{}");
  } catch {
    return {};
  }
}

const text = (v, max = 600) => String(v ?? "").trim().slice(0, max);
const scale = (v) => {
  const n = Math.round(Number(v));
  return n >= 1 && n <= 10 ? n : null;
};

async function listFor(store, code) {
  const { blobs } = await store.list({ prefix: `ci/${code}/` });
  const out = [];
  for (const b of blobs) {
    const v = await store.get(b.key, { type: "json" });
    if (v) out.push(v);
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

export default async (req) => {
  const url = new URL(req.url);
  const store = getStore({ name: "check-ins", consistency: "strong" });
  const clients = loadClients();

  // Coach export: every check-in since a date (default: 60 days back).
  if (req.method === "GET" && url.searchParams.get("coach")) {
    const key = process.env.COACH_KEY;
    if (!key || url.searchParams.get("coach") !== key) return json(401, { error: "Not authorized" });
    const since = url.searchParams.get("since") || new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
    const out = [];
    for (const [code, c] of Object.entries(clients)) {
      for (const ci of await listFor(store, code)) {
        if (ci.at.slice(0, 10) >= since) out.push({ name: c.name, ...ci });
      }
    }
    out.sort((a, b) => (a.at < b.at ? -1 : 1));
    return json(200, { since, checkins: out });
  }

  let body = {};
  if (req.method === "POST") {
    try {
      body = await req.json();
    } catch {
      return json(400, { error: "Invalid JSON body" });
    }
  }

  const code = (url.searchParams.get("c") || body.c || "").trim().toLowerCase();
  const client = clients[code];
  if (!client) return json(404, { error: "This link isn't active. Text Dalton for your link." });

  if (req.method === "GET") {
    const recent = (await listFor(store, code)).slice(0, 6);
    return json(200, { name: client.name, recent });
  }

  if (req.method !== "POST") return json(405, { error: "Method not allowed" });

  const weight = Number(body.weight);
  if (!(weight >= 70 && weight <= 700)) return json(400, { error: "Enter your weight in pounds." });

  const sessions = Math.round(Number(body.sessions));
  const planned = Math.round(Number(body.planned));
  const entry = {
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    weight: Math.round(weight * 10) / 10,
    sessions: sessions >= 0 && sessions <= 30 ? sessions : null,
    planned: planned >= 0 && planned <= 30 ? planned : null,
    nutrition: scale(body.nutrition),
    energy: scale(body.energy),
    sleep: scale(body.sleep),
    win: text(body.win),
    struggle: text(body.struggle),
    notes: text(body.notes, 1000),
    photos: Boolean(body.photos),
  };

  // One check-in per client per day: a resubmission replaces that day's entry.
  const etDay = (iso) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const day = etDay(entry.at);
  for (const old of await listFor(store, code)) {
    if (etDay(old.at) === day) await store.delete(`ci/${code}/${old.id}`);
  }
  await store.setJSON(`ci/${code}/${entry.id}`, entry);

  return json(200, { ok: true, entry });
};

export const config = {
  path: "/api/check-in",
};
