#!/usr/bin/env node
// Builds v2/specs/<key>/<version>/openapi.{json,yaml} and v2/list.json (the APIs.guru format)
// from apis/*/recipe.yaml.
//
//   node scripts/build.mjs            build everything
//   node scripts/build.mjs cidaas.com build one recipe (the list keeps the others)
//
// CATALOG_BASE_URL is the URL the repo's files are served from (default: raw GitHub, main).

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseURL = (process.env.CATALOG_BASE_URL ?? 'https://raw.githubusercontent.com/sagan-dev/teapot-catalog/main/').replace(/\/?$/, '/');
const now = new Date().toISOString();
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace', 'query'];

const warn = (msg) => console.warn(`  warning: ${msg}`);
const clone = (o) => structuredClone(o);
const isObject = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);

/** Key-order-insensitive deep equality. */
function equal(a, b) {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => equal(x, b[i]));
  if (!isObject(a) || !isObject(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]));
}

// ---------------------------------------------------------------- fetching

const documents = new Map();
async function load(url) {
  if (!documents.has(url)) {
    documents.set(url, (async () => {
      const res = await fetch(url, { headers: { 'User-Agent': 'teapot-catalog-build' } });
      if (!res.ok) throw Object.assign(new Error(`${url}: HTTP ${res.status}`), { missing: res.status === 404 });
      return YAML.parse(await res.text(), { maxAliasCount: -1 });
    })());
  }
  return documents.get(url);
}

function pointer(doc, ptr) {
  let node = doc;
  for (const raw of ptr.split('/').slice(1)) {
    const key = decodeURIComponent(raw).replaceAll('~1', '/').replaceAll('~0', '~');
    if (node == null || !(key in Object(node))) throw new Error(`unresolved pointer #${ptr}`);
    node = node[key];
  }
  return node;
}

// ---------------------------------------------------------------- bundling

/** What a `$ref` found at `trail` (the keys leading to it) points to. */
function componentKind(trail, inSchema) {
  if (inSchema) return 'schemas';
  const last = trail.at(-1), prev = trail.at(-2);
  if (trail.at(-3) === 'components') return prev;
  if (last === 'requestBody') return 'requestBodies';
  return { responses: 'responses', parameters: 'parameters', headers: 'headers', examples: 'examples',
           links: 'links', callbacks: 'callbacks' }[prev] ?? 'schemas';
}

const entersSchema = (trail, key) => key === 'schema' || (trail.at(-1) === 'schemas' && trail.at(-2) === 'components');

/**
 * One self-contained document: every `$ref` into another file is fetched and moved into
 * `components` (named after the file or the pointer's last segment), so only local refs remain.
 */
async function bundle(mainURL) {
  const main = clone(await load(mainURL));
  const taken = {};
  for (const [kind, items] of Object.entries(main.components ?? {})) taken[kind] = new Set(Object.keys(items ?? {}));
  const hoisted = {};
  const targets = new Map();

  async function hoist(fileURL, ptr, kind) {
    const id = `${fileURL}#${ptr}`;
    if (targets.has(id)) return targets.get(id);
    const stem = (ptr ? ptr.split('/').at(-1) : path.posix.basename(new URL(fileURL).pathname).replace(/\.(ya?ml|json)$/, ''));
    const target = pointer(await load(fileURL), ptr);
    if (targets.has(id)) return targets.get(id);
    let name = stem.replace(/[^A-Za-z0-9._-]/g, '_') || 'Model';
    for (let i = 2; taken[kind]?.has(name); i++) name = `${stem}_${i}`;
    (taken[kind] ??= new Set()).add(name);
    targets.set(id, name);
    (hoisted[kind] ??= {})[name] = await rewrite(clone(target), fileURL, ['components', kind, name], kind === 'schemas');
    return name;
  }

  async function rewrite(node, fileURL, trail, inSchema) {
    if (Array.isArray(node)) {
      const out = [];
      for (const [i, v] of node.entries()) out.push(await rewrite(v, fileURL, [...trail, i], inSchema));
      return out;
    }
    if (!isObject(node)) return node;
    if (typeof node.$ref === 'string') {
      const target = new URL(node.$ref, fileURL);
      const ptr = decodeURIComponent(target.hash.replace(/^#/, ''));
      target.hash = '';
      if (target.href === mainURL) return { ...node, $ref: `#${ptr}` };
      const kind = componentKind(trail, inSchema);
      try {
        return { ...node, $ref: `#/components/${kind}/${await hoist(target.href, ptr, kind)}` };
      } catch (e) {
        if (!e.missing) throw e;
        // A file the docs point to but do not publish: say so in place of the ref.
        warn(`${fileURL} refers to ${node.$ref}, which is missing (${e.message}); left as an empty schema`);
        const { $ref, ...rest } = node;
        return { ...rest, description: rest.description ?? `Not published by the source (${$ref}).` };
      }
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = await rewrite(v, fileURL, [...trail, k], inSchema || entersSchema(trail, k));
    return out;
  }

  const doc = await rewrite(main, mainURL, [], false);
  for (const [kind, items] of Object.entries(hoisted)) Object.assign((doc.components ??= {})[kind] ??= {}, items);
  return doc;
}

// ---------------------------------------------------------------- merging

/** Replaces `#/components/<kind>/<name>` refs and security requirement names per `renames`. */
function applyRenames(node, renames) {
  if (Array.isArray(node)) return node.map((v) => applyRenames(v, renames));
  if (!isObject(node)) return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === '$ref' && typeof v === 'string') {
      const m = v.match(/^#\/components\/([^/]+)\/([^/]+)(.*)$/);
      out[k] = m && renames[m[1]]?.[m[2]] ? `#/components/${m[1]}/${renames[m[1]][m[2]]}${m[3]}` : v;
    } else if (k === 'security' && Array.isArray(v)) {
      out[k] = v.map((req) => Object.fromEntries(Object.entries(req).map(([s, scopes]) => [renames.securitySchemes?.[s] ?? s, scopes])));
    } else {
      out[k] = applyRenames(v, renames);
    }
  }
  return out;
}

function mergeSource(merged, doc, id) {
  const title = doc.info?.title ?? id;
  const prefix = id.replace(/[^A-Za-z0-9]+/g, '_');

  // Components that clash with an earlier file's (after this file's own renames) get a prefix.
  const renames = {};
  for (let changed = true; changed;) {
    changed = false;
    for (const [kind, items] of Object.entries(doc.components ?? {})) {
      for (const [name, value] of Object.entries(items ?? {})) {
        if (renames[kind]?.[name]) continue;
        const existing = merged.components[kind]?.[name];
        if (existing === undefined || equal(existing, applyRenames(value, renames))) continue;
        let renamed = `${prefix}_${name}`;
        for (let i = 2; merged.components[kind]?.[renamed] || items[renamed]; i++) renamed = `${prefix}_${name}_${i}`;
        (renames[kind] ??= {})[name] = renamed;
        changed = true;
      }
    }
  }
  doc = applyRenames(doc, renames);
  for (const [kind, items] of Object.entries(doc.components ?? {})) {
    const target = (merged.components[kind] ??= {});
    for (const [name, value] of Object.entries(items ?? {})) target[renames[kind]?.[name] ?? name] ??= value;
  }

  const ownServers = doc.servers && !equal(doc.servers, merged.servers) ? doc.servers : undefined;
  const tagNames = new Set((doc.tags ?? []).map((t) => t.name));
  for (const [route, item] of Object.entries(doc.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      if (doc.security && !op.security) op.security = clone(doc.security);
      if (!op.tags?.length) op.tags = [title];
      op.tags.forEach((t) => tagNames.add(t));
    }
    if (ownServers && !item.servers) item.servers = clone(ownServers);
    const into = merged.paths[route];
    if (!into) { merged.paths[route] = item; continue; }
    for (const [key, value] of Object.entries(item)) {
      if (into[key] === undefined) into[key] = value;
      else if (!equal(into[key], value)) warn(`${id}: ${key.toUpperCase()} ${route} is already described by an earlier file; kept that one`);
    }
  }
  for (const [name, hook] of Object.entries(doc.webhooks ?? {})) merged.webhooks[name] ??= hook;

  for (const tag of doc.tags ?? []) if (!merged.tags.some((t) => t.name === tag.name)) merged.tags.push(tag);
  for (const name of tagNames) if (!merged.tags.some((t) => t.name === name)) merged.tags.push({ name });
  if (tagNames.size) merged['x-tagGroups'].push({ name: title, tags: [...tagNames] });
}

const versionOrder = (v) => v.split('.').map(Number);
const newer = (a, b) => { const x = versionOrder(a), y = versionOrder(b); for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0); return false; };

async function build(recipe) {
  const files = recipe.sources.files.map((f) => (typeof f === 'string' ? { url: f } : f));
  const urls = files.map((f) => new URL(f.url, recipe.sources.base ?? undefined).href);
  const docs = await Promise.all(urls.map(bundle));

  let openapi = '3.0.0';
  for (const d of docs) if (d.openapi && newer(d.openapi, openapi)) openapi = d.openapi;

  const info = clone(recipe.info);
  if (recipe.notice) info.description = `${info.description?.trimEnd() ?? ''}\n\n${recipe.notice}`.trim();
  info.version ??= String(recipe.version);
  info['x-providerName'] = recipe.key;
  if (recipe.categories) info['x-apisguru-categories'] = recipe.categories;
  info['x-origin'] = docs.map((d, i) => ({ format: 'openapi', version: d.openapi, url: urls[i] }));

  const merged = { openapi, info, servers: recipe.servers ?? docs.find((d) => d.servers)?.servers ?? [],
                   tags: [], 'x-tagGroups': [], paths: {}, webhooks: {}, components: {} };
  if (recipe.externalDocs) merged.externalDocs = recipe.externalDocs;
  docs.forEach((d, i) => mergeSource(merged, d, files[i].id ?? path.posix.basename(urls[i]).replace(/\.(ya?ml|json)$/, '')));
  if (!Object.keys(merged.webhooks).length) delete merged.webhooks;
  // Components last, as usual.
  const { components, ...rest } = merged;
  const spec = replaceText({ ...rest, components }, recipe.replace ?? []);
  check(spec, recipe.key);
  return spec;
}

/** The recipe's `replace` rules ({pattern, with}) applied to every string value. */
function replaceText(node, rules) {
  if (!rules.length) return node;
  const compiled = rules.map((r) => [new RegExp(r.pattern, 'g'), r.with ?? '']);
  return (function walk(n) {
    if (typeof n === 'string') return compiled.reduce((s, [re, w]) => s.replace(re, w), n);
    if (Array.isArray(n)) return n.map(walk);
    if (!isObject(n)) return n;
    return Object.fromEntries(Object.entries(n).map(([k, v]) => [k, walk(v)]));
  })(node);
}

/** Every local ref resolves and every operationId is unique. */
function check(spec, key) {
  const problems = [];
  const ids = new Set();
  (function walk(node) {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isObject(node)) return;
    if (typeof node.$ref === 'string') {
      try { pointer(spec, node.$ref.replace(/^#/, '')); } catch { problems.push(`unresolved ${node.$ref}`); }
    }
    Object.values(node).forEach(walk);
  })(spec);
  for (const item of Object.values(spec.paths)) {
    for (const m of METHODS) {
      const id = item[m]?.operationId;
      if (id && ids.has(id)) problems.push(`duplicate operationId ${id}`);
      if (id) ids.add(id);
    }
  }
  if (problems.length) throw new Error(`${key}:\n  ${[...new Set(problems)].join('\n  ')}`);
}

// ---------------------------------------------------------------- output

async function writeIfChanged(file, text) {
  const old = existsSync(file) ? await readFile(file, 'utf8') : undefined;
  if (old === text) return false;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  return true;
}

async function main() {
  const only = process.argv[2];
  const listFile = path.join(root, 'v2/list.json');
  const old = existsSync(listFile) ? JSON.parse(await readFile(listFile, 'utf8')) : {};
  const list = {};

  const dirs = (await readdir(path.join(root, 'apis'), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  for (const dir of dirs) {
    const recipe = YAML.parse(await readFile(path.join(root, 'apis', dir, 'recipe.yaml'), 'utf8'));
    recipe.key ??= dir;
    recipe.version = String(recipe.version ?? '1.0');
    const rel = `v2/specs/${recipe.key.replace(':', '/')}/${recipe.version}`;
    const keys = [recipe.key, ...(recipe.aliases ?? [])];

    let changed;
    let info, openapiVer;
    if (only && only !== recipe.key) {
      for (const k of keys) if (old[k]) list[k] = old[k];
      continue;
    }
    console.log(`${recipe.key}`);
    const spec = await build(recipe);
    changed = await writeIfChanged(path.join(root, rel, 'openapi.json'), JSON.stringify(spec, null, 2) + '\n');
    changed = (await writeIfChanged(path.join(root, rel, 'openapi.yaml'), YAML.stringify(spec, { aliasDuplicateObjects: false, lineWidth: 0 }))) || changed;
    info = spec.info;
    openapiVer = spec.openapi;
    const ops = Object.values(spec.paths).reduce((n, item) => n + METHODS.filter((m) => item[m]).length, 0);
    console.log(`  ${ops} operations, ${Object.keys(spec.paths).length} paths${changed ? '' : ' (unchanged)'}`);

    for (const k of keys) {
      const prev = old[k]?.versions?.[recipe.version];
      list[k] = {
        added: old[k]?.added ?? now,
        preferred: recipe.version,
        versions: {
          [recipe.version]: {
            added: prev?.added ?? now,
            info,
            ...(recipe.externalDocs && { externalDocs: recipe.externalDocs }),
            updated: changed || !prev ? now : prev.updated,
            swaggerUrl: `${baseURL}${rel}/openapi.json`,
            swaggerYamlUrl: `${baseURL}${rel}/openapi.yaml`,
            openapiVer,
          },
        },
      };
    }
  }
  const sorted = Object.fromEntries(Object.keys(list).sort().map((k) => [k, list[k]]));
  const wrote = await writeIfChanged(listFile, JSON.stringify(sorted, null, 2) + '\n');
  console.log(`v2/list.json: ${Object.keys(sorted).length} entries${wrote ? '' : ' (unchanged)'}`);
}

main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
