#!/usr/bin/env node
// Builds the harness site served from Cloudflare.
//
// Two pages:
//   /        harness knowledge (STATUS, NEXT, OBSERVABILITY, CREDENTIALS, git log)
//   /tokens  the Token District dashboard, reusing harness/dashboard assets
//
// Output goes to harness/site/.build/public. Nothing secret is written: the
// dashboard talks to /api/summary, which serves a snapshot pushed from an
// operator machine.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { marked } from "marked";
import { HARNESS_ROOT, REPO_ROOT } from "../lib/util.mjs";

const SITE_ROOT = join(HARNESS_ROOT, "site");
const THEME_ROOT = join(SITE_ROOT, "theme");
const DASHBOARD_ROOT = join(HARNESS_ROOT, "dashboard");
const GENERATED_ROOT = join(HARNESS_ROOT, "generated");
const OUT_ROOT = join(SITE_ROOT, ".build");
const PUBLIC_ROOT = join(OUT_ROOT, "public");

function git(args, fallback = "") {
  try {
    return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    return fallback;
  }
}

function readMarkdown(name) {
  const path = join(GENERATED_ROOT, name);
  if (!existsSync(path)) return "";
  return readFileSync(path, "utf8");
}

function renderMarkdown(source) {
  if (!source) return '<p class="muted">Not generated yet. Run <code>node harness/cli.mjs sync</code>.</p>';
  const html = marked.parse(source, { gfm: true, breaks: false });
  // The generated banner repeats the freshness stamp the page already shows.
  return html.replace(/^<blockquote>[\s\S]*?<\/blockquote>\s*/, "");
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);
}

function commitRows(limit = 12) {
  const raw = git(["log", `-${limit}`, "--date=short", "--pretty=format:%h%x1f%ad%x1f%s%x1f%an"], "");
  if (!raw) return '<p class="muted">No git history available.</p>';
  const rows = raw
    .split("\n")
    .map((line) => line.split("\x1f"))
    .filter((parts) => parts.length === 4)
    .map(
      ([hash, date, subject, author]) =>
        `<li><span class="hash">${escapeHtml(hash)}</span><span class="date">${escapeHtml(date)}</span><span class="subject">${escapeHtml(subject)}</span><span class="author">${escapeHtml(author)}</span></li>`,
    )
    .join("\n");
  return `<ul class="commits">${rows}</ul>`;
}

function dirtyCount() {
  const status = git(["status", "--porcelain"], "");
  if (!status) return 0;
  return status.split("\n").filter(Boolean).length;
}

function stamp() {
  return new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

function chip(label, value, tone = "") {
  return `<span class="chip ${tone}"><span class="chip-label">${escapeHtml(label)}</span><span class="chip-value">${escapeHtml(value)}</span></span>`;
}

function fill(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

// ── harness page ────────────────────────────────────────────────────────────

function buildHarnessPage() {
  const template = readFileSync(join(THEME_ROOT, "harness.html"), "utf8");
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], "unknown");
  const dirty = dirtyCount();
  const head = git(["log", "-1", "--date=short", "--pretty=format:%h · %ad · %s"], "no commits");

  return fill(template, {
    generatedAt: stamp(),
    branch: escapeHtml(branch),
    head: escapeHtml(head),
    chips: [
      chip("Branch", branch),
      chip("Dirty files", dirty ? String(dirty) : "clean", dirty ? "warn" : "good"),
      chip("Built", stamp()),
    ].join(""),
    commits: commitRows(),
    status: renderMarkdown(readMarkdown("STATUS.md")),
    next: renderMarkdown(readMarkdown("NEXT.md")),
    observability: renderMarkdown(readMarkdown("OBSERVABILITY.md")),
    credentials: renderMarkdown(readMarkdown("CREDENTIALS.md")),
  });
}

// ── token dashboard ─────────────────────────────────────────────────────────

function buildTokensPage() {
  const source = readFileSync(join(DASHBOARD_ROOT, "index.html"), "utf8");

  const nav = '<a class="btn btn-nav" href="/">← Harness</a>';
  const withNav = source.replace(
    '<div class="hud-actions">',
    `<div class="hud-actions">${nav}`,
  );

  return withNav.replace(
    "<span>Local-only · credentials never reach the browser</span>",
    '<span>Snapshot pushed from the operator machine · credentials never reach the browser</span>',
  );
}

// ── write ───────────────────────────────────────────────────────────────────

rmSync(OUT_ROOT, { recursive: true, force: true });
mkdirSync(join(PUBLIC_ROOT, "assets"), { recursive: true });

writeFileSync(join(PUBLIC_ROOT, "index.html"), buildHarnessPage());
writeFileSync(join(PUBLIC_ROOT, "tokens.html"), buildTokensPage());
writeFileSync(join(PUBLIC_ROOT, "harness.css"), readFileSync(join(THEME_ROOT, "harness.css")));
writeFileSync(join(PUBLIC_ROOT, "app.css"), readFileSync(join(DASHBOARD_ROOT, "app.css")));
writeFileSync(join(PUBLIC_ROOT, "app.js"), readFileSync(join(DASHBOARD_ROOT, "app.js")));
writeFileSync(
  join(PUBLIC_ROOT, "_headers"),
  [
    "/*",
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: DENY",
    "  Referrer-Policy: no-referrer",
    "  X-Robots-Tag: noindex",
    "  Cache-Control: public, max-age=0, must-revalidate",
    "",
  ].join("\n"),
);

const files = ["index.html", "tokens.html", "harness.css", "app.css", "app.js", "_headers"];
console.log(`Harness site built → ${PUBLIC_ROOT}`);
for (const file of files) console.log(`  ${file}`);
