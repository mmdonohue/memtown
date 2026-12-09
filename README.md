# MemTown

MemTown is an **application** built on [ARK](https://github.com/mmdonohue/ark). It will become an API-first catalog of ARK artifacts that their owners deliberately publish.

MemTown is not part of ARK. It uses ARK as a library, the way any other app would. It doesn't need ZuZu (moxilabs.ai) or Seravanna. It runs on your machine, offline, with no accounts or cloud services.

This first version is the local catalog and its command line. Publishing, search, an MCP server and a hosted catalog come later (see [the plan](https://github.com/mmdonohue/ark/pull/63)).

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

Options:
- `--json`: print machine-readable output. Errors come back as `{ "error": { "code", "status", "message" } }`.
- `--home <dir>`: use another catalog folder. The `MEMTOWN_HOME` environment variable does the same.
- `MEMTOWN_DEBUG=1`: show ARK's startup messages on stderr.

Exit codes: `0` success, `1` the command failed, `2` it was used wrongly.

## How it's built

```text
packages/cli       memtown command: who's calling, and output; no catalog logic
packages/catalog   MemTown's actions, declared to ARK and run through its dispatch
        |
        v
ARK (dependency)   bootstrap, governed dispatch, capabilities, artifacts, ledger
        |
        v
~/.memtown/catalog.sqlite
```

- **One implementation.** Every operation is a MemTown action (`memtown.init`, `memtown.list`, `memtown.show`) declared to ARK at bootstrap. Each call goes through ARK's dispatch: the caller's capability is checked, and the call leaves a ledger entry. The CLI only formats results. The planned MCP server and HTTP API will call the same actions.
- **ARK's storage, not a copy of it.** The catalog is an Ark (ARK's container artifact) marked as MemTown's, and its entries are the artifacts it contains. MemTown has no store or ledger of its own.
- **Who's calling.** The CLI treats the person running it as the owner of their local catalog. That identity comes from the CLI, never from the command's arguments. Reading and setting up the catalog both require the owner.
- **The catalog's boundary.** `show` and `list` only return the catalog's own entries. Other artifacts in the same ARK database stay hidden, even by id.

## ARK version

`packages/catalog` pins ARK to a commit on GitHub (`git+https://github.com/mmdonohue/ark.git#<sha>`), because ARK doesn't publish to npm or tag releases yet. To move to a newer ARK, change the SHA, run `npm install`, and run the tests. To develop against a local ARK checkout, run `npm install ../ark -w @memtown/catalog`, and don't commit that change.

## Tests

```sh
npm test
```

The tests run the `memtown` command and the catalog package in separate processes. Each uses a fresh catalog folder and an environment with no credentials. They cover:
- set-up that is safe to repeat;
- the owner-only capabilities;
- ARK's ledger entries;
- the catalog's boundary within the ARK database;
- the CLI's output and errors.
