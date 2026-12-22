// Netlify Function: deep-plan
// The $10 Deep-Dive Plan. After someone pays through the Stripe payment link,
// they land on /deep-plan.html?session_id=cs_..., which calls this function
// twice in parallel (part = "nutrition" and part = "training").
//
// 1. Confirms with Stripe that the Checkout Session is paid and came from the
//    Deep-Dive payment link (needs STRIPE_SECRET_KEY: a restricted key with
//    read access to Checkout Sessions, set in Netlify env vars, never in this repo).
// 2. Writes the plan with Claude (ANTHROPIC_API_KEY, same as the free plan).
// 3. Saves the answers and each finished part in Netlify Blobs under the
//    session id, so a refresh shows the same plan instead of paying for a new one.

import { getStore } from "@netlify/blobs";

const PAYMENT_LINK = process.env.DEEP_PLAN_PAYMENT_LINK || "plink_1UpLP1DopLw9vZFFXySrLcJY";
const MODEL = "claude-haiku-4-5-20251001";

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const clean = (v, max = 800) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

const VOICE = `You are writing on behalf of Sprayberry Fitness, an online personal training business run by one coach, Dalton. His voice is energetic, direct, warm and a little southern; never preachy or salesy. Write to the person as "you", in first person as Dalton where it fits ("I built this around..."). This is a paid plan, so it must feel personal: refer back to the specific things they told you (their job, schedule, hobbies, what has gotten in the way before, why they're doing this now) at least once in every section. Never invent facts about them.

Formatting, strictly (it is rendered by a tiny markdown reader):
- Section headers are lines starting with "## ".
- Bullets are lines starting with "- ".
- Bold with **double asterisks**. No tables, no other markdown, no emojis.
- Plain sentences otherwise. Keep paragraphs to 1-3 sentences.
Do not mention that you are an AI. Do not add generic medical disclaimers, but if they report a medical condition, pregnancy, chest pain, a doctor's restriction, or an injury, tell them plainly to get their doctor's OK for the parts that affect it and program around it safely.`;

const NUTRITION = `${VOICE}

Write their DEEP-DIVE NUTRITION PLAN. Use their exact calorie and macro targets; never change them. Sections, in this order:
## Your numbers, explained
What their calories and protein/carbs/fat mean for their goal, in plain language, and why these numbers fit them.
## Your eating schedule
When to eat on a normal day, built around their actual work hours or shifts, training time and sleep. Give clock-style timing if they gave you a schedule.
## A sample day
Each meal on its own bullet with foods, portions, and approximate calories and protein. The day must land within 5% of their calorie target and at or above their protein target. Respect their diet restrictions, meals per day and dislikes.
## Your grab-and-go list
6-10 quick options for their busiest days (work, travel, eating out), each with rough protein.
## The 3 habits to build first
Three habits, in order, each with one line on why it matters for them specifically and how to start this week.
## When life gets messy
A plan B for their specific weak spots (cravings, late nights, eating out, low motivation, whatever they named).
## Your first week
A short checklist of what to do in the next 7 days.
End with one short, genuine line of encouragement in Dalton's voice. Aim for 700-950 words total.`;

const TRAINING = `${VOICE}

Write their DEEP-DIVE TRAINING PLAN, an 8-week program for the exact number of training days they gave, matched to their goal, experience and equipment. Respect injuries and limits absolutely: substitute safe alternatives, never just add a warning. Sections, in this order:
## Your week at a glance
One bullet per day of the week (Monday to Sunday) saying training focus or rest/steps, placed around their work schedule, shifts and hobbies.
## Warm-up (every session)
4-5 bullets, about 6-8 minutes total.
## Day 1 — [Focus]   (repeat for each training day, using "## Day 2 — [Focus]" etc.)
5-6 exercises, one bullet each: **Exercise name**: sets x reps, rest time, effort (e.g. "2 reps left in the tank"), and a short form cue. Add one bullet "Swap:" with an alternative if equipment or an injury could get in the way.
## How to progress, weeks 1-8
Weeks 1-2, 3-4, 5-6, 7-8 as bullets: what changes (weight, reps, sets) and how they know it's time. Week 8 is a lighter deload or test week.
## Steps, cardio and recovery
Daily step target and conditioning fitted to their goal and job activity; sleep and rest-day guidance tied to what they told you.
## When you miss a workout
Simple rules for a missed day or a crazy week, using their specific obstacles.
End with one short, genuine line of encouragement in Dalton's voice. Aim for 800-1100 words total.`;

function profileText(p, a) {
  const lines = [
    ["Name", p.name],
    ["Goal", p.goalLabel],
    ["Daily calories", p.calories],
    ["Protein (g)", p.protein],
    ["Carbs (g)", p.carbs],
    ["Fat (g)", p.fat],
    ["Sex / age / height / weight", [p.sex, p.age && p.age + " yrs", p.height, p.weight && p.weight + " lbs"].filter(Boolean).join(", ")],
    ["Job activity", p.work],
    ["Workouts per week (from calculator)", p.trainLabel],
    ["Training days for this plan", p.days],
    ["Experience", p.experience],
    ["Equipment", p.equipment],
    ["Diet restrictions", p.restriction || "none"],
    ["Meals per day", p.meals],
    ["Foods they dislike", p.dislikes],
    ["Injuries / limits (from free plan)", p.limitations],
    ["Their job and a typical workday", a.workday],
    ["When they can realistically train", a.trainTimes],
    ["Hobbies and what they do for fun", a.hobbies],
    ["Work/life balance (1-5) and what eats their time", [a.balance && a.balance + "/5", a.timeDrain].filter(Boolean).join(" — ")],
    ["What's going on in life/career right now", a.season],
    ["Why now (motivation)", a.why],
    ["Motivation level (1-10)", a.motivation],
    ["What has made it hard to stay consistent before", a.obstacles],
    ["Sleep and stress", [a.sleep, a.stress && "stress " + a.stress].filter(Boolean).join(", ")],
    ["How they eat now (cooking, eating out, cravings, trouble times)", a.eating],
    ["Foods they love", a.loves],
    ["Health conditions, injuries, medications or doctor's restrictions", a.health],
    ["What would make the next 8 weeks a win", a.win],
  ];
  return lines
    .filter(([, v]) => clean(v))
    .map(([k, v]) => `- ${k}: ${clean(v)}`)
    .join("\n");
}

async function verifyPaid(sessionId) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return { ok: false, status: 503, error: "Payment check isn't set up yet. Text Dalton and he'll send your plan." };
  const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (r.status === 404) return { ok: false, status: 404, error: "We couldn't find that payment." };
  if (!r.ok) return { ok: false, status: 502, error: "Couldn't reach Stripe to confirm your payment. Try again in a minute." };
  const s = await r.json();
  if (s.payment_link !== PAYMENT_LINK) return { ok: false, status: 403, error: "That payment isn't for the Deep-Dive Plan." };
  // "no_payment_required" = a 100%-off code (Dalton's test code) was used.
  if (s.status !== "complete" || !["paid", "no_payment_required"].includes(s.payment_status)) return { ok: false, status: 402, error: "Your payment hasn't gone through yet." };
  return { ok: true, email: s.customer_details?.email || "" };
}

async function claude(system, user) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("Server is missing ANTHROPIC_API_KEY.");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: MODEL, max_tokens: 2300, system, messages: [{ role: "user", content: user }] }),
  });
  if (!r.ok) throw new Error("Plan writer error " + r.status);
  const d = await r.json();
  const t = (d.content || []).find((b) => b.type === "text");
  if (!t || !t.text) throw new Error("Plan writer returned nothing.");
  return t.text.trim();
}

export default async (req) => {
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });
  let body;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "Invalid JSON body" });
  }

  const sessionId = String(body.session_id || "");
  const part = body.part === "training" ? "training" : body.part === "nutrition" ? "nutrition" : "";
  if (!/^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(sessionId)) return json(400, { error: "Missing or invalid payment reference." });
  if (!part) return json(400, { error: "Missing part." });

  const store = getStore({ name: "deep-plans", consistency: "strong" });

  const cached = await store.get(`${sessionId}/${part}`, { type: "json" });
  if (cached) return json(200, cached);

  const paid = await verifyPaid(sessionId);
  if (!paid.ok) return json(paid.status, { error: paid.error });

  // The first call for a session locks in the answers it was paid for.
  let saved = await store.get(`${sessionId}/answers`, { type: "json" });
  if (!saved) {
    const p = body.profile || {};
    const a = body.answers || {};
    if (!p.calories || !p.protein) return json(400, { error: "Your answers didn't come through. Open this link on the device you used to fill out the questions." });
    saved = { profile: p, answers: a, email: paid.email, at: new Date().toISOString() };
    await store.setJSON(`${sessionId}/answers`, saved);
  }

  const user = `Here is everything about this person. Build the plan for them.\n${profileText(saved.profile, saved.answers)}`;
  try {
    const text = await claude(part === "nutrition" ? NUTRITION : TRAINING, user);
    const out = { part, text, name: clean(saved.profile.name, 60) };
    await store.setJSON(`${sessionId}/${part}`, out);
    return json(200, out);
  } catch (err) {
    return json(502, { error: "Couldn't build this part of your plan just now. Tap Try again." });
  }
};

export const config = { path: "/api/deep-plan" };
