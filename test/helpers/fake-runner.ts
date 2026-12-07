// A Runner for tests: answers each call from a list of rules and records every call.
import type { RunOptions, RunResult, Runner } from "../../src/util/run.ts";

export interface Call {
  argv: string[];
  opts: RunOptions;
}
type Answer = Partial<RunResult> | ((argv: string[]) => Partial<RunResult>);

export class FakeRunner {
  calls: Call[] = [];
  private rules: Array<{ match: (argv: string[]) => boolean; answer: Answer }> = [];

  /** Answer calls whose joined argv contains `needle` (or that `needle` accepts). */
  on(needle: string | ((argv: string[]) => boolean), answer: Answer): this {
    const match = typeof needle === "string" ? (a: string[]) => a.join(" ").includes(needle) : needle;
    this.rules.push({ match, answer });
    return this;
  }

  json(needle: string | ((argv: string[]) => boolean), doc: unknown): this {
    return this.on(needle, { stdout: JSON.stringify(doc) });
  }

  fail(needle: string | ((argv: string[]) => boolean), stderr: string, code = 1): this {
    return this.on(needle, { code, stderr });
  }

  runner: Runner = async (argv, opts = {}) => {
    this.calls.push({ argv, opts });
    // Later rules win, so a test can override a default answer.
    for (let i = this.rules.length - 1; i >= 0; i--) {
      const r = this.rules[i]!;
      if (r.match(argv)) {
        const a = typeof r.answer === "function" ? r.answer(argv) : r.answer;
        return { code: 0, stdout: "", stderr: "", ...a };
      }
    }
    throw new Error(`unexpected call: ${argv.join(" ")}`);
  };

  /** The value after `flag` in call `n`. */
  arg(n: number, flag: string): string {
    const argv = this.calls[n]!.argv;
    return argv[argv.indexOf(flag) + 1]!;
  }

  body(n: number): unknown {
    return JSON.parse(this.arg(n, "--body"));
  }
}
