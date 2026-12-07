// doctor: a missing tool, an old Bun or a bad config fails; warnings pass.

import { describe, expect, test } from "bun:test";
import { ConfigError } from "../src/config/load.ts";
import type { RepoConfig } from "../src/config/schema.ts";
import { cmdDoctor, doctor, meets, TOOLS, type DoctorDeps } from "../src/doctor.ts";

const repo = (over: Partial<RepoConfig> = {}): RepoConfig =>
  ({ id: "r", path: "C:/r", types: [{ name: "Bug" }], source: [{ kind: "ado" }], ...over }) as unknown as RepoConfig;

function deps(over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    which: (n) => `C:/bin/${n}.exe`,
    bunVersion: "1.4.5",
    wantBun: ">=1.3.0",
    userPath: async () => "C:/cfg/harness.toml",
    load: () => [repo()],
    exists: () => true,
    platform: "win32",
    ...over,
  };
}

const statuses = async (d: DoctorDeps) => (await doctor(d)).map((l) => `${l.status} ${l.text}`);

describe("meets", () => {
  test("compares versions part by part", () => {
    expect(meets("1.4.5", ">=1.3.0")).toBe(true);
    expect(meets("1.3.0", ">=1.3.0")).toBe(true);
    expect(meets("1.10.0", ">=1.9.9")).toBe(true);
    expect(meets("1.2.99", ">=1.3.0")).toBe(false);
    expect(meets("1.4.5-canary.1+abc", ">=1.4")).toBe(true);
  });

  test("a floor it cannot read fails rather than passing", () => {
    expect(meets("1.4.5", "^1.3.0")).toBe(false);
  });
});

describe("doctor", () => {
  test("all present: every line ok and exit 0", async () => {
    const lines = await doctor(deps());
    expect(lines.every((l) => l.status === "ok")).toBe(true);
    expect(lines.map((l) => l.text.split(" ")[0])).toEqual(["bun", "bun", ...TOOLS.map(([t]) => t), "config", "r:"]);
    expect(await cmdDoctor([], deps())).toBe(0);
  });

  test("an old Bun is missing, with the install command", async () => {
    expect((await statuses(deps({ bunVersion: "1.1.0" })))[0]).toContain("winget install Oven-sh.Bun");
    expect(await cmdDoctor([], deps({ bunVersion: "1.1.0" }))).toBe(1);
  });

  test("on Windows, bun on PATH must be bun.exe: herdr and the dashboard cannot start a .cmd wrapper", async () => {
    const cmd = deps({ platform: "win32", which: (n) => (n === "bun" ? "C:/npm/bun.cmd" : `C:/bin/${n}.exe`) });
    expect(await statuses(cmd)).toContain("missing bun on PATH is C:/npm/bun.cmd, a wrapper herdr cannot start; install bun.exe with `winget install Oven-sh.Bun`");
    expect(await cmdDoctor([], cmd)).toBe(1);
    expect((await statuses(deps({ platform: "linux", which: (n) => (n === "bun" ? "/usr/bin/bun" : `/bin/${n}`) }))).some((l) => l.startsWith("missing"))).toBe(false);
  });

  test("each missing tool is named with why it is needed", async () => {
    const lines = await statuses(deps({ which: (n) => (n === "az" ? null : `C:/bin/${n}`) }));
    expect(lines).toContain("missing az: the Azure DevOps board; run `az login`");
    expect(await cmdDoctor([], deps({ which: () => null }))).toBe(1);
  });

  test("no config folder, no personal file, or a bad one fails", async () => {
    const noDir = deps({ userPath: async () => { throw new ConfigError("herdr could not name it"); } });
    expect((await statuses(noDir)).at(-1)).toContain("herdr could not name it");
    expect((await statuses(deps({ exists: () => false }))).at(-1)).toContain("examples/harness.example.toml");
    const bad = deps({ load: () => { throw new ConfigError("'cap' must be an integer"); } });
    expect((await statuses(bad)).at(-1)).toBe("missing config: 'cap' must be an integer");
    for (const d of [noDir, bad]) expect(await cmdDoctor([], d)).toBe(1);
  });

  test("a repo with no project file, no types or no source only warns", async () => {
    const noFile = deps({ exists: (p) => !p.endsWith(".agent-dev.toml") });
    expect(await statuses(noFile)).toContain("warn r: no .agent-dev.toml in C:/r, so no work item type is worked");
    expect((await statuses(deps({ load: () => [repo({ types: [] })] })))).toContain("warn r: .agent-dev.toml lists no [[types]], so nothing is worked");
    expect((await statuses(deps({ load: () => [repo({ source: [] })] })))).toContain("warn r: no [[repo.source]], so no board is read");
    expect(await cmdDoctor([], noFile)).toBe(0);
  });

  test("an unexpected error is not swallowed", async () => {
    await expect(doctor(deps({ load: () => { throw new TypeError("bug"); } }))).rejects.toThrow("bug");
  });

  test("arguments are a usage error", async () => {
    expect(await cmdDoctor(["--x"], deps())).toBe(2);
  });
});
