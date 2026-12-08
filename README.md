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

## Install (once per machine)

These tools must be on the machine first. agent-dev installs none of them.

| Tool | Why | Install |
|---|---|---|
| Bun 1.3 or later | agent-dev and its worker hooks run on it. On Windows it must be `bun.exe` on PATH: npm's `bun.cmd` wrapper is not found | `winget install Oven-sh.Bun` |
| git | worktrees and branches | |
| gh | pull requests, reviews, merges | then `gh auth login` |
| az | the Azure DevOps board | then `az login` |
| herdr | the panes workers run in | |
| claude | Claude Code runs every worker | |

Then install the plugin. That is the whole setup:

```bash
herdr plugin install crohit92/agent-dev
```

Installing does the rest by itself:

- installs agent-dev's dependencies;
- links the `/agent-dev` command into Claude Code;
- writes a starter `user.toml`, your personal settings, in the folder that
  `herdr plugin config-dir agent-dev` prints;
- the first time you use `/agent-dev`, it records where herdr keeps agent-dev's
  state;
- each time the herdr server starts, setup runs again. It repeats nothing that
  is already done, follows the plugin to its new folder after
  `herdr plugin update`, and checks the tools above.

A Claude Code session that was already open before the install does not have
`/agent-dev` yet. Start a new one.

If a tool is missing or not signed in, the install still finishes. agent-dev
then refuses to start a worker until the tool is there. To see what is missing,
read setup's output with `herdr plugin log list --plugin agent-dev`.

**From a local checkout instead** (`herdr plugin link <folder>`): herdr does not
run install steps for a linked plugin, so run them once in that folder:

```bash
bun install
bun src/cli.ts setup
```

## Add a project (once per project)

Open Claude Code in the project's checkout, inside a herdr pane, and run:

```
/agent-dev init --ado-org https://dev.azure.com/ORG --ado-project "PROJECT" [--ado-tag TAG] [--pick-agent]
```

| Flag | Required | Means |
|---|---|---|
| `--ado-org` | yes | your Azure DevOps organization URL |
| `--ado-project` | yes | the Azure DevOps project whose board holds the work; quote a name with spaces |
| `--ado-tag` | no | only board items with this tag are this project's. Use it when several repos share one Azure DevOps project |
| `--pick-agent` | no | switch the promoting agent on for you, for this project |
| `--github OWNER/REPO` | only when `origin` is not a github.com URL | where the pull requests live |
| `--id ID` | no | the project's short name in agent-dev; defaults to the checkout's folder name |

init writes these files, and never overwrites one that is already there:

| File | What happens |
|---|---|
| `user.toml` | gets an entry for this project. Nothing in it needs changing |
| `.agent-dev.toml` at the project's root | a starter with the team's rules. **Change it to match your board, then commit it** (see below) |
| `.claude/review-criteria.md` | what reviewers check. Edit it, then commit it |
| `.git/info/exclude` | gets `.agent-dev/` and `/.worktrees/`, so git never shows agent-dev's folders |

When the project's `origin` already has a `.agent-dev.toml`, init writes none
and asks you to pull it: someone on the team has set the project up already.

Then check the board would accept agent-dev's moves, and start:

```
/agent-dev check-board      # asks the board, changing nothing; names any field it still wants
/agent-dev start            # works the board now and every loop_minutes
```

## The two config files

Every setting lives in exactly one of two files. If a file sets a key that
belongs to the other one, agent-dev stops with an error that names the key.
That way a person can't switch off a project's gates, and a project can't
choose a person's seat count.

| File | Where | Who | Holds |
|---|---|---|---|
| `user.toml` | the folder `herdr plugin config-dir agent-dev` prints | you | your projects and their paths, seats, timing, ports, which board you read |
| `.agent-dev.toml` | the root of each project, committed | the team | work item types and states, gates, review and merge rules, how the next item is chosen |

In the tables below, **Must change** means agent-dev will do the wrong thing
until you set it. **Check** means the starter value suits most projects but is
worth a look. **Works as is** means leave it unless you want something else.

### `user.toml`

Nothing here has to be changed by hand: install writes the file and init adds
each project. Change a value only when you want something other than the
starter's.

#### `[defaults]`: applies to every project, unless the project's entry sets it

| Key | Starter value | | What it does |
|---|---|---|---|
| `cap` | `1` | Works as is | how many workers build items at once; `0` turns work off |
| `review_cap` | `1` | Works as is | how many workers review pull requests at once; `0` turns reviews off |
| `ceiling` | `8` | Works as is | the most slots in any phase at once, waiting ones included |
| `loop_minutes` | `3` | Works as is | how often `/agent-dev start` works the board (1 to 1440) |
| `args` | `[]` | Works as is | extra `claude` flags for every worker. A permission mode or `--settings` is refused |
| `ports` | `{ ux_base = 5173, mock_base = 5099, stride = 100 }` | Check | each slot gets its own two ports, base + slot number × stride, so dev servers never clash. Change the bases if something else on the machine uses them |
| `worktree_root` | `".worktrees"` (not written) | Works as is | where in each checkout the workers' worktrees go |

`/agent-dev seats work N review N` changes `cap` and `review_cap` for one
project until `/agent-dev seats reset`, without editing the file.

#### `[[repo]]`: one entry per project, written by init

| Key | | What it does |
|---|---|---|
| `id` | Works as is | the project's short name, used in commands and on the dashboard |
| `path` | Works as is | the project's main checkout |
| `workspace` | Works as is (not written) | the label of the herdr workspace workers open in; defaults to `id` |

Any `[defaults]` key can also be set inside one `[[repo]]` entry, for that
project only.

#### `[[repo.source]]`: the board work comes from, written by init

| Key | | What it does |
|---|---|---|
| `kind` | Works as is | `"ado"`, Azure DevOps |
| `org` | Works as is | from `--ado-org` |
| `project` | Works as is | from `--ado-project` |
| `tag` | Check | from `--ado-tag`. Without it, every item in the Azure DevOps project that matches the project file's rules is this project's. Add one when several repos share an Azure DevOps project |

#### `[repo.review]`: where pull requests live, written by init

| Key | | What it does |
|---|---|---|
| `kind` | Works as is | `"github"` |
| `repo` | Works as is | `OWNER/REPO`, read from `origin` or `--github` |

#### `[repo.pick]`: the promoting agent, for you

Written with both keys by `init --pick-agent`. Without the block, the agent is
off.

| Key | Default | | What it does |
|---|---|---|---|
| `agent` | `false` | Works as is | `true` lets agent-dev move the next not-ready item to ready when a seat is free and nothing ready is waiting. It needs the project file's `[pick]` too |
| `agent_model` | `"sonnet"` | Works as is | the model that chooses the item. Any value `claude --model` takes: an alias such as `"sonnet"`, `"opus"` or `"haiku"`, or a full model name |

### `.agent-dev.toml`

init writes the starter from
[`examples/project.example.toml`](examples/project.example.toml). Change what
is marked, commit the file, then run `/agent-dev check-board`.

#### Top-level keys

TOML puts a key written below a `[table]` header inside that table, so keep
these at the top of the file.

| Key | Starter value | | What it does |
|---|---|---|---|
| `base_branch` | the branch `origin` points at | Works as is | every worktree starts here, and every pull request targets it |
| `require_copilot` | `true` (commented out) | Check | a pull request merges only after Copilot has reviewed its latest commit. **Set `false` if the repo has no Copilot review**, or every pull request waits for it |
| `copilot_wait_minutes` | `30` (commented out) | Works as is | how long without a Copilot review before the dashboard asks you what to do |
| `criteria` | `".claude/review-criteria.md"` | Works as is | the file reviewers judge against; `""` for none. Edit the file's contents |
| `assignee` | `"me"` | Works as is | `"me"`: only items assigned to the signed-in account. `"any"`: any assignee |
| `decision_tag` | `"needs-decision"` | Works as is | the tag agent-dev adds to an item while it waits on a person's answer |
| `merge_method` | `"merge"` | Check | `"merge"`, `"squash"` or `"rebase"`, as the team merges |
| `delete_branch` | `false` | Check | `true` deletes the pull request's branch on merge |
| `branch` | `"issue-{id}-{slug}"` | Works as is | the branch name for each item |
| `auto_merge_authors` | `[]` (commented out) | Works as is | bot accounts, such as `"app/dependabot"`, whose pull requests agent-dev may merge |
| `instructions` | `{ code = ["AGENTS.md", "CLAUDE.md"] }` (not written) | Works as is | files a worker is told to read before it changes code |

#### `[gates]`: **must change**

The checks a worker must pass before it opens or updates a pull request, and
quotes in it. One line per check: a name, then the command.

The starter's `lint = "npm run lint"` and `build = "npm run build"` are
examples. **Replace them with the project's real commands**, such as its test
command. With no gates at all, workers say so in the pull request instead of
inventing one.

#### `[[types]]`: **must change**

One entry per work item type agent-dev works. A type that isn't listed is never
worked, so Tasks, Features and Epics stay out by leaving them out. The starter
lists `Product Backlog Item` and `Bug` with the states of Azure DevOps's Scrum
process. **Make the names and states match your board**: for example, the
Agile process uses `User Story` with `New`, `Active`, `Resolved`, `Closed`.

| Stage | Required | Meaning |
|---|---|---|
| `name` | yes | the type exactly as the board names it |
| `not_ready` | no | where items wait until a person says they are ready. The promoting agent moves items out of it |
| `ready` | yes | where agent-dev claims items from |
| `claimed` | yes | where an item goes when a worker starts on it |
| `done` | yes | where an item goes when its pull request merges |
| `removed` | no | where an item goes when its pull request closes unmerged. Without it, `done` |

Each stage is `{ state = "..." }`. It can also require a tag (`tag = "x"`) or
its absence (`no_tag = "x"`).

**Fields the board requires** (check): some boards refuse a move until a field
is filled. `/agent-dev check-board` names any such field. Fill it here instead
of with a script:

| Table | When the field is written |
|---|---|
| `[types.claimed.fill_if_empty]` | on the claim, only where the field is empty; a value a person set is never touched |
| `[types.done.set]` | on the close |
| `[types.done.set_if_tests]` | on the close, only when the merged pull request added test lines |

Each line is the field's reference name, then its value, such as
`"Custom.Notes" = "Delivered by PR #{pr}"`. A value can use `{pr}`,
`{dev_lines}`, `{test_lines}` or `{lines}`, worked out from the merged pull
request. A value that is only a number is sent as a number.

#### `[close]`: check

| Key | Starter value | What it does |
|---|---|---|
| `test_files` | `["**/*.test.ts", "**/*.spec.ts", "e2e/**"]` | which changed files count as tests, for `{test_lines}` and `set_if_tests`. **Match the project's test files** if a field uses them; otherwise it doesn't matter |

#### `[pick]`: how the promoting agent chooses

Only used when someone on the project turns the promoting agent on. Then
**`ready_tag` must be a tag your team uses**.

| Key | Starter value | | What it does |
|---|---|---|---|
| `ready_tag` | `"ready"` | Must change, when the agent is on | a person adds it to an item once it is detailed enough. Only items with it are promoted |
| `hold_tags` | `["blocked", "needs-decision"]` | Works as is | any of these keeps an item out |
| `priority_field` | `"Microsoft.VSTS.Common.BacklogPriority"` | Check | the field that orders the items; lower first. `""` keeps the board's order |
| `priority_order` | `[]` (commented out) | Works as is | for a text field, its values highest first, such as `["High", "Medium", "Low"]` |
| `release_date_first` | `false` | Works as is | `true` orders by `release_date_field` first, earliest first |
| `release_date_field` | `""` (commented out) | Works as is | the date field `release_date_first` uses |

The order is: earliest release date (when `release_date_first` is on), then
lowest `priority_field`, then the item that directly unblocks the most others,
then the lowest id. Items with no value go last. An item can be promoted only
when all of these are true:

- it is in its type's `not_ready` stage;
- it has the `ready_tag` and none of the `hold_tags`;
- it has the board tag from `user.toml`, when one is set;
- it is assigned as `assignee` says;
- every item it depends on is in its type's `done` stage.

## Use it from Claude Code

In a Claude Code session in the project's checkout, inside a herdr pane:

| Command | Does |
|---|---|
| `/agent-dev init ...` | adds this project; see [Add a project](#add-a-project-once-per-project) |
| `/agent-dev check-board [--item ID]` | asks the board, changing nothing, whether a claim and a close would be accepted, and names any field it still wants |
| `/agent-dev start` | works the board now and every `loop_minutes`; new workers open in this herdr workspace. Undoes `stop` and any pause |
| `/agent-dev stop` | starts nothing new: no new items, no new reviews. Running workers finish their current item, then stop |
| `/agent-dev` | opens the dashboard: one block per worker, the merge gate's wait, decisions with an answer box, the report |
| `/agent-dev decisions` | asks each pending decision in turn, oldest first |
| `/agent-dev pause [reason]` / `resume` | like `stop` and `start`, but the timer keeps running |
| `/agent-dev seats [work N] [review N]` / `seats reset` | change the seats until reset |

**The merge gate** holds every pull request until Copilot has reviewed its
latest commit and a person has approved it. After `copilot_wait_minutes` with
no Copilot review, the dashboard asks you what to do. A pull request that
closes unmerged moves its item to `removed`.

## Commands

Everything `/agent-dev` does runs one of these. Run one by hand as
`bun src/cli.ts <command>` in the plugin's folder: the `plugin_root` that
`herdr plugin list --json` prints.

| Command | Does |
|---|---|
| `doctor` | checks the tools, the Bun version and both config files |
| `config [--repo ID]` | prints both files merged, as JSON |
| `queue [--repo ID]` | lists what can start now and what waits on a person; reads the board, changes nothing |
| `merge-check REPO PR` | one pull request's merge gate state, as JSON |
| `work --repo ID` | one run: sweep, drive every PR, merge what the gate allows, start reviews, top up items, promote one when on |
| `status`, `board` | the report; the dashboard's JSON |
| `sweep [--force]` | clear finished slots; `--force` hands back every lost one |
| `check-board [--repo ID] [--item ID]` | as `/agent-dev check-board` |
| `reconcile [--apply]` | recover slots whose pane is gone, only where nothing can be lost |
| `decisions`, `answer REPO ID TEXT` | list what waits on a person; answer one |
| `pause`, `resume`, `seats`, `start`, `release N` | as in the table above; `release` drops a row by hand |
| `init` | as `/agent-dev init`, with `--path DIR` for the checkout |
| `setup [--install]` | run by herdr on install and at each server start |
| `hook EVENT`, `reap` | run by Claude Code and herdr, not by people |

Exit codes: `0` done, `1` nothing to do or a check failed, `2` agent-dev itself
failed.

## Develop

```bash
bun install
bun run test        # every test; no network (real git, so a few minutes on Windows)
bun run test:mod    # the /agent-dev dashboard's tests
bun run typecheck   # tsc --noEmit
```
