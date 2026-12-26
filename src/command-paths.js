// The files a shell command names, as far as its text tells: turn-files.js looks at them before the
// command gets to work, so that `rm notes.md` or `sed -i … config.json` can be undone. A guess is
// enough here. What is no file is dropped by whoever looks, and what is missed (a glob, a script's own
// doing) is found by its date afterwards.
import { homedir } from 'node:os';

/** Words and separators of a command line; quotes keep a word together. */
function wordsOf(text) {
  const words = [];
  let word = null;
  let quote = '';
  const end = () => { if (word !== null) words.push(word); word = null; };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && '"\\$`'.includes(text[i + 1])) word += text[i += 1];
      else word += c;
    } else if (c === '"' || c === "'") { quote = c; word ??= ''; }
    else if (c === '\\' && /[\s"'\\()&;|<>$`!*?#]/.test(text[i + 1] || '')) word = (word ?? '') + text[i += 1];
    else if (/\s/.test(c)) end();
    else if (/[;|&()<>]/.test(c)) { end(); words.push(null); }
    else word = (word ?? '') + c;
  }
  end();
  return words;
}

// What `<<EOF` takes in is text of its own, not names of files.
const withoutHereDocs = (text) => text.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?(?:\n[ \t]*\2(?=\s|$)|$)/g, '$3\n');

const fromRoot = (path) => /^([/\\]|[A-Za-z]:)/.test(path);
const unknown = (word) => /[*?$`{}\n\0]|:\/\/|^~/.test(word); // what only the shell can tell
const atHome = (word) => word.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => homedir());

// Commands that take away what they name, and what may stand before a command's own name.
const TAKERS = new Set(['rm', 'unlink', 'rmdir', 'mv', 'del', 'erase', 'move', 'remove-item', 'move-item']);
const BEFORE_NAME = /^(?:sudo|command|exec|env|nohup|\w+=.*)$/;

/**
 * Paths as the command writes them, those after a `cd` also as seen from there. Each with whether it is
 * named to be taken away: if there is nothing by the time somebody looks, there probably was something.
 */
export function pathsIn(command) {
  const paths = new Map();
  const add = (path, taken) => { paths.set(path, taken || paths.get(path) || false); };
  let from = ''; // where a `cd` has led
  let words = []; // of the current simple command
  for (const said of wordsOf(withoutHereDocs(String(command || '')))) {
    if (said === null) { words = []; continue; }
    const raw = atHome(said);
    words.push(raw);
    if (words.length === 2 && words[0] === 'cd') {
      from = unknown(raw) || raw === '-' ? '' : fromRoot(raw) || !from ? raw : `${from}/${raw}`;
      continue;
    }
    // `bash -lc '…'` and the like carry a command within the command; a name with a space in it stays whole as well.
    if (/\s/.test(raw)) for (const [p, taken] of pathsIn(raw)) add(p, taken);
    const word = atHome(raw.replace(/^-{0,2}[\w-]+=/, '')); // `out=report.md`, `--file=x.json`
    if (word.startsWith('-') || unknown(word) || !/[./\\]/.test(word) || /^[./\\]+$/.test(word)) continue;
    const name = words.find((w) => !BEFORE_NAME.test(w));
    const taken = name !== raw && TAKERS.has(String(name).split(/[/\\]/).pop().toLowerCase());
    add(word, taken);
    if (from && !fromRoot(word)) add(`${from}/${word}`, taken);
  }
  return paths;
}
