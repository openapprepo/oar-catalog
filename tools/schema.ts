// The JSON Schemas in schemas/ describe the published files for other tools (an app, an MCP server, an editor): what
// every field is and what values it takes. They are documentation that a machine can read, not a check: the checks are
// checkRecipe (tools/recipe.ts), checkMdm (tools/mdm.ts) and checkVersions (tools/versions.ts), which also enforce
// what a schema cannot say. tools/schema.test.ts keeps the two in step.
//
// validate() is a small JSON Schema (draft 2020-12) validator for exactly the keywords those schemas use, so the test
// needs no dependency. A keyword it does not know is an error, never silently ignored: otherwise a schema could use
// one and the test would pass without checking it.
//
// Usage: node tools/schema.ts <schema.json> <file.json>...
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

const ROOT = resolve(import.meta.dirname, "..");
export const SCHEMAS_DIR = join(ROOT, "schemas");
/** Published file -> the schema that describes it. */
export const SCHEMA_FILES = {
  "catalog.json": "oar.catalog.v1.schema.json",
  "recipes.json": "oar.recipes.v1.schema.json",
  "mdm.json": "oar.mdm.v1.schema.json",
  "versions.json": "oar.versions.v1.schema.json",
  "status.json": "oar.status.v1.schema.json",
} as const;

export type Schema = Record<string, unknown>;

/** Keywords that say something about a value. */
const CHECKS = ["$ref", "type", "const", "enum", "properties", "required", "additionalProperties", "items", "minItems", "maxItems", "uniqueItems", "pattern", "minLength", "maxLength", "minimum", "maximum", "oneOf", "anyOf"];
/** Keywords that only describe, or hold definitions. */
const NOTES = ["$schema", "$id", "$defs", "title", "description"];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const typeOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);

/** The schema a local reference ("#/$defs/recipe") points to. */
function deref(root: Schema, ref: unknown): Schema {
  if (typeof ref !== "string" || !ref.startsWith("#/")) throw new Error(`$ref ${String(ref)}: only references inside the same schema (#/...) are supported`);
  let at: unknown = root;
  for (const part of ref.slice(2).split("/")) at = isObj(at) ? at[part] : undefined;
  if (!isObj(at)) throw new Error(`$ref ${ref}: nothing there`);
  return at;
}

/** Why `value` does not fit `schema`: one line per problem, with where it is. Empty when it fits. */
export function validate(root: Schema, value: unknown, schema: Schema = root, at = "$"): string[] {
  const out: string[] = [];
  for (const k of Object.keys(schema)) if (!CHECKS.includes(k) && !NOTES.includes(k)) throw new Error(`${at}: the schema uses "${k}", which tools/schema.ts does not check`);
  if (schema.$ref !== undefined) out.push(...validate(root, value, deref(root, schema.$ref), at));
  const t = typeOf(value);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.includes(t) && !(t === "integer" && types.includes("number"))) out.push(`${at}: is ${t}, not ${types.join(" or ")}`);
  }
  if ("const" in schema && !isDeepStrictEqual(value, schema.const)) out.push(`${at}: is not ${JSON.stringify(schema.const)}`);
  if (schema.enum !== undefined && !(schema.enum as unknown[]).some((e) => isDeepStrictEqual(e, value))) out.push(`${at}: is not one of ${(schema.enum as unknown[]).join(", ")}`);
  if (typeof value === "string") {
    // Lengths in characters (code points), as JSON Schema counts them.
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength) out.push(`${at}: shorter than ${schema.minLength}`);
    if (typeof schema.maxLength === "number" && length > schema.maxLength) out.push(`${at}: longer than ${schema.maxLength}`);
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) out.push(`${at}: does not fit ${schema.pattern}`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) out.push(`${at}: below ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum) out.push(`${at}: above ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) out.push(`${at}: fewer than ${schema.minItems} items`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) out.push(`${at}: more than ${schema.maxItems} items`);
    if (schema.uniqueItems === true && value.some((x, i) => value.findIndex((y) => isDeepStrictEqual(x, y)) !== i)) out.push(`${at}: has the same item twice`);
    if (isObj(schema.items)) value.forEach((x, i) => out.push(...validate(root, x, schema.items as Schema, `${at}[${i}]`)));
  }
  if (isObj(value)) {
    const props = isObj(schema.properties) ? schema.properties : {};
    for (const k of (schema.required as string[] | undefined) ?? []) if (!Object.hasOwn(value, k)) out.push(`${at}: has no ${k}`);
    for (const [k, v] of Object.entries(value)) {
      if (isObj(props[k])) out.push(...validate(root, v, props[k], `${at}.${k}`));
      else if (schema.additionalProperties === false) out.push(`${at}.${k}: unknown field`);
      else if (isObj(schema.additionalProperties)) out.push(...validate(root, v, schema.additionalProperties, `${at}.${k}`));
    }
  }
  for (const k of ["oneOf", "anyOf"] as const) {
    if (schema[k] === undefined) continue;
    const tries = (schema[k] as Schema[]).map((s) => validate(root, value, s, at));
    const fits = tries.filter((p) => p.length === 0).length;
    if (fits === 1 || (k === "anyOf" && fits > 1)) continue;
    if (fits > 1) out.push(`${at}: fits more than one of the ${tries.length} shapes it may have`);
    // The shape that came closest says the most about what is wrong.
    else out.push(`${at}: fits none of the ${tries.length} shapes it may have; the nearest: ${[...tries].sort((a, b) => a.length - b.length)[0]!.join("; ")}`);
  }
  return out;
}

export const readSchema = (name: string): Schema => JSON.parse(readFileSync(join(SCHEMAS_DIR, name), "utf8")) as Schema;
/** Every schema file in schemas/, by file name. */
export const schemaNames = (): string[] => readdirSync(SCHEMAS_DIR).filter((f) => f.endsWith(".schema.json")).sort();

function main(): void {
  const [schemaFile, ...files] = process.argv.slice(2);
  if (!schemaFile || !files.length) {
    console.error("usage: node tools/schema.ts <schema.json> <file.json>...");
    process.exit(2);
  }
  const schema = JSON.parse(readFileSync(schemaFile, "utf8")) as Schema;
  let bad = 0;
  for (const f of files) {
    const problems = validate(schema, JSON.parse(readFileSync(f, "utf8")));
    console.log(problems.length ? `${f}: ${problems.length} problems\n  ${problems.slice(0, 20).join("\n  ")}` : `${f}: fits`);
    bad += problems.length ? 1 : 0;
  }
  process.exit(bad ? 1 : 0);
}

if (import.meta.main) main();
