// A small POSIX-style word splitter for the hook's path check: quotes group,
// backslashes stay (Windows paths), and ; & | ( ) < > are their own tokens.

import { describe, expect, test } from "bun:test";
import { tokens } from "../src/hooks/shlex.ts";

describe("tokens", () => {
  test("splits on whitespace and drops quotes", () => {
    expect(tokens(`git commit -m 'fix it' "and this"`)).toEqual(["git", "commit", "-m", "fix it", "and this"]);
  });

  test("quotes inside a word join it", () => {
    expect(tokens(`a"b c"d`)).toEqual(["ab cd"]);
  });

  test("punctuation is its own token, runs kept together", () => {
    expect(tokens("cd .. && ls;echo hi|wc >out")).toEqual(["cd", "..", "&&", "ls", ";", "echo", "hi", "|", "wc", ">", "out"]);
    expect(tokens("(git push -f)")).toEqual(["(", "git", "push", "-f", ")"]);
  });

  test("backslashes are kept, inside quotes or not", () => {
    expect(tokens(String.raw`cat C:\x\y.txt "\\server\share"`)).toEqual([String.raw`C:\x\y.txt`, String.raw`\\server\share`].reduce((a, t) => [...a, t], ["cat"]));
  });

  test("an unbalanced quote falls back to plain words", () => {
    expect(tokens(`echo "it's`)).toEqual(["echo", "it's"]);
  });

  test("a heredoc body is text, not arguments; the line after the marker stays", () => {
    expect(tokens("cat > a.json <<'EOF' && ls\n{\"x\": \"/c/elsewhere\"}\nEOF")).toEqual(["cat", ">", "a.json", "&&", "ls"]);
  });
});
