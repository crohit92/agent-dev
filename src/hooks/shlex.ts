// Splits a shell command into words the way a POSIX shell groups them, for
// the hook's path check. Not a shell: no expansion, no escapes (so Windows
// backslashes survive), and an unbalanced quote falls back to plain words.

const PUNCT = new Set(["(", ")", ";", "<", ">", "|", "&"]);
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g;

export function tokens(cmd: string): string[] {
  const text = cmd.replace(HEREDOC, "$3"); // a heredoc body is text, not arguments
  const out: string[] = [];
  let word: string | null = null;
  let punct = "";
  const flushWord = () => {
    if (word !== null) out.push(word);
    word = null;
  };
  const flushPunct = () => {
    if (punct) out.push(punct);
    punct = "";
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      const end = text.indexOf(ch, i + 1);
      if (end < 0) return cmd.split(/\s+/).filter(Boolean).map((t) => t.replace(/^["']+|["']+$/g, ""));
      flushPunct();
      word = (word ?? "") + text.slice(i + 1, end);
      i = end;
    } else if (/\s/.test(ch)) {
      flushWord();
      flushPunct();
    } else if (PUNCT.has(ch)) {
      flushWord();
      punct += ch;
    } else {
      flushPunct();
      word = (word ?? "") + ch;
    }
  }
  flushWord();
  flushPunct();
  return out;
}
