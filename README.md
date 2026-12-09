# MemTown

MemTown is an **application** built on [ARK](https://github.com/mmdonohue/ark). It will become an API-first catalog of ARK artifacts that their owners deliberately publish.

MemTown is not part of ARK. It uses ARK as a library, the way any other app would. It doesn't need ZuZu (moxilabs.ai) or Seravanna. It runs on your machine, offline, with no accounts or cloud services.

This version is the local catalog, its command line, and publishing: you choose entries to share, and anyone can find, retrieve and verify exactly what you published. An MCP server and a hosted catalog come later (see [the plan](https://github.com/mmdonohue/ark/pull/63)).

## Quick start

Requires Node 18 or later and git (ARK is installed from GitHub).

```sh
git clone https://github.com/mmdonohue/memtown.git
cd memtown
npm install
npx memtown init
npx memtown catalog list
npx memtown show <id>
```

`memtown init` creates the catalog in `~/.memtown`, with one sample entry, and is safe to run again.

| Command | What it does |
|---|---|
| `memtown init` | Set up the local catalog, adding a sample entry if it's empty |
| `memtown catalog list` | List the catalog's entries |
| `memtown show <id>` | Show one entry, with its content hash |
| `memtown publish <id>` | Publish an entry. Unchanged content keeps its version; changed content adds the next one |
| `memtown withdraw <id>` | Take a published entry out of discovery |
| `memtown search <words...>` | Search what is published |
| `memtown get <id>` | Show a published entry, verified against its hash |
| `memtown lineage <id>` | List a published entry's versions and what each was derived from |

Options:
- `--json`: print machine-readable output. Errors come back as `{ "error": { "code", "status", "message" } }`.
- `--home <dir>`: use another catalog folder. The `MEMTOWN_HOME` environment variable does the same.
- `--publisher <name>` (publish): the name shown as the publisher. The default is `anonymous`.
- `--revision <n>` (get): a given revision instead of the latest.
- `--public` (search, get, lineage): see only what an anonymous visitor sees.
- `MEMTOWN_DEBUG=1`: show ARK's startup messages on stderr.

Exit codes: `0` success, `1` the command failed, `2` it was used wrongly.

## How it's built

```text
packages/cli       memtown command: who's calling, and output; no catalog logic
packages/mcp       memtown-mcp: stdio MCP server; read-only, as a visitor
packages/catalog   MemTown's actions, declared to ARK and run through its dispatch
        |
        v
ARK (dependency)   bootstrap, governed dispatch, capabilities, artifacts, ledger
        |
        v
~/.memtown/catalog.sqlite
```

- **One implementation.** Every operation is a MemTown action (`memtown.init`, `memtown.list`, `memtown.show`, `memtown.publish`, `memtown.withdraw`, `memtown.search`, `memtown.get`, `memtown.lineage`) declared to ARK at bootstrap. Each call goes through ARK's dispatch: the caller's capability is checked, and the call leaves a ledger entry. The CLI and the MCP server only format results. The planned HTTP API will call the same actions.
- **ARK's storage, not a copy of it.** The catalog is an Ark (ARK's container artifact) marked as MemTown's, and its entries are the artifacts it contains. MemTown has no store or ledger of its own.
- **Who's calling.** The CLI treats the person running it as the owner of their local catalog. That identity comes from the CLI, never from the command's arguments. `--public` can only lower it, to an anonymous visitor. Setting up, reading and publishing from the catalog require the owner.
- **The catalog's boundary.** `show` and `list` only return the catalog's own entries. Other artifacts in the same ARK database stay hidden, even by id.

## MCP server

`memtown-mcp` lets an MCP client (Claude Code, Copilot, or any stdio MCP client) find and read what your catalog has published. Add it to Claude Code with:

```sh
claude mcp add memtown -- node /path/to/memtown/packages/mcp/bin/memtown-mcp.js
```

Other clients use the same command, `node …/memtown-mcp.js`, over stdio. Add `--home <dir>` to point it at another catalog.

| Tool | Same as |
|---|---|
| `memtown_search { query }` | `memtown search <words...> --public` |
| `memtown_get { id, revision? }` | `memtown get <id> [--revision n] --public` |
| `memtown_lineage { id }` | `memtown lineage <id> --public` |

- **Read-only.** The client is always an anonymous visitor. It sees only what you've published, and connecting gives it no authority. There's no tool to publish, withdraw, or read your private catalog: those stay with your own `memtown` command.
- **Typed answers.** Each tool declares its input and output schemas. A result comes back as `structuredContent`, with the same JSON as text. Errors come back as `{ "error": { "code", "status", "message" } }` with `isError: true`.
- **Same code path as the CLI.** Each tool runs the same MemTown action through ARK's dispatch, so it's capability-checked and leaves a ledger entry.

## Publishing

Everything in the catalog is private until you publish it, one entry at a time.

- **What is shared:** an entry's type, title, summary and body, copied into a new *version* when you publish. Its media, relations and metadata stay private, and so does the entry itself.
- **Versions don't change.** Publishing again with the same content returns the current version. Publishing after an edit adds the next revision, and earlier revisions stay retrievable with `get --revision`.
- **Integrity:** each version stores a SHA-256 of what it shares. `get` recomputes it and refuses a version that no longer matches. `lineage` marks it as not verifying.
- **Lineage:** each version records the revision it superseded. If the entry is `derived_from` other entries (an ARK relation) that are published, it records their listing and the revision it was derived from. Unpublished sources are left out, not named.
- **Evidence:** each version records the ARK ledger entry of the `memtown publish` call that made it, so the owner can audit who published it and when.
- **Withdrawing** takes the entry and its versions out of discovery. It can't recall copies that someone already retrieved.

Publishing and withdrawing need the catalog's owner. Search, get and lineage are open to anyone, and ARK's visibility rules limit them to what is published.

## ARK version

`packages/catalog` pins ARK to a commit on GitHub (`git+https://github.com/mmdonohue/ark.git#<sha>`), because ARK doesn't publish to npm or tag releases yet. To move to a newer ARK, change the SHA, run `npm install`, and run the tests. To develop against a local ARK checkout, run `npm install ../ark -w @memtown/catalog`, and don't commit that change.

## Tests

```sh
npm test
```

The tests run the `memtown` command and the catalog package in separate processes. Each uses a fresh catalog folder and an environment with no credentials. They cover:
- set-up that is safe to repeat;
- the owner-only capabilities;
- publishing: what a visitor can and can't retrieve, immutable versions, integrity checks, lineage, withdrawal, and malformed input;
- the MCP server: the same answers as the CLI, through ARK's ledger; no publishing or private reads; malformed messages and arguments;
- ARK's ledger entries;
- the catalog's boundary within the ARK database;
- the CLI's output and errors.
