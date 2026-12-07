# agent-dev

agent-dev turns board items into reviewed pull requests, unattended. It reads
your Azure DevOps board, claims a ready item, and starts a Claude Code worker
for it in a herdr pane. The worker builds the change, commits it and opens a
pull request. It then fixes review comments, including GitHub Copilot's, until
the pull request merges.

It is a port of the herdr-swarm plugin to Bun and TypeScript. It keeps every
herdr-swarm behaviour except two:

- **A stricter merge gate.** A pull request merges only after Copilot has
  reviewed its latest commit and at least one person has approved it.
  agent-dev's own review never counts as the person.
- **An optional promoting agent.** When a seat is free and nothing is ready,
  it moves one not-ready item to ready, then starts its worker straight away.

> **Status:** steps 1 and 2 of 10 are built: the config, the program runner,
> `doctor`, the slot table and its cross-process lock. agent-dev does not
> claim or work items yet.

## What each machine needs

| Tool | Why | Install |
|---|---|---|
| Bun 1.3 or later | agent-dev runs on it, and so do the guard-rail hooks | `winget install Oven-sh.Bun` |
| git | worktrees and branches | |
| gh | pull requests, reviews, merges | then `gh auth login` |
| az | the Azure DevOps board | then `az login` |
| herdr | the panes workers run in | |
| claude | Claude Code runs every worker | |

Then, in this folder:

```bash
bun install
bun src/cli.ts doctor
```

`doctor` names anything missing. Each worker runs behind hooks that are Bun
commands, and Claude Code lets a tool call through when a hook cannot start.
So agent-dev runs `doctor` before it starts any worker, and refuses to start
one on a machine that fails it.

## Two config files

Every setting lives in exactly one of two files. If a file sets a key that
belongs to the other one, agent-dev stops with an error that names the key.
That way a person can't switch off a project's gates, and a project can't
choose a person's seat count.

| File | Where | Holds |
|---|---|---|
| `harness.toml` (personal) | the folder `herdr plugin config-dir agent-dev` prints | your repos and paths, seats, loop timing, ports, the board you read and its tag, the review repo, and whether the promoting agent runs for you |
| `.agent-dev.toml` (project) | the root of each target project, committed | work item types and their states, how the next item is chosen, review criteria, merge rules, gates, claim and close commands |

### Set up your personal file

Copy [`examples/harness.example.toml`](examples/harness.example.toml) to the
config folder as `harness.toml`, then replace the example repo with yours.

### Add a project file to each target project

agent-dev reads a project's rules from `.agent-dev.toml` at the project's root.
Copy [`examples/project.example.toml`](examples/project.example.toml) there,
match the states and field names to the project's board, and commit it.
agent-dev never reads herdr-swarm's `.harness.toml`, so the two tools can be
installed side by side. Don't run both on the same repo at once, though: both
would claim from the same board.

**The merge gate** holds every pull request until Copilot has reviewed its
latest commit and a person has approved it. Set `require_copilot = false` for
a project without Copilot review. After `copilot_wait_minutes` (30) with no
Copilot review, the dashboard asks a person what to do.

A project with no `.agent-dev.toml` loads, but it lists no work item types, so
nothing is worked. `doctor` warns about it.

**Work item types are a list.** Each `[[types]]` entry names one board type
and its stages: `not_ready`, `ready`, `claimed`, `done` and `removed`. A type
that isn't listed is never worked. To add a type, add an entry.

**The promoting agent** is switched on per person (`[repo.pick] agent = true`
in `harness.toml`). How it chooses is set per project (`[pick]` in
`.agent-dev.toml`), so everyone on a project gets the same order:

1. Earliest release date, when `release_date_first` is on. Items with no date go last.
2. Lowest value of `priority_field`. Items with no value go last.
3. Most items it directly unblocks.
4. Lowest id.

An item can be promoted only when all of these are true:

- it is in its type's `not_ready` stage;
- it has the `ready_tag` and none of the `hold_tags`;
- it has your board tag;
- it is assigned as `assignee` says;
- every item it depends on is in its type's `done` stage.

## Commands

| Command | Does |
|---|---|
| `bun src/cli.ts doctor` | checks the tools, the Bun version and both config files |
| `bun src/cli.ts config [--repo ID]` | prints both files merged, as JSON |
| `bun src/cli.ts merge-check REPO PR` | one pull request's merge gate state, as JSON |
| `bun src/cli.ts queue [--repo ID]` | lists what can start now and what waits on a person; reads the board, changes nothing |

Exit codes: `0` done, `1` nothing to do or a check failed, `2` agent-dev
itself failed.

## Develop

```bash
bun test            # every test; no network
bun run typecheck   # tsc --noEmit
```
