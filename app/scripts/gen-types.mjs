// Regenerates src/types.gen.ts from crates/codex-live-types/schema.json (the server's wire types).
import { compileFromFile } from "json-schema-to-typescript";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const schema = fileURLToPath(new URL("../../crates/codex-live-types/schema.json", import.meta.url));
const out = fileURLToPath(new URL("../src/types.gen.ts", import.meta.url));

const ts = await compileFromFile(schema, {
  bannerComment:
    "/* Generated from crates/codex-live-types/schema.json by `npm run gen:types`. Do not edit. */",
  additionalProperties: false,
  unreachableDefinitions: true,
  style: { singleQuote: false },
});
writeFileSync(out, ts);
