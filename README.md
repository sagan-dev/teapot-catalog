# teapot-catalog

OpenAPI descriptions that [APIs.guru](https://apis.guru) does not have, in the same
`list.json` format. [Teapot](https://github.com/sagan-dev/teapot) looks hosts up here after
APIs.guru; any other tool that reads the APIs.guru list can use it too.

**List:** https://raw.githubusercontent.com/sagan-dev/teapot-catalog/main/v2/list.json

| Key | API | Spec |
| --- | --- | --- |
| `cidaas.com` (also `cidaas.de`, `cidaas.eu`) | cidaas, merged from the per-service files on [docs.cidaas.com](https://docs.cidaas.com) | [JSON](v2/specs/cidaas.com/latest/openapi.json), [YAML](v2/specs/cidaas.com/latest/openapi.yaml) |

## Layout

```
apis/<key>/recipe.yaml                  where the spec comes from, how it is merged, metadata
scripts/build.mjs                       recipes → specs + list (Node 20+, one dependency: yaml)
v2/list.json                            the APIs.guru-format list (built)
v2/specs/<key>/<version>/openapi.json   the full specs (built), also openapi.yaml
```

The built files live on `main` next to the recipes, so the repo itself is the source and
the list URL is a plain raw GitHub URL. A GitHub Action (`.github/workflows/build.yml`)
rebuilds on every push and weekly (Mondays), and commits `v2/` only when something changed; `updated`
in the list moves only when a spec's content does. One branch keeps recipes and output
reviewable in the same commit and needs no orphan-branch bookkeeping.

## Adding an API

1. Create `apis/<provider-domain>/recipe.yaml` (use the domain the API's docs or servers
   live on, as APIs.guru does; `<domain>:<service>` for one of several APIs of a provider):

   ```yaml
   key: example.com              # list.json key; defaults to the directory name
   aliases: [example.io]         # optional: more keys for the same spec (other API domains)
   version: "1.0"                # list.json version key
   homepage: https://example.com
   categories: [developer_tools] # optional, as x-apisguru-categories
   info:                         # the merged spec's info: title, description, contact,
     title: Example API          #   license (if known), x-logo: {url: …}
   externalDocs: {url: https://docs.example.com}
   notice: >-                    # optional: appended to info.description
     Where this comes from and on what terms.
   servers:                      # optional: else the first source's servers
     - url: https://api.example.com
   replace:                      # optional: regex replacements in every string of the output
     - {pattern: 'sk_live_[0-9a-zA-Z]+', with: sk_live_xxx}
   sources:
     base: https://docs.example.com/specs/   # relative file URLs are resolved against it
     files:
       - users.yaml
       - orders.yaml
       - {url: billing/v2.yaml, id: billing}  # id: the prefix for its clashing components
   ```

   One source file is fine too: the build then just bundles it.
2. `npm ci && npm run build` (or `node scripts/build.mjs example.com` for one recipe).
3. Commit the recipe; the output may be committed too or left to the Action.

### What the build does

- Fetches every source (YAML or JSON) and bundles it: `$ref`s into other files are fetched
  and moved into `components`. A referenced file that is missing (404) becomes an empty
  schema with a warning.
- Merges the sources in order: paths and operations are combined; for the same path and
  method the first file wins (warning). Components with the same name and the same content
  are shared; different content gets the file's id as a prefix (`users_ErrorResponse`), refs
  and security requirements included. A file's top-level `security` is copied to its
  operations, servers that differ from the merged spec's become path-level `servers`,
  untagged operations get the file's title as tag, and `x-tagGroups` groups tags by file.
- Writes `info` from the recipe plus `x-providerName`, `x-apisguru-categories` and `x-origin`
  (the source URLs), checks that every local `$ref` resolves and every `operationId` is
  unique, then writes the spec and the list entry (`added`, `updated`, `preferred`,
  `swaggerUrl`, `swaggerYamlUrl`, `openapiVer`, `info`).

`CATALOG_BASE_URL` sets the prefix of the spec URLs in the list (default: raw GitHub `main`).

## Content and licenses

The code is under the Apache License 2.0. The specs belong to the API providers and keep
their own terms (see each spec's `info.license` and the recipe's notes).

**cidaas:** the specs under `v2/specs/cidaas.com/` are cidaas's documentation (Widas ID
GmbH), merged from the files published on docs.cidaas.com. The docs carry no license
statement; a few files name a "Proprietary License" with cidaas's terms of use. They are
redistributed here for convenience only and will be removed on request: open an issue.

Providers who want an API removed or changed: please open an issue.
