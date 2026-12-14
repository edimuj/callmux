import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";

/**
 * Pre-forward validation of call arguments against a downstream tool's input
 * schema. The goal is a short error naming the offending field instead of the
 * downstream server's schema dump. Validation is best-effort: a schema this
 * validator cannot compile never blocks a call.
 */

const MAX_REPORTED_PROBLEMS = 3;
const MAX_ENUM_VALUES_SHOWN = 5;

const ajv = new Ajv2020({
  // Downstream schemas are third-party; unknown keywords and formats must not
  // make a call fail, and we never coerce (callmux coerces beforehand).
  strict: false,
  validateFormats: false,
  allErrors: true,
});

/** Entries Ajv currently retains; exposed so tests can pin the eviction. */
export function ajvCacheSize(): number {
  return (ajv as unknown as { _cache: Map<unknown, unknown> })._cache.size;
}

const validators = new WeakMap<object, ValidateFunction | null>();

function compile(schema: object): ValidateFunction | null {
  if (validators.has(schema)) return validators.get(schema) ?? null;
  let validator: ValidateFunction | null = null;
  try {
    // The meta-schema URI is irrelevant to validating a value and Ajv2020 only
    // knows its own; drop it so draft-07 schemas compile too.
    const { $schema: _ignored, $id: _id, ...rest } = schema as Record<string, unknown>;
    validator = ajv.compile(rest);
    // Ajv keeps every compiled schema in a strong internal cache keyed by the
    // schema object. The WeakMap below already memoizes per tool schema and
    // the compiled function stays usable once evicted, so evict it here or a
    // long-running proxy leaks one entry per tool-list refresh.
    ajv.removeSchema(rest);
  } catch {
    validator = null;
  }
  validators.set(schema, validator);
  return validator;
}

export interface ArgumentProblem {
  /** Dotted/indexed path of the field, e.g. `filters.0.name`; "" for the root. */
  field: string;
  message: string;
}

function pointerToPath(pointer: string): string {
  return pointer
    .split("/")
    .slice(1)
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))
    .join(".");
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function valueAt(root: unknown, pointer: string): unknown {
  let current = root;
  for (const raw of pointer.split("/").slice(1)) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function problemFor(error: ErrorObject, args: unknown): ArgumentProblem | null {
  const base = pointerToPath(error.instancePath);
  const params = error.params as Record<string, unknown>;
  const at = (field: string) => (base ? `${base}.${field}` : field);
  switch (error.keyword) {
    case "required": {
      const field = at(String(params.missingProperty));
      return { field, message: `"${field}" is required` };
    }
    case "additionalProperties": {
      const field = at(String(params.additionalProperty));
      return { field, message: `"${field}" is not a known field` };
    }
    case "type": {
      const expected = Array.isArray(params.type) ? params.type.join("|") : String(params.type);
      const got = describeType(valueAt(args, error.instancePath));
      return { field: base, message: `"${base || "arguments"}" must be ${expected} (got ${got})` };
    }
    case "enum": {
      const allowed = Array.isArray(params.allowedValues) ? params.allowedValues : [];
      const shown = allowed.slice(0, MAX_ENUM_VALUES_SHOWN).map((value) => JSON.stringify(value));
      const more = allowed.length > shown.length ? `, +${allowed.length - shown.length} more` : "";
      return { field: base, message: `"${base || "arguments"}" must be one of ${shown.join(", ")}${more}` };
    }
    // Branch failures of oneOf/anyOf are noise next to the summary error.
    case "if":
      return null;
    default:
      return { field: base, message: `"${base || "arguments"}" ${error.message ?? "is invalid"}` };
  }
}

/**
 * Returns the problems found (empty when valid or when the schema cannot be
 * compiled). The problems never include argument values, only field names and
 * types, so secrets passed as arguments do not echo back into error text.
 */
export function validateArguments(
  schema: unknown,
  args: Record<string, unknown> | undefined
): ArgumentProblem[] {
  if (schema === null || typeof schema !== "object") return [];
  const validator = compile(schema);
  if (!validator) return [];
  const input = args ?? {};
  if (validator(input)) return [];

  const seen = new Set<string>();
  const problems: ArgumentProblem[] = [];
  for (const error of validator.errors ?? []) {
    const problem = problemFor(error, input);
    if (!problem || seen.has(problem.message)) continue;
    seen.add(problem.message);
    problems.push(problem);
  }
  if (problems.length === 0) {
    problems.push({ field: "", message: "arguments do not match the tool's input schema" });
  }
  return problems;
}

export function formatArgumentProblems(toolName: string, problems: ArgumentProblem[]): string {
  const shown = problems.slice(0, MAX_REPORTED_PROBLEMS).map((problem) => problem.message);
  const more = problems.length > shown.length ? `; +${problems.length - shown.length} more` : "";
  return `invalid arguments for "${toolName}": ${shown.join("; ")}${more}`;
}
