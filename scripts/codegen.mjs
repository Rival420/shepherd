#!/usr/bin/env node
// Generates server/src/generated/schema.ts and agent/internal/generated/schema.go
// from the JSON Schemas in schema/. See docs-shepherd/99-Meta/Decision-Log.md (D-009).
//
// Deliberately minimal: supports the subset of JSON Schema we use —
// objects with properties/required, in-file $refs (#/$defs/X), string enums,
// arrays, and primitives. Opaque objects (no properties) become
// Record<string, unknown> (TS) / json.RawMessage (Go).
//
// Run: node scripts/codegen.mjs   (or `npm run codegen` in server/)
// Output is deterministic — CI verifies `git diff --exit-code` after running.

import { readFileSync, writeFileSync, readdirSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_DIR = join(ROOT, "schema");
const TS_OUT = join(ROOT, "server", "src", "generated", "schema.ts");
const GO_OUT = join(ROOT, "agent", "internal", "generated", "schema.go");

const HEADER = "Code generated from schema/ by scripts/codegen.mjs — DO NOT EDIT.";

// ---- load schemas (sorted for determinism) ----------------------------------

function loadDir(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => ({ file: f, schema: JSON.parse(readFileSync(join(dir, f), "utf8")) }));
}

const files = [...loadDir(SCHEMA_DIR), ...loadDir(join(SCHEMA_DIR, "jobs")).map((x) => ({ ...x, isJob: true }))];

const jobTypes = files.filter((x) => x.isJob).map((x) => x.file.replace(/\.json$/, ""));

// Collect all named defs in declaration order: [{name, def}]
const defs = [];
for (const { schema } of files) {
  for (const [name, def] of Object.entries(schema.$defs ?? {})) {
    if (defs.some((d) => d.name === name)) throw new Error(`duplicate $def name across files: ${name}`);
    defs.push({ name, def });
  }
}

const refName = (ref) => {
  const m = /^#\/\$defs\/(\w+)$/.exec(ref);
  if (!m) throw new Error(`unsupported $ref: ${ref} (only in-file #/$defs/... supported)`);
  return m[1];
};

const isOpaqueObject = (d) => d.type === "object" && !d.properties;
const isEmptyObject = (d) => d.type === "object" && d.properties && Object.keys(d.properties).length === 0;

// ---- TypeScript -------------------------------------------------------------

function tsType(d) {
  if (d.$ref) return refName(d.$ref);
  if (d.enum) return d.enum.map((v) => JSON.stringify(v)).join(" | ");
  switch (d.type) {
    case "string": return "string";
    case "integer":
    case "number": return "number";
    case "boolean": return "boolean";
    case "array": return `${tsType(d.items)}[]`;
    case "object":
      if (isOpaqueObject(d) || isEmptyObject(d)) return "Record<string, unknown>";
      throw new Error("inline object types not supported — hoist to $defs");
    default: throw new Error(`unsupported type: ${JSON.stringify(d)}`);
  }
}

function genTs() {
  const out = [`// ${HEADER}\n`];
  for (const { name, def } of defs) {
    if (def.enum || !def.properties) {
      out.push(`export type ${name} = ${tsType(def)};\n`);
      continue;
    }
    const req = new Set(def.required ?? []);
    out.push(`export interface ${name} {`);
    for (const [prop, pd] of Object.entries(def.properties)) {
      if (pd.description) out.push(`  /** ${pd.description} */`);
      out.push(`  ${prop}${req.has(prop) ? "" : "?"}: ${tsType(pd)};`);
    }
    out.push(`}\n`);
  }
  out.push(`export const JOB_TYPES = ${JSON.stringify(jobTypes)} as const;`);
  out.push(`export type JobType = (typeof JOB_TYPES)[number];\n`);
  return out.join("\n");
}

// ---- Go ---------------------------------------------------------------------

const GO_INITIALISMS = { id: "ID", os: "OS", url: "URL", api: "API", cpu: "CPU", io: "IO" };

function goName(snake) {
  return snake
    .split("_")
    .map((p) => GO_INITIALISMS[p] ?? p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

function goType(d) {
  if (d.$ref) return refName(d.$ref);
  if (d.enum) return "string"; // enums are string-typed; consts emitted separately
  switch (d.type) {
    case "string": return "string";
    case "integer": return "int64";
    case "number": return "float64";
    case "boolean": return "bool";
    case "array": return `[]${goType(d.items)}`;
    case "object":
      if (isOpaqueObject(d) || isEmptyObject(d)) return "json.RawMessage";
      throw new Error("inline object types not supported — hoist to $defs");
    default: throw new Error(`unsupported type: ${JSON.stringify(d)}`);
  }
}

function genGo() {
  const out = [`// ${HEADER}\n`, `package generated\n`, `import "encoding/json"\n`];
  for (const { name, def } of defs) {
    if (def.enum) {
      out.push(`type ${name} = string\n`);
      continue;
    }
    if (!def.properties) {
      out.push(`type ${name} = ${goType(def)}\n`);
      continue;
    }
    const req = new Set(def.required ?? []);
    out.push(`type ${name} struct {`);
    for (const [prop, pd] of Object.entries(def.properties)) {
      // enum consts for inline string enums on properties
      const tag = req.has(prop) ? prop : `${prop},omitempty`;
      const comment = pd.description ? ` // ${pd.description}` : "";
      out.push(`\t${goName(prop)} ${goType(pd)} \`json:"${tag}"\`${comment}`);
    }
    out.push(`}\n`);
  }
  out.push(`// JobTypes is the catalog of job types defined in schema/jobs/.`);
  out.push(`var JobTypes = []string{${jobTypes.map((t) => JSON.stringify(t)).join(", ")}}\n`);
  return out.join("\n");
}

// ---- emit -------------------------------------------------------------------

mkdirSync(dirname(TS_OUT), { recursive: true });
mkdirSync(dirname(GO_OUT), { recursive: true });
writeFileSync(TS_OUT, genTs());
writeFileSync(GO_OUT, genGo());
console.log(`generated ${TS_OUT}`);
console.log(`generated ${GO_OUT}`);
