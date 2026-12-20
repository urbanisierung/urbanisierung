#!/usr/bin/env node
// Regenerates the live region of README.md from GitHub data, rendered as
// fixed-width ASCII/Unicode to match the man-page aesthetic.
//
// Sections: LANGUAGES (bars) · CONTRIBUTIONS (heatmap)
//           · LATEST (your latest repos, all orgs)
//           · GENERATIVE (daily deterministic art)
//
// Data: GitHub GraphQL. Uses GITHUB_TOKEN (public data). Set a PAT as
// GH_TOKEN to include private contributions/repos. No dependencies (Node 18+).

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const LOGIN = process.env.GH_LOGIN || "urbanisierung";
const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
const README = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "README.md");

const PAD = "    "; // man-page body indentation
const START = "LIVE — auto-updated daily"; // stable anchor; region runs to footer
const HEAT = ["·", "░", "▒", "▓", "█"];
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const DAY_LABELS = { 1: "Mon", 3: "Wed", 5: "Fri" };

// ─── data ────────────────────────────────────────────────────────────────
// The calendar and repository queries run separately: combined in one request
// they exceed GitHub's GraphQL resource limits (RESOURCE_LIMITS_EXCEEDED).
async function gql(query, variables) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2000 * attempt));
    try {
      const res = await fetch("https://api.github.com/graphql", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
          "User-Agent": "urbanisierung-readme",
        },
        body: JSON.stringify({ query, variables }),
      });
      if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}: ${await res.text()}`);
      const json = await res.json();
      if (json.errors) throw new Error(`GraphQL: ${JSON.stringify(json.errors)}`);
      if (!json.data?.user) throw new Error("No user in response.");
      return json.data.user;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

// Group a flat, sorted list of day entries into calendar weeks the way
// GitHub does: a new week starts on Sunday (weekday 0).
function calendarFromDays(days) {
  days.sort((a, b) => (a.date < b.date ? -1 : 1));
  const weeks = [];
  for (const d of days) {
    if (!weeks.length || d.weekday === 0) weeks.push({ contributionDays: [] });
    weeks[weeks.length - 1].contributionDays.push(d);
  }
  const totalContributions = days.reduce((s, d) => s + d.contributionCount, 0);
  return { totalContributions, weeks };
}

// Fallback source: the public contributions page. No auth, and immune to the
// GraphQL resource limiter. Day cells carry data-date/data-level; the
// per-day counts live in <tool-tip> elements keyed by the cell id.
async function scrapeCalendar() {
  const res = await fetch(`https://github.com/users/${encodeURIComponent(LOGIN)}/contributions`, {
    headers: { "User-Agent": "urbanisierung-readme", Accept: "text/html" },
  });
  if (!res.ok) throw new Error(`Contributions page HTTP ${res.status}`);
  const html = await res.text();

  const counts = new Map();
  for (const [, id, text] of html.matchAll(/<tool-tip[^>]*\bfor="([^"]+)"[^>]*>([\s\S]*?)<\/tool-tip>/g)) {
    const m = text.trim().match(/^(\d+|No) contribution/i);
    if (m) counts.set(id, m[1].toLowerCase() === "no" ? 0 : parseInt(m[1], 10));
  }

  const days = [];
  for (const m of html.matchAll(/<td\b[^>]*\bdata-date="(\d{4}-\d{2}-\d{2})"[^>]*>/g)) {
    const [tag, date] = m;
    const id = tag.match(/\bid="([^"]+)"/)?.[1];
    const level = parseInt(tag.match(/\bdata-level="(\d+)"/)?.[1] ?? "0", 10);
    days.push({
      date,
      weekday: new Date(`${date}T00:00:00Z`).getUTCDay(),
      contributionCount: counts.has(id) ? counts.get(id) : level,
    });
  }
  if (!days.length) throw new Error("Could not parse contributions HTML.");
  return calendarFromDays(days);
}

async function fetchCalendar() {
  const query = `
    query($login: String!) {
      user(login: $login) {
        contributionsCollection {
          contributionCalendar {
            totalContributions
            weeks { contributionDays { contributionCount date weekday } }
          }
        }
      }
    }`;
  try {
    const user = await gql(query, { login: LOGIN });
    return user.contributionsCollection.contributionCalendar;
  } catch (err) {
    console.error(`GraphQL calendar failed (${err.message}); using public contributions page.`);
    return scrapeCalendar();
  }
}

async function fetchData() {
  if (!TOKEN) throw new Error("No GH_TOKEN / GITHUB_TOKEN available.");
  const reposQuery = `
    query($login: String!) {
      user(login: $login) {
        repositories(first: 100, isFork: false, ownerAffiliations: OWNER,
                     orderBy: { field: PUSHED_AT, direction: DESC }) {
          nodes {
            name pushedAt stargazerCount isPrivate
            primaryLanguage { name }
            languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
              edges { size node { name } }
            }
          }
        }
      }
    }`;
  const repoFields = `nameWithOwner isPrivate stargazerCount owner { login } primaryLanguage { name }`;
  const byRepo = (kind, order) => `${kind}(maxRepositories: 50) {
    repository { ${repoFields} }
    contributions(first: 1, orderBy: { ${order}direction: DESC }) { nodes { occurredAt } }
  }`;
  const activityQuery = `
    query($login: String!) {
      user(login: $login) {
        contributionsCollection {
          ${byRepo("commitContributionsByRepository", "field: OCCURRED_AT, ")}
          ${byRepo("pullRequestContributionsByRepository", "")}
        }
      }
    }`;
  const calendar = await fetchCalendar();
  const reposUser = await gql(reposQuery, { login: LOGIN });
  const activity = await gql(activityQuery, { login: LOGIN });
  return {
    calendar,
    repos: (reposUser.repositories.nodes || []).filter((r) => !r.isPrivate),
    activity: latestActivity(activity.contributionsCollection),
  };
}

// ─── LANGUAGES ─────────────────────────────────────────────────────────────
function renderLanguages(repos) {
  const totals = new Map();
  for (const repo of repos) {
    for (const e of repo.languages?.edges || []) {
      totals.set(e.node.name, (totals.get(e.node.name) || 0) + e.size);
    }
  }
  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  if (!sorted.length) return null;
  const grand = sorted.reduce((s, [, v]) => s + v, 0);
  const top = sorted.slice(0, 3);
  const otherSum = sorted.slice(3).reduce((s, [, v]) => s + v, 0);
  const rows = top.map(([name, size]) => [name, size]);
  if (otherSum > 0) rows.push(["Other", otherSum]);

  const BAR = 22;
  const lines = ["LANGUAGES"];
  for (const [name, size] of rows) {
    const pct = (size / grand) * 100;
    const fill = Math.round((size / grand) * BAR);
    const bar = "█".repeat(fill) + "░".repeat(BAR - fill);
    lines.push(`${PAD}${name.padEnd(12)}${bar}  ${String(Math.round(pct)).padStart(3)}%`);
  }
  return lines.join("\n");
}

// ─── CONTRIBUTIONS (heatmap) ────────────────────────────────────────────────
function renderHeatmap(calendar) {
  const weeks = calendar.weeks;
  const nz = weeks
    .flatMap((w) => w.contributionDays)
    .map((d) => d.contributionCount)
    .filter((c) => c > 0)
    .sort((a, b) => a - b);
  const q = (p) => nz[Math.floor((nz.length - 1) * p)] || 0;
  const t = [q(0.25), q(0.5), q(0.75)];
  const level = (c) => (c <= 0 ? 0 : c <= t[0] ? 1 : c <= t[1] ? 2 : c <= t[2] ? 3 : 4);

  const cols = weeks.length;
  const grid = Array.from({ length: 7 }, () => Array(cols).fill(" "));
  weeks.forEach((w, x) => {
    for (const d of w.contributionDays) grid[d.weekday][x] = HEAT[level(d.contributionCount)];
  });

  const header = Array(cols).fill(" ");
  let last = -1;
  weeks.forEach((w, x) => {
    const date = w.contributionDays[0]?.date;
    if (!date) return;
    const m = parseInt(date.slice(5, 7), 10) - 1;
    if (m !== last && x + 3 <= cols) {
      for (let i = 0; i < 3; i++) header[x + i] = MONTHS[m][i];
      last = m;
    }
  });

  const lines = ["CONTRIBUTIONS"];
  lines.push(`${PAD}${calendar.totalContributions.toLocaleString("en-US")} contributions in the last year`);
  lines.push("");
  lines.push(`${PAD}     ${header.join("")}`);
  for (let r = 0; r < 7; r++) {
    lines.push(`${PAD}${(DAY_LABELS[r] || "").padEnd(3)}  ${grid[r].join("")}`);
  }
  lines.push("");
  lines.push(`${PAD}Less ${HEAT.join("")} More`);
  return lines.join("\n");
}

// ─── LATEST (your latest repos, all orgs) ─────────────────────────────────────────────────────────────────────────────────────
// Latest repos *you* committed to or opened PRs in, across all owners/orgs.
// Private repos are never listed. LATEST_ORGS="org1,org2" limits the owners
// (your own repos always count).
const LATEST_ORGS = (process.env.LATEST_ORGS || "")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

function latestActivity(cc) {
  const seen = new Map();
  for (const e of [...cc.commitContributionsByRepository, ...cc.pullRequestContributionsByRepository]) {
    const r = e.repository, at = e.contributions.nodes[0]?.occurredAt;
    const owner = r.owner.login.toLowerCase();
    if (r.isPrivate || !at || r.nameWithOwner.toLowerCase() === `${LOGIN}/${LOGIN}`.toLowerCase()) continue;
    if (LATEST_ORGS.length && owner !== LOGIN.toLowerCase() && !LATEST_ORGS.includes(owner)) continue;
    const prev = seen.get(r.nameWithOwner);
    if (!prev || at > prev.at) seen.set(r.nameWithOwner, { ...r, at });
  }
  return [...seen.values()].sort((a, b) => b.at.localeCompare(a.at));
}

function renderLatest(activity) {
  const recent = activity.slice(0, 3);
  if (!recent.length) return null;
  const lines = ["LATEST"];
  for (const r of recent) {
    const name = r.nameWithOwner.length > 30 ? r.nameWithOwner.slice(0, 29) + "…" : r.nameWithOwner;
    const lang = r.primaryLanguage?.name || "—";
    lines.push(`${PAD}${r.at.slice(0, 10)}  ${name.padEnd(30)} ${lang.padEnd(12)} ★${r.stargazerCount}`);
  }
  return lines.join("\n");
}

// ─── GENERATIVE (deterministic daily ASCII field) ───────────────────────────
// A domain-warped sine field with a soft radial vignette: organic, non-
// repeating forms with real negative space. Seeded from the date, so the
// piece is stable for a given day and fresh the next. Uses the page's block
// ramp so it reads as part of the same terminal.
function renderGenerative(dateStr) {
  let h = 2166136261;
  for (const ch of dateStr) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  let s = h >>> 0;
  const rng = () => {
    s |= 0; s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const RAMP = [" ", "·", "░", "▒", "▓", "█"];
  const TAU = Math.PI * 2;
  const W = 53, H = 4;

  const a1 = 0.10 + rng() * 0.16;
  const a2 = 0.14 + rng() * 0.22;
  const warp = 0.8 + rng() * 2.0;
  const ph1 = rng() * TAU, ph2 = rng() * TAU, ph3 = rng() * TAU;
  const cx = W * (0.30 + rng() * 0.40); // focal point drifts each day
  const cy = H * (0.30 + rng() * 0.40);

  const lines = [`GENERATIVE — seed ${dateStr}`];
  for (let y = 0; y < H; y++) {
    let row = "";
    for (let x = 0; x < W; x++) {
      // Warp the sampling coordinates with sine of the orthogonal axis — this
      // breaks the mechanical periodicity of a plain plasma into flowing forms.
      const wx = x * a1 + Math.sin(y * a2 + ph1) * warp;
      const wy = y * a2 + Math.sin(x * a1 + ph2) * warp;
      let v = Math.sin(wx) + Math.sin(wy) + Math.sin((wx + wy) * 0.5 + ph3);
      v = (v / 3 + 1) / 2; // → 0..1

      // Radial falloff → fades to negative space toward the edges.
      const nx = (x - cx) / (W * 0.6);
      const ny = (y - cy) / H; // char cells are ~2:1, so y is already "wider"
      v *= Math.max(0, 1 - (nx * nx + ny * ny) * 0.75);

      const idx = Math.min(RAMP.length - 1, Math.max(0, Math.floor(v * RAMP.length)));
      row += RAMP[idx];
    }
    lines.push(`${PAD}${row.replace(/\s+$/, "")}`);
  }
  return lines.join("\n");
}

// ─── assemble + inject ──────────────────────────────────────────────────────
export function buildLiveBlock(data, dateStr) {
  const parts = [
    renderLanguages(data.repos),
    renderHeatmap(data.calendar),
    renderLatest(data.activity),
    renderGenerative(dateStr),
  ].filter(Boolean);
  return "\n" + parts.join("\n\n") + "\n";
}

const FOOT_MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];

// man-page footer: "ADAM    <Month YYYY>    ADAM(1)", centred in 66 cols
export function renderFooter(dateStr) {
  const [y, m] = dateStr.split("-");
  const mid = `${FOOT_MONTHS[+m - 1]} ${y}`, W = 68, side = 4 + 7;
  const l = Math.floor((W - side - mid.length) / 2), r = W - side - mid.length - l;
  return `ADAM${" ".repeat(l)}${mid}${" ".repeat(r)}ADAM(1)`;
}

export function inject(readme, block, dateStr = new Date().toISOString().slice(0, 10)) {
  const re = new RegExp(`(${START}\\n)[\\s\\S]*?\\nADAM {2,}[^\\n]*ADAM\\(1\\)`);
  if (!re.test(readme)) throw new Error(`Could not find "${START}" … footer anchors.`);
  return readme.replace(re, (_, a) => `${a}${block}\n${renderFooter(dateStr)}`);
}

async function main() {
  const data = await fetchData();
  const dateStr = (process.env.GEN_DATE || new Date().toISOString().slice(0, 10));
  const before = readFileSync(README, "utf8");
  const after = inject(before, buildLiveBlock(data, dateStr), dateStr);
  if (before === after) return console.log("Profile unchanged.");
  writeFileSync(README, after);
  console.log("Profile updated.");
}

// Run only when executed directly (not when imported by a test).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
