// Azure DevOps work items, through `az rest`.
//
// `az rest`, not `az boards query`: `az boards query` prints nothing for an
// empty result AND prints nothing (exit 0) when the server rejects the query,
// so empty and broken look the same. `az rest` answers an empty board with an
// empty list and a rejected query with a non-zero exit and a message.
//
// Which types, states and tags count is never written here: it all comes from
// the project's [[types]] and [pick], and the board tag from the personal file.

import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepoConfig, Source, Stage, WorkType } from "../config/schema.ts";
import { CommandFailed, RunError, run, type Runner } from "../util/run.ts";
import { oneLine, scrub } from "../util/scrub.ts";
import { fillValues, setValues, type FieldValue } from "./fields.ts";
import { ClaimLost, emptyJob, hasTag, inStage, SourceError, tagsFor, typeOf, type BoardSource, type ClaimToken, type CloseInfo, type Job } from "./types.ts";

/** Azure DevOps' fixed, public resource id. Not a secret. */
export const ADO_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
const BASE_FIELDS = ["System.Id", "System.WorkItemType", "System.State", "System.Tags", "System.Title", "System.Description"];
const PAGE = 200; // the most ids one workitems call takes
// Above this, a JSON body goes through a file: Windows refuses a long command line
// with "The system cannot find the file specified".
const INLINE_BODY_MAX = 1500;
// A rev test that failed (HTTP 412). Anything else stays a loud SourceError.
const LOST_MARKERS = ["412", "Precondition Failed"];
const PREDECESSOR = "System.LinkTypes.Dependency-Reverse";
const SUCCESSOR = "System.LinkTypes.Dependency-Forward";

const q = (s: string) => `'${s.replace(/'/g, "''")}'`; // WIQL doubles a quote to escape it

function wiql(repo: RepoConfig, src: Source, stages: Array<[WorkType, Stage]>, extra: string[] = []): string {
  const clauses = ["[System.TeamProject] = @project"];
  if (repo.assignee === "me") clauses.push("[System.AssignedTo] = @Me");
  if (src.tag) clauses.push(`[System.Tags] CONTAINS ${q(src.tag)}`);
  clauses.push(...extra);
  const each = stages.map(([t, s]) => `([System.WorkItemType] = ${q(t.name)} AND [System.State] = ${q(s.state)})`);
  clauses.push(`(${each.join(" OR ")})`);
  return `SELECT [System.Id] FROM WorkItems WHERE ${clauses.join(" AND ")}`;
}

/** The query for items in each listed type's ready state. */
export function wiqlReady(repo: RepoConfig, src: Source): string {
  return wiql(repo, src, repo.types.map((t) => [t, t.ready]));
}

/** The query for promotion candidates: each type's not-ready state, carrying the ready tag. */
export function wiqlNotReady(repo: RepoConfig, src: Source): string {
  const stages = repo.types.filter((t) => t.not_ready).map((t) => [t, t.not_ready!] as [WorkType, Stage]);
  const extra = repo.pick.ready_tag ? [`[System.Tags] CONTAINS ${q(repo.pick.ready_tag)}`] : [];
  return wiql(repo, src, stages, extra);
}

function splitTags(raw: unknown): string[] {
  return typeof raw === "string" ? raw.split(";").map((t) => t.trim()).filter(Boolean) : [];
}

/** A field value as text: "" when absent, 2.0 as "2". */
function fieldText(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function rows(doc: unknown, key: string): Record<string, unknown>[] {
  if (!isObj(doc)) throw new SourceError(`expected an object from az, got ${Array.isArray(doc) ? "a list" : typeof doc}`);
  const list = doc[key] ?? [];
  if (!Array.isArray(list)) throw new SourceError(`'${key}' from az is not a list`);
  list.forEach((r, i) => {
    if (r !== null && !isObj(r)) throw new SourceError(`'${key}' row ${i} from az is not an object`);
  });
  return list.filter(isObj);
}

const linkedId = (url: unknown) => /\/workItems\/(\d+)$/i.exec(String(url))?.[1];

interface Item {
  id: number;
  rev: number;
  type: string;
  state: string;
  tags: string[];
  fields: Record<string, unknown>;
}

export class AdoBoard implements BoardSource {
  readonly kind = "ado" as const;

  constructor(private readonly runner: Runner = run) {}

  private base(src: Source): string {
    return `${src.org.replace(/\/+$/, "")}/${src.project}/_apis/wit`;
  }

  private async rest(method: string, uri: string, body?: unknown, contentType = "application/json"): Promise<unknown> {
    const argv = ["az", "rest", "--resource", ADO_RESOURCE, "--method", method, "--uri", uri];
    let file = "";
    if (body !== undefined) {
      let text = JSON.stringify(body);
      if (text.length > INLINE_BODY_MAX) {
        file = join(tmpdir(), `agent-dev-body-${process.pid}-${crypto.randomUUID()}.json`);
        writeFileSync(file, text, "utf8");
        text = `@${file}`;
      }
      argv.push("--headers", `Content-Type=${contentType}`, "--body", text);
    }
    try {
      const res = await this.runner(argv);
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout).trim();
        throw new SourceError(`az rest ${method} exited ${res.code}: ${detail}`);
      }
      if (!res.stdout.trim()) return {};
      try {
        return JSON.parse(res.stdout);
      } catch {
        throw new SourceError(`az returned non-JSON: ${res.stdout.slice(0, 200).replace(/\n/g, " ")}`);
      }
    } catch (err) {
      if (err instanceof SourceError || !(err instanceof RunError)) throw err;
      throw new SourceError(err.message);
    } finally {
      if (file) rmSync(file, { force: true });
    }
  }

  private async queryIds(src: Source, query: string): Promise<number[]> {
    const doc = await this.rest("post", `${this.base(src)}/wiql?api-version=7.1`, { query });
    return rows(doc, "workItems").map((r) => {
      if (typeof r.id !== "number") throw new SourceError("a work item row from the query has no id");
      return r.id;
    });
  }

  private async pages(src: Source, ids: Array<number | string>, params: string): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < ids.length; i += PAGE) {
      const chunk = ids.slice(i, i + PAGE).join(",");
      const doc = await this.rest("get", `${this.base(src)}/workitems?ids=${chunk}&${params}&api-version=7.1`);
      out.push(...rows(doc, "value"));
    }
    return out;
  }

  private toJob(repo: RepoConfig, src: Source, row: Record<string, unknown>): Job {
    const f = (isObj(row.fields) ? row.fields : {}) as Record<string, unknown>;
    const id = String(f["System.Id"] ?? row.id);
    const links = Array.isArray(row.relations) ? (row.relations as Array<Record<string, unknown>>) : [];
    const linked = (rel: string) => links.filter((l) => l?.rel === rel).map((l) => linkedId(l.url)).filter((x): x is string => !!x);
    return emptyJob({
      id,
      repo: repo.id,
      title: oneLine(fieldText(f["System.Title"])),
      url: `${src.org.replace(/\/+$/, "")}/${src.project}/_workitems/edit/${id}`,
      state: fieldText(f["System.State"]),
      type: fieldText(f["System.WorkItemType"]),
      tags: splitTags(f["System.Tags"]),
      priority: repo.pick.priority_field ? fieldText(f[repo.pick.priority_field]) : "",
      releaseDate: repo.pick.release_date_field ? fieldText(f[repo.pick.release_date_field]) : "",
      description: scrub(fieldText(f["System.Description"])),
      predecessors: linked(PREDECESSOR),
      successors: linked(SUCCESSOR),
      origin: src,
    });
  }

  private fieldsParam(repo: RepoConfig): string {
    const extra = [repo.pick.priority_field, repo.pick.release_date_field].filter(Boolean).map((f) => encodeURIComponent(f));
    return `fields=${[...BASE_FIELDS, ...extra].join(",")}`;
  }

  async fetchReady(repo: RepoConfig, src: Source): Promise<Job[]> {
    if (!repo.types.length) return [];
    const ids = await this.queryIds(src, wiqlReady(repo, src));
    if (!ids.length) return [];
    const jobs = (await this.pages(src, ids, this.fieldsParam(repo))).map((r) => this.toJob(repo, src, r));
    // The query matched on state; a stage can also need a tag or its absence.
    return jobs.filter((j) => inStage(typeOf(repo, j.type)?.ready, j.state, j.tags));
  }

  async fetchNotReady(repo: RepoConfig, src: Source): Promise<Job[]> {
    if (!repo.types.some((t) => t.not_ready)) return [];
    const ids = await this.queryIds(src, wiqlNotReady(repo, src));
    if (!ids.length) return [];
    // Links need $expand=relations, which ADO refuses alongside a fields list; it returns every field.
    const jobs = (await this.pages(src, ids, "$expand=relations")).map((r) => this.toJob(repo, src, r));
    return jobs.filter((j) => inStage(typeOf(repo, j.type)?.not_ready, j.state, j.tags));
  }

  async states(src: Source, ids: string[]): Promise<Map<string, { type: string; state: string }>> {
    const out = new Map<string, { type: string; state: string }>();
    if (!ids.length) return out;
    // errorPolicy=omit: an id that is deleted or out of reach comes back as null, not a failure.
    for (const row of await this.pages(src, ids, "fields=System.Id,System.WorkItemType,System.State&errorPolicy=omit")) {
      const f = (isObj(row.fields) ? row.fields : {}) as Record<string, unknown>;
      out.set(String(f["System.Id"] ?? row.id), { type: fieldText(f["System.WorkItemType"]), state: fieldText(f["System.State"]) });
    }
    return out;
  }

  private async getItem(src: Source, id: number): Promise<Item> {
    const doc = await this.rest("get", `${this.base(src)}/workitems/${id}?api-version=7.1`);
    if (!isObj(doc)) throw new SourceError(`work item ${id}: not an object`);
    const f = (isObj(doc.fields) ? doc.fields : {}) as Record<string, unknown>;
    return {
      id: Number(doc.id ?? id),
      rev: Number(doc.rev),
      type: fieldText(f["System.WorkItemType"]),
      state: fieldText(f["System.State"]),
      tags: splitTags(f["System.Tags"]),
      fields: f,
    };
  }

  /**
   * Compare-and-set: the rev test makes the server refuse a write to an item
   * that changed since we read it. The state, the tags and any fields travel
   * in one patch, because ADO checks its rules against the state the patch
   * leaves behind. `validateOnly` asks ADO to check the patch and write nothing.
   */
  private async patch(src: Source, item: Item, change: { state: string; tags?: string[] | null; fields?: Record<string, FieldValue> }, validateOnly = false): Promise<void> {
    const ops: unknown[] = [
      { op: "test", path: "/rev", value: item.rev },
      { op: "replace", path: "/fields/System.State", value: change.state },
    ];
    if (change.tags) ops.push({ op: "replace", path: "/fields/System.Tags", value: change.tags.join("; ") });
    for (const [name, value] of Object.entries(change.fields ?? {})) ops.push({ op: "add", path: `/fields/${name}`, value });
    const query = validateOnly ? "validateOnly=true&" : "";
    try {
      await this.rest("patch", `${this.base(src)}/workitems/${item.id}?${query}api-version=7.1`, ops, "application/json-patch+json");
    } catch (err) {
      if (err instanceof SourceError && LOST_MARKERS.some((m) => err.message.includes(m))) {
        throw new ClaimLost(`item ${item.id} changed under us: ${err.message}`);
      }
      throw err;
    }
  }

  /** Moves the item into `stage`, changing tags only when the stage names one. */
  private moveTo(src: Source, item: Item, stage: Stage, fields?: Record<string, FieldValue>): Promise<void> {
    const tags = stage.tag || stage.no_tag ? tagsFor(stage, item.tags) : null;
    return this.patch(src, item, { state: stage.state, tags, fields });
  }

  private typeFor(repo: RepoConfig, item: Item): WorkType {
    const t = typeOf(repo, item.type);
    if (!t) throw new ClaimLost(`item ${item.id} is a '${item.type}', which the project's [[types]] does not list`);
    return t;
  }

  /** The project's own command, from its checkout, with no shell. It replaces the patch, never runs beside it. */
  private async command(repo: RepoConfig, template: string[], values: Record<string, string>): Promise<void> {
    const argv = template.map((a) => Object.entries(values).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, v), a));
    let res;
    try {
      res = await this.runner(argv, { cwd: repo.path, label: argv.length });
    } catch (err) {
      throw new SourceError((err as Error).message);
    }
    if (res.code !== 0) {
      throw new CommandFailed(`${argv.join(" ")} exited ${res.code}: ${(res.stderr || res.stdout).trim()}`, res.code, res.stdout, res.stderr);
    }
  }

  async promote(repo: RepoConfig, src: Source, id: string): Promise<void> {
    const item = await this.getItem(src, Number(id));
    const t = this.typeFor(repo, item);
    if (!inStage(t.not_ready, item.state, item.tags)) throw new ClaimLost(`item ${id} is '${item.state}', no longer not-ready`);
    await this.moveTo(src, item, t.ready);
  }

  async claim(repo: RepoConfig, src: Source, id: string): Promise<ClaimToken> {
    const item = await this.getItem(src, Number(id));
    const t = this.typeFor(repo, item);
    if (!inStage(t.ready, item.state, item.tags)) throw new ClaimLost(`item ${id} is '${item.state}', not ready`);
    const token = { itemId: item.id, previousState: item.state, previousTags: item.tags };
    if (repo.claim_command.length) {
      try {
        await this.command(repo, repo.claim_command, { id: String(item.id) });
      } catch (err) {
        // The command's contract: exit 3 means another session claimed it first.
        if (err instanceof CommandFailed && err.code === 3) throw new ClaimLost(err.message);
        if (err instanceof CommandFailed) throw new SourceError(err.message);
        throw err;
      }
      return { ...token, how: "command" };
    }
    // The fields the board requires to enter the claimed state, filled only where empty.
    try {
      await this.moveTo(src, item, t.claimed, fillValues(t.claimed, item.fields));
    } catch (err) {
      if (err instanceof ClaimLost) throw err;
      // Whether someone else holds it now is read off the board, not off the error text.
      const now = await this.getItem(src, item.id).catch(() => null);
      if (now && !inStage(t.ready, now.state, now.tags)) throw new ClaimLost(`item ${id} was claimed by another session (now '${now.state}')`);
      throw err;
    }
    return { ...token, how: "state" };
  }

  async handBack(_repo: RepoConfig, src: Source, token: ClaimToken): Promise<void> {
    const item = await this.getItem(src, token.itemId);
    await this.patch(src, item, { state: token.previousState, tags: token.previousTags });
  }

  /**
   * Merged: the done stage, with its set fields worked out from the PR.
   * Closed unmerged: the removed stage, when the type has one. ADO checks the
   * patch first (validateOnly), so a refused rule writes nothing; a write
   * whose answer is lost is read back. An item already there is left alone,
   * so a retried sweep writes nothing.
   */
  async close(repo: RepoConfig, src: Source, id: string, info: CloseInfo): Promise<void> {
    const item = await this.getItem(src, Number(id));
    const t = this.typeFor(repo, item);
    if (item.state === t.done.state || (t.removed && item.state === t.removed.state)) return; // a retried sweep, or a person closed it
    if (repo.close_command.length) {
      if (info.pr === null && repo.close_command.some((a) => a.includes("{pr}"))) {
        throw new SourceError(`item ${id}: close_command needs a PR and the slot has none; close the item by hand and the next sweep finishes`);
      }
      try {
        await this.command(repo, repo.close_command, { id: String(item.id), pr: String(info.pr ?? "") });
      } catch (err) {
        if (err instanceof CommandFailed) throw new SourceError(err.message);
        throw err;
      }
      return;
    }
    const target = !info.merged && info.pr !== null && t.removed ? t.removed : t.done;
    const fields = target === t.done ? setValues(target, info) : setValues(target, { pr: info.pr, devLines: 0, testLines: 0 });
    let tags = target.tag || target.no_tag ? tagsFor(target, item.tags) : null;
    const decision = repo.decision_tag;
    if (decision && hasTag(tags ?? item.tags, decision)) tags = (tags ?? item.tags).filter((x) => x.toLowerCase() !== decision.toLowerCase());
    const change = { state: target.state, tags, fields };
    await this.patch(src, item, change, true);
    try {
      await this.patch(src, item, change);
    } catch (err) {
      const now = await this.getItem(src, item.id).catch(() => null);
      if (now?.state === target.state) return; // it landed; only the answer was lost
      throw err;
    }
  }

  /**
   * Asks ADO whether agent-dev's claim and close would be accepted on this
   * item, writing nothing (validateOnly). The close is tried with test lines,
   * so every field it can set is checked. null means accepted; text is ADO's reason.
   */
  async checkMoves(repo: RepoConfig, src: Source, id: string): Promise<{ type: string; claim: string | null; close: string | null }> {
    const item = await this.getItem(src, Number(id));
    const t = this.typeFor(repo, item);
    const reason = async (change: { state: string; fields: Record<string, FieldValue> }) => {
      try {
        await this.patch(src, item, change, true);
        return null;
      } catch (err) {
        const msg = (err as Error).message;
        return /exited \d+: ([\s\S]*)$/.exec(msg)?.[1]?.trim() || msg;
      }
    };
    return {
      type: item.type,
      claim: await reason({ state: t.claimed.state, fields: fillValues(t.claimed, item.fields) }),
      close: await reason({ state: t.done.state, fields: setValues(t.done, { pr: 1, devLines: 1, testLines: 1 }) }),
    };
  }

  async restoreReady(repo: RepoConfig, src: Source, id: string): Promise<void> {
    const item = await this.getItem(src, Number(id));
    await this.moveTo(src, item, this.typeFor(repo, item).ready);
  }

  async comment(src: Source, id: string, text: string): Promise<void> {
    await this.rest("post", `${this.base(src)}/workItems/${id}/comments?api-version=7.1-preview.4`, { text });
  }

  private async setTags(src: Source, id: number, tags: string[]): Promise<void> {
    const ops = [{ op: "replace", path: "/fields/System.Tags", value: tags.join("; ") }];
    await this.rest("patch", `${this.base(src)}/workitems/${id}?api-version=7.1`, ops, "application/json-patch+json");
  }

  async tag(src: Source, id: string, name: string): Promise<void> {
    const item = await this.getItem(src, Number(id));
    if (!hasTag(item.tags, name)) await this.setTags(src, item.id, [...item.tags, name]);
  }

  async untag(src: Source, id: string, name: string): Promise<void> {
    const item = await this.getItem(src, Number(id));
    if (hasTag(item.tags, name)) await this.setTags(src, item.id, item.tags.filter((t) => t.toLowerCase() !== name.toLowerCase()));
  }

  itemRef(id: string): string {
    return `AB#${id}`;
  }
}
