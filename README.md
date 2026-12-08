# agent-dev

agent-dev turns board items into reviewed pull requests, unattended. It reads
your Azure DevOps board, claims a ready item, and starts a Claude Code worker
for it in a herdr pane. The worker builds the change, commits it and opens a
pull request. It then fixes review comments, including GitHub Copilot's, until
the pull request merges.

- **A merge gate.** A pull request merges only after Copilot has
  reviewed its latest commit and at least one person has approved it.
  agent-dev's own review never counts as the person.
- **An optional promoting agent.** When a seat is free and nothing is ready,
  it moves one not-ready item to ready, then starts its worker straight away.

> **Status:** steps 1 to 9 of 10 are built and tested. Step 10, one real item
> from start to finish, has not been run yet.

## What each machine needs

| Tool | Why | Install |
|---|---|---|
| Bun 1.3 or later, as `bun.exe` on PATH | agent-dev runs on it, and so do the guard-rail hooks. herdr starts it by name, which on Windows finds only an `.exe`, so npm's `bun.cmd` wrapper is not enough | `winget install Oven-sh.Bun` |
| git | worktrees and branches | |
| gh | pull requests, reviews, merges | then `gh auth login` |
| az | the Azure DevOps board | then `az login` |
| herdr | the panes workers run in | |
| claude | Claude Code runs every worker | |

Then install the plugin and restart herdr once:

```bash
herdr plugin install crohit92/agent-dev
```

Installing runs `bun install --production`. After that, `setup` runs by itself
each time the herdr server starts. It does three things, and repeating them is
safe:

- runs `doctor` to check the tools above;
- links `~/.claude/skills/agent-dev` to the `mod/` folder, so the `/agent-dev`
  command is in every Claude Code session;
- writes a starter `user.toml` in the herdr config folder when there is none,
  and records where agent-dev keeps its state.

herdr runs setup when its server starts, not when a plugin is installed, so
restart herdr once after installing. Then restart any open Claude Code session
for `/agent-dev` to appear.

**Working from a local checkout** (`herdr plugin link`) runs neither step, so
run them yourself in this folder:

```bash
bun install
herdr plugin action invoke setup --plugin agent-dev
```

Run setup through herdr rather than as `bun src/cli.ts setup`: only herdr can
tell agent-dev where its state folder is. Run directly, `/agent-dev` shows an
error that `state-dir.txt` is missing until herdr has run setup once.

To verify it worked:

```bash
ls ~/.claude/skills/agent-dev          # should be a symlink to this folder's mod/
herdr plugin config-dir agent-dev      # prints the config folder
ls "$(herdr plugin config-dir agent-dev)/user.toml"   # should exist
```

`doctor` names anything still missing. Each worker runs behind hooks that are
Bun commands, and Claude Code lets a tool call through when a hook cannot
start. So agent-dev runs `doctor` before it starts any worker, and refuses to
start one on a machine that fails it. Setup's output, including what `doctor`
found, is in `herdr plugin log list --plugin agent-dev`.

## Two config files

Every setting lives in exactly one of two files. If a file sets a key that
belongs to the other one, agent-dev stops with an error that names the key.
That way a person can't switch off a project's gates, and a project can't
choose a person's seat count.

| File | Where | Holds |
|---|---|---|
| `user.toml` (personal) | the folder `herdr plugin config-dir agent-dev` prints | your repos and paths, seats, loop timing, ports, the board you read and its tag, the review repo, and whether the promoting agent runs for you |
| `.agent-dev.toml` (project) | the root of each target project, committed | work item types and their states, how the next item is chosen, review criteria, merge rules, gates, claim and close commands |

### Set up your personal file

Copy [`examples/user.example.toml`](examples/user.example.toml) to the
config folder as `user.toml`, then replace the example repo with yours.

### Add a project file to each target project

agent-dev reads a project's rules from `.agent-dev.toml` at the project's root.
Copy [`examples/project.example.toml`](examples/project.example.toml) there,
match the states and field names to the project's board, and commit it.

**The merge gate** holds every pull request until Copilot has reviewed its
latest commit and a person has approved it. Set `require_copilot = false` for
a project without Copilot review. After `copilot_wait_minutes` (30) with no
Copilot review, the dashboard asks a person what to do.

A project with no `.agent-dev.toml` loads, but it lists no work item types, so
nothing is worked. `doctor` warns about it.

**agent-dev needs no script of the project's.** A board that refuses a move
until some fields are filled gets them from the project file: `fill_if_empty`
on the claim (only where a person left a field empty), `set` and
`set_if_tests` on the close, with `{pr}`, `{dev_lines}` and `{test_lines}`
worked out from the merged PR, counted by `[close] test_files`. A PR that
closes unmerged moves its item to `removed`. `init` writes the project file,
the review criteria file it names, and keeps `.agent-dev/` and `.worktrees/`
out of git; `check-board` then tells you which fields the board still wants.

**Work item types are a list.** Each `[[types]]` entry names one board type
and its stages: `not_ready`, `ready`, `claimed`, `done` and `removed`. A type
that isn't listed is never worked. To add a type, add an entry.

**The promoting agent** is switched on per person (`[repo.pick] agent = true`
in `user.toml`, which `init --pick-agent` writes for a new repo). How it chooses is set per project (`[pick]` in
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

## Use it from Claude Code

Setup links the `/agent-dev` command into Claude Code. In a
session in the project's checkout, inside a herdr pane:

| Command | Does |
|---|---|
| `/agent-dev init --ado-org URL --ado-project NAME [--ado-tag TAG] [--pick-agent]` | adds this checkout to your user.toml, and writes a starter `.agent-dev.toml` if the project has none; `--pick-agent` switches the promoting agent on for it |
| `/agent-dev start` | new workers open in this herdr workspace; runs `work` now and every `loop_minutes` |
| `/agent-dev stop` | stops this session's timer; a freed seat still starts `work` |
| `/agent-dev` | opens the dashboard: one block per worker, the merge gate's wait, decisions with an answer box, the report |
| `/agent-dev decisions` | asks each pending decision in turn, oldest first |
| `/agent-dev pause [reason]` / `resume` | no new claims or reviews; work in flight still finishes |
| `/agent-dev seats [work N] [review N]` / `seats reset` | change the seats until reset |

## Commands

| Command | Does |
|---|---|
| `doctor` | checks the tools, the Bun version and both config files |
| `config [--repo ID]` | prints both files merged, as JSON |
| `queue [--repo ID]` | lists what can start now and what waits on a person; reads the board, changes nothing |
| `merge-check REPO PR` | one pull request's merge gate state, as JSON |
| `work --repo ID` | one run: sweep, drive every PR, merge what the gate allows, start reviews, top up items, promote one when on |
| `status`, `board` | the report; the dashboard's JSON |
| `sweep [--force]` | clear finished slots; `--force` hands back every lost one |
| `check-board [--repo ID] [--item ID]` | asks the board, writing nothing, whether a claim and a close would be accepted, and names any field it still wants |
| `reconcile [--apply]` | recover slots whose pane is gone, only where nothing can be lost |
| `decisions`, `answer REPO ID TEXT` | list what waits on a person; answer one |
| `pause`, `resume`, `seats`, `start`, `release N` | as in the table above; `release` drops a row by hand |
| `setup`, `init` | herdr runs setup each time its server starts; init once per repo |
| `hook EVENT`, `reap` | run by Claude Code and herdr, not by people |

Each is `bun src/cli.ts <command>`. Exit codes: `0` done, `1` nothing to do or
a check failed, `2` agent-dev itself failed.

## Develop

```bash
bun run test        # every test; no network (real git, so a few minutes on Windows)
bun run test:mod    # the /agent-dev dashboard's tests
bun run typecheck   # tsc --noEmit
```
