#!/usr/bin/env node
"use strict";

// The provider's model catalog (decision gpt-6-3-astra-floor-high). Codex
// 0.169.1 has no built-in metadata for some current models and falls back to
// generic settings. `-c model_catalog_json=<file>` gives it the provider's
// /models response instead, for every model the process runs, children
// included.
//
// usage: model-catalog.cjs <file> <parent-model> [child-model]
// Prints the file's sha256 when it is a catalog that lists the parent model.
// Prints nothing and warns when the file is not a catalog. Fails when a
// catalog does not list the parent model, so the parent never runs on fallback
// metadata. Warns when it does not list the child model.

const fs = require("node:fs");
const { createHash } = require("node:crypto");

/** The model slugs of a /models response, or null when it is not a catalog. */
function catalogSlugs(text) {
  let body;
  try { body = JSON.parse(text); } catch { return null; }
  const models = body?.models;
  if (!Array.isArray(models) || models.length === 0 || !models.every((entry) => typeof entry?.slug === "string")) return null;
  return new Set(models.map((entry) => entry.slug));
}

function main([file, parentModel, childModel]) {
  if (!file || !parentModel) throw new Error("usage: model-catalog.cjs <file> <parent-model> [child-model]");
  const bytes = fs.readFileSync(file);
  const slugs = catalogSlugs(bytes.toString("utf8"));
  if (!slugs) {
    process.stderr.write("warning: the provider's /models response is not a model catalog; Codex uses its built-in model metadata\n");
    return;
  }
  if (!slugs.has(parentModel)) {
    throw new Error(`the provider's model catalog does not list the parent model ${parentModel}; refusing to review on fallback model metadata`);
  }
  if (childModel && !slugs.has(childModel)) {
    process.stderr.write(`warning: the provider's model catalog does not list the child model ${childModel}; child threads run on fallback model metadata\n`);
  }
  process.stdout.write(`${createHash("sha256").update(bytes).digest("hex")}\n`);
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (error) { process.stderr.write(`error: ${error.message}\n`); process.exitCode = 1; }
}
