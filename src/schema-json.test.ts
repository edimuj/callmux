import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Ajv } from "ajv";

async function loadValidator() {
  const schema = JSON.parse(await readFile(new URL("../schema.json", import.meta.url), "utf-8"));
  return new Ajv({ strict: false, validateFormats: false }).compile(schema);
}

const servers = { records: { command: "records" } };

test("schema.json accepts validateArguments at the root and per server", async () => {
  const validate = await loadValidator();
  for (const config of [
    { servers, validateArguments: false },
    { servers, validateArguments: true },
    { servers: { records: { command: "records", validateArguments: false } } },
    { servers: { remote: { url: "https://example.test/mcp", validateArguments: true } } },
  ]) {
    assert.equal(validate(config), true, JSON.stringify(validate.errors));
  }
});

test("schema.json rejects non-boolean validateArguments", async () => {
  const validate = await loadValidator();
  assert.equal(validate({ servers, validateArguments: "no" }), false);
  assert.equal(
    validate({ servers: { records: { command: "records", validateArguments: "no" } } }),
    false
  );
});

test("schema.json still rejects directTools together with metaOnly", async () => {
  const validate = await loadValidator();
  assert.equal(validate({ servers, directTools: true, metaOnly: true }), false);
  assert.equal(validate({ servers, directTools: true }), true, JSON.stringify(validate.errors));
});
