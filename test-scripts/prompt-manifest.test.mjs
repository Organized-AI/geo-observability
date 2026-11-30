import assert from "node:assert/strict";
import { test } from "node:test";
import { templateOf, toManifest } from "../scripts/lib/prompt-manifest.mjs";

test("a manifest written here reads back as the same text", () => {
  const manifest = toManifest("Tasks:\n1. rate {own_brand}", ["own_brand"]);
  assert.equal(manifest.id.at(-1), "ChatPromptTemplate");
  assert.deepEqual(manifest.kwargs.input_variables, ["own_brand"]);
  assert.equal(templateOf(JSON.parse(JSON.stringify(manifest))), "Tasks:\n1. rate {own_brand}");
});

test("a prompt in another shape is refused with a plain reason", () => {
  assert.throws(() => templateOf({ kwargs: { messages: [] } }), /no messages/);
  assert.throws(() => templateOf({ kwargs: { messages: [{ kwargs: { prompt: { kwargs: { template: "  " } } } }] } }), /no text/);
  const mustache = toManifest("rate {{own_brand}}", ["own_brand"]);
  mustache.kwargs.messages[0].kwargs.prompt.kwargs.template_format = "mustache";
  assert.throws(() => templateOf(mustache), /f-string/);
});
