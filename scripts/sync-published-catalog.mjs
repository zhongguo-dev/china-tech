import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";

export const CATALOG_SOURCE = "https://www.zhongguo.dev/directory";
export const PUBLIC_CATALOG_FEED = "https://www.zhongguo.dev/api/catalog/public-export";
const origin = new URL(CATALOG_SOURCE).origin;
const maxBytes = 4_000_000;
const profileConcurrency = 3;
const prefixes = new Map([
  ["project", "projects"],
  ["ai_model", "ai"],
  ["company", "companies"],
  ["product", "directory"],
  ["organization", "directory"],
  ["person", "directory"],
]);
const catalogKeys = [
  "type", "name", "description", "path", "website", "repository", "documentation",
  "topics", "name_zh", "description_zh",
];
const originalLinks = ["website", "repository", "documentation"];
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const text = (value) => typeof value === "string" && value.trim().length > 0;
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function validateOfficialUrl(value) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\s<>\\]/.test(value))
    throw new Error("Invalid official catalog resource URL.");
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (url.username || url.password || !host.includes(".") ||
      isIP(host) || /\.(localhost|local|test|invalid|example|internal|lan|onion)$/i.test(host) ||
      [...url.searchParams.keys()].some((key) =>
        /(?:token|password|secret|signature|api[-_]?key|access[-_]?key|credential)/i.test(key)))
    throw new Error("Invalid official catalog resource URL.");
  return value;
}

export function normalizeCatalogEntries(entries, topicSlugs) {
  if (!Array.isArray(entries) || !entries.length)
    throw new Error("Published catalog is empty or missing.");
  const seen = new Set();
  return entries.map((entry) => {
    if (!exactKeys(entry, catalogKeys))
      throw new Error("Unrecognized published catalog entry fields.");
    const prefix = prefixes.get(entry.type);
    const [, group, identity, extra] = typeof entry.path === "string" ? entry.path.split("/") : [];
    if (!prefix || prefix !== group || !slug.test(identity ?? "") || extra !== undefined ||
        entry.path !== "/" + prefix + "/" + identity ||
        !text(entry.name) || !text(entry.description) || !text(entry.description_zh) ||
        (entry.name_zh !== null && !text(entry.name_zh)))
      throw new Error("Invalid canonical catalog identity or missing bilingual content.");
    if (seen.has(entry.path)) throw new Error("Duplicate canonical catalog identity.");
    seen.add(entry.path);
    if (!Array.isArray(entry.topics) || new Set(entry.topics).size !== entry.topics.length ||
        entry.topics.some((topic) => !topicSlugs.has(topic)))
      throw new Error("Invalid published catalog topic assignment.");
    if (!originalLinks.some((key) => entry[key] !== null))
      throw new Error("Missing official catalog resource.");
    for (const key of originalLinks) {
      if (entry[key] !== null) validateOfficialUrl(entry[key]);
    }
    const canonical = Object.fromEntries(catalogKeys.map((key) => [key, entry[key]]));
    canonical.topics = [...entry.topics].sort();
    return canonical;
  }).sort((a, b) => compare(a.name.toLowerCase(), b.name.toLowerCase()) || compare(a.path, b.path));
}

export function validateCatalogSnapshot(snapshot, topicSlugs) {
  if (!exactKeys(snapshot, ["schema_version", "source", "refreshed_on", "entries"]) ||
      snapshot.schema_version !== 2 || snapshot.source !== CATALOG_SOURCE ||
      typeof snapshot.refreshed_on !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(snapshot.refreshed_on) ||
      !Number.isFinite(Date.parse(snapshot.refreshed_on)) ||
      new Date(snapshot.refreshed_on).toISOString().slice(0, 10) !== snapshot.refreshed_on)
    throw new Error("Unrecognized published catalog snapshot.");
  return normalizeCatalogEntries(snapshot.entries, topicSlugs);
}

function validateCatalogFeed(feed, topicSlugs) {
  if (!exactKeys(feed, ["schema_version", "source", "counts", "entries"]) ||
      feed.schema_version !== 2 || feed.source !== CATALOG_SOURCE ||
      !exactKeys(feed.counts, ["total", ...prefixes.keys()]))
    throw new Error("Unrecognized published catalog export.");
  const entries = normalizeCatalogEntries(feed.entries, topicSlugs);
  const counts = Object.fromEntries([...prefixes.keys()].map((type) => [type, 0]));
  for (const entry of entries) counts[entry.type]++;
  if (feed.counts.total !== entries.length ||
      Object.entries(counts).some(([type, count]) => count !== feed.counts[type]))
    throw new Error("Published catalog counts do not match its entries.");
  return entries;
}

export async function synchronizeCatalog(previous, feed, { topicSlugs, date, proposal, verifyProfile }) {
  const current = validateCatalogSnapshot(previous, topicSlugs);
  const entries = validateCatalogFeed(feed, topicSlugs);
  const typesByPath = new Map(entries.map((entry) => [entry.path, entry.type]));
  const removed = current.filter((entry) => typesByPath.get(entry.path) !== entry.type);
  if (removed.length)
    throw new Error("Published catalog identities disappeared or changed type: " +
      removed.map((entry) => entry.path).join(", "));
  if (current.some((entry) => entry.topics.length) && !entries.some((entry) => entry.topics.length))
    throw new Error("All published catalog topic assignments disappeared.");
  const content = JSON.stringify(entries);
  if (JSON.stringify(current) === content) return previous;

  const proposedEntries = proposal ? validateCatalogSnapshot(proposal, topicSlugs) : null;
  const refreshedOn = JSON.stringify(proposedEntries) === content ? proposal.refreshed_on : date;
  const oldPaths = new Set(current.map((entry) => entry.path));
  const newPaths = entries.filter((entry) => !oldPaths.has(entry.path))
    .flatMap(({ path }) => [path, "/zh" + path]);
  for (let start = 0; start < newPaths.length; start += profileConcurrency) {
    await Promise.all(newPaths.slice(start, start + profileConcurrency).map(verifyProfile));
  }
  const snapshot = { schema_version: 2, source: CATALOG_SOURCE, refreshed_on: refreshedOn, entries };
  validateCatalogSnapshot(snapshot, topicSlugs);
  return snapshot;
}

export async function readCatalogFeed(fetcher = fetch) {
  const response = await fetcher(PUBLIC_CATALOG_FEED, {
    redirect: "error",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok || !response.headers.get("content-type")?.includes("application/json") || !response.body)
    throw new Error("Published catalog export unavailable.");
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new Error("Published catalog export exceeded its size limit.");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function verifyCanonicalProfile(path) {
  const url = origin + path;
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(20000) });
  await response.body?.cancel();
  if (!response.ok || response.url !== url)
    throw new Error("Published catalog profile is unavailable at " + path);
}

async function main() {
  const file = "data/catalog.json";
  const previous = JSON.parse(await readFile(file, "utf8"));
  const taxonomy = JSON.parse(await readFile("data/taxonomy.json", "utf8"));
  const proposalFile = process.env.CATALOG_PROPOSAL;
  const proposal = proposalFile && JSON.parse(await readFile(proposalFile, "utf8"));
  const feed = await readCatalogFeed();
  const updated = await synchronizeCatalog(previous, feed, {
    topicSlugs: new Set(taxonomy.areas.flatMap((area) => area.topics.map((topic) => topic.slug))),
    date: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date()),
    proposal,
    verifyProfile: verifyCanonicalProfile,
  });
  if (updated === previous) {
    console.log("Published catalog is already current.");
    return;
  }
  const pending = file + "." + process.pid + ".tmp";
  await writeFile(pending, JSON.stringify(updated, null, 2) + "\n", { flag: "wx" });
  try {
    await rename(pending, file);
  } finally {
    await rm(pending, { force: true });
  }
  console.log("Synchronized " + updated.entries.length + " published catalog profiles.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error("Catalog synchronization stopped: " + error.message);
    process.exitCode = 1;
  });
}
