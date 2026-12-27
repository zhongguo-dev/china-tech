import assert from "node:assert/strict";
import test from "node:test";

import {
  CATALOG_SOURCE,
  readCatalogFeed,
  synchronizeCatalog,
  validateOfficialUrl,
} from "../scripts/sync-published-catalog.mjs";

const example = {
  type: "project",
  name: "Example",
  description: "A published example.",
  path: "/projects/example",
  website: "https://example.org/",
  repository: null,
  documentation: null,
  topics: ["example-topic"],
  name_zh: null,
  description_zh: "已发布的示例。",
};
const product = {
  ...example,
  type: "product",
  path: "/directory/another",
  name: "Another Example",
  topics: ["second-topic", "example-topic"],
};
const previous = {
  schema_version: 2,
  source: CATALOG_SOURCE,
  refreshed_on: "2026-12-01",
  entries: [example],
};
const feed = (entries) => ({
  schema_version: 2,
  source: CATALOG_SOURCE,
  counts: {
    total: entries.length,
    project: entries.filter((e) => e.type === "project").length,
    ai_model: 0,
    company: 0,
    product: entries.filter((e) => e.type === "product").length,
    organization: 0,
    person: entries.filter((e) => e.type === "person").length,
  },
  entries,
});
const settings = {
  topicSlugs: new Set(["example-topic", "second-topic"]),
  date: "2026-12-13",
  verifyProfile: async () => {},
};

test("a complete unchanged export preserves the previous snapshot and date", async () => {
  const reversedKeys = Object.fromEntries(Object.entries(example).reverse());
  const output = await synchronizeCatalog(previous, feed([reversedKeys]), settings);
  assert.strictEqual(output, previous);
});

test("new profiles require both canonical locales and produce stable output", async () => {
  const checked = [];
  const options = { ...settings, verifyProfile: async (path) => checked.push(path) };
  const output = await synchronizeCatalog(previous, feed([example, product]), options);
  assert.deepEqual(checked, ["/directory/another", "/zh/directory/another"]);
  assert.deepEqual(output.entries.map((e) => e.path), [product.path, example.path]);
  assert.deepEqual(output.entries[0].topics, ["example-topic", "second-topic"]);
  assert.equal(output.refreshed_on, settings.date);
  assert.deepEqual(
    await synchronizeCatalog(previous, feed([product, example]), {
      ...options,
      date: "2026-12-14",
      proposal: output,
    }),
    output,
  );
  assert.strictEqual(await synchronizeCatalog(output, feed([product, example]), settings), output);
  await assert.rejects(synchronizeCatalog(previous, feed([example, product]), {
    ...settings,
    verifyProfile: async (path) => {
      if (path.startsWith("/zh/")) throw new Error("Offline locale");
    },
  }), /Offline locale/);
});

test("bilingual edits and topic changes update existing identities", async () => {
  const edited = {
    ...example,
    name_zh: "示例名称",
    description_zh: "修订后的说明。",
    topics: ["second-topic"],
  };
  const output = await synchronizeCatalog(previous, feed([edited]), settings);
  assert.deepEqual(output.entries, [edited]);
});

test("a missing topic feed cannot clear every assignment even when profile counts match", async () => {
  const unassigned = { ...example, topics: [] };
  await assert.rejects(synchronizeCatalog(previous, feed([unassigned]), settings), /topic assignments disappeared/);
  const result = await synchronizeCatalog(previous, feed([unassigned, product]), settings);
  assert.deepEqual(result.entries.find((entry) => entry.path === example.path).topics, []);
});

test("incomplete, unrecognized, and destructive exports fail closed", async () => {
  await assert.rejects(synchronizeCatalog(previous, feed([]), settings), /empty/);
  await assert.rejects(synchronizeCatalog(previous, feed([product]), settings), /disappeared/);
  await assert.rejects(synchronizeCatalog(previous, feed([example, example]), settings), /Duplicate/);
  await assert.rejects(synchronizeCatalog(previous, { ...feed([example]), schema_version: 3 }, settings), /Unrecognized/);
  await assert.rejects(synchronizeCatalog(previous, {
    ...feed([example]),
    counts: { ...feed([example]).counts, total: 272 },
  }, settings), /counts/);
  for (const invalid of [
    { ...example, topics: ["unknown-topic"] },
    { ...example, description_zh: "" },
    { ...example, path: "/ai/example" },
    { ...example, surplus: "unexpected field" },
    { ...example, website: "https://example.org/?access_token=example" },
    { ...example, website: "http://0x7f000001/" },
    { ...example, website: "https://not-public.internal/" },
    { ...example, website: null },
  ]) {
    await assert.rejects(synchronizeCatalog(previous, feed([invalid]), settings));
  }
  const first = await synchronizeCatalog(previous, feed([example, product]), settings);
  await assert.rejects(
    synchronizeCatalog(first, feed([example, { ...product, type: "person" }]), settings),
    /changed type/,
  );
});

test("official resources require public web URLs without credentials", () => {
  assert.equal(validateOfficialUrl("http://example.org/docs?a=one#reference"), "http://example.org/docs?a=one#reference");
  for (const url of [
    "mailto:test@example.org", "https://user@example.org/", "https://[::1]/",
    "http://169.254.169.254/", "https://example.org/?X-Amz-Signature=secret",
    "https://example.org/?%61pi_key=secret", "https://example.org\\malformed",
  ]) assert.throws(() => validateOfficialUrl(url));
});

test("feed read handles transport, content type, and size failures", async () => {
  assert.deepEqual(await readCatalogFeed(async () => Response.json(feed([example]))), feed([example]));
  await assert.rejects(readCatalogFeed(async () => new Response("", { status: 503 })), /unavailable/);
  await assert.rejects(readCatalogFeed(async () => new Response("A website")), /unavailable/);
  await assert.rejects(readCatalogFeed(async () => new Response(
    " ".repeat(4_000_001), { headers: { "content-type": "application/json" } },
  )), /size limit/);
});
