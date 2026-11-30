// Project manifest loading.
import { readJson } from "./util.mjs";
import { HARNESS_ROOT } from "./util.mjs";
import { join } from "node:path";

let cached = null;

export function loadProject() {
  if (!cached) {
    const project = readJson(join(HARNESS_ROOT, "project.json"), null);
    if (!project) throw new Error(`Missing or invalid harness/project.json`);
    cached = project;
  }
  return cached;
}

// Machine-specific values (addresses, host names, account labels) stay out of the repo. They live in
// harness/.local/project.local.json, which is gitignored, and are laid over the manifest at run time.
// Objects merge key by key; arrays and scalars in the local file replace the manifest's.
export function mergeLocal(base, local) {
  if (!local || typeof local !== "object" || Array.isArray(local)) return local === undefined ? base : local;
  if (!base || typeof base !== "object" || Array.isArray(base)) return local;
  const out = { ...base };
  for (const [key, value] of Object.entries(local)) out[key] = mergeLocal(base[key], value);
  return out;
}

/** The manifest with this machine's local values applied. Never save or publish the result. */
export function withLocal(project) {
  const local = readJson(join(HARNESS_ROOT, ".local", "project.local.json"), null);
  return local ? mergeLocal(project, local) : project;
}

export function environment(project, name = "production") {
  const env = project.environments?.[name];
  if (!env) throw new Error(`Unknown environment "${name}". Use production or staging.`);
  return env;
}

export function credential(project, key) {
  return (project.credentials ?? []).find((c) => c.key === key) ?? null;
}

export function nextById(project, id) {
  return (project.next ?? []).find((step) => step.id === id) ?? null;
}
