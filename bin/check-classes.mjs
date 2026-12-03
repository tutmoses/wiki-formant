#!/usr/bin/env node
// bin/check-classes.mjs — fail on a className token that styles nothing.
//
// A class that resolves to nothing is silent: React renders it, the browser
// ignores it, and the page is subtly wrong (a `.hidden-mobile` that never hides
// a column on a phone). So this counts them.
//
// Method: every class selector the build emits — Tailwind's utilities and
// globals.css's components alike — is the ground truth. Any bare token written in
// a className string literal and absent from that set is dead.
//
// It also counts the inverse fault. CLAUDE.md allows one-off modifiers inline but
// bans compositions: 3+ utilities in one className is a component class that was
// never named, and the same cluster then drifts between its copies. Which tokens
// are utilities is derived, not listed — anything the build emits that globals.css
// does not define is Tailwind's.
//
// And the reverse: a selector globals.css defines that nothing the build ships
// references. The shared blocks and chrome render their markup inside
// wiki-formant while each app styles it, so references are read from the build
// output, which holds this repo's code, the package's components and bundled
// libraries alike. A class renamed in the package surfaces here as its old
// selector going unreferenced. HTML stored in a database is not in the build,
// so a selector only stored content uses is reported too.
//
//   npx check-classes                # exit 1 on any dead token
//   npx check-classes --warn         # report and exit 0
//   npx check-classes --compositions # also fail on 3+ inline utilities
//   npx check-classes --unused       # also fail on unreferenced selectors
//   npx check-classes --restated     # also fail on a rule restating a dressed class
//
// And one fault in the source alone, which needs no build: a site rule that
// restates a class base.css dresses with tokens (its `@dressed` line). A rule
// whose first compound names one of them, or a `__` or `--` part of one, may
// set custom properties and nothing else; a `/* licensed: <why> */` comment
// directly above it licenses one no token covers.
//
// Run it from the repo root: `.next` and `src` are resolved against cwd.
//
// Needs a build first (npm run build): without one there is nothing to check
// against, and the script says so and exits 0 rather than failing blind.
import fs from 'node:fs';
import path from 'node:path';

const WARN_ONLY = process.argv.includes('--warn');
const STATIC_DIR = '.next/static';
const SRC_DIR = 'src';

const walk = (dir, ext, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, ext, out);
    else if (e.name.endsWith(ext)) out.push(p);
  }
  return out;
};

const baseCss = new URL('../dist/base.css', import.meta.url);
const CHECK_RESTATED = process.argv.includes('--restated');

// Rules as written, nesting resolved to the outermost selector: a nested rule
// styles the element its parent's first compound names. A licensed comment is
// kept as a marker; every other comment is blanked, so offsets still give lines.
const LICENSED = '\u0001';
const rulesIn = file => {
  const src = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, c => (/^\/\*\s*licensed:/.test(c) ? LICENSED : ' ') + c.slice(1).replace(/[^\n]/g, ' '));
  const out = [];
  let i = 0;
  const block = selector => {
    const own = { decls: [] };
    let start = i;
    while (i < src.length) {
      const c = src[i];
      if (c === '{') {
        const prelude = src.slice(start, i);
        const head = prelude.trim();
        const licensed = head.includes(LICENSED);
        const text = head.replaceAll(LICENSED, '').trim();
        const at = i;
        i++;
        if (text.startsWith('@')) block(selector);
        else {
          const rule = block(selector ?? { text, licensed, line: src.slice(0, at).split('\n').length });
          if (!selector) out.push({ file, ...rule.selector, decls: rule.decls });
          else own.decls.push(...rule.decls);
        }
        start = i;
      } else if (c === '}') {
        const tail = src.slice(start, i).trim();
        if (tail) own.decls.push(tail);
        i++;
        return { selector, decls: own.decls };
      } else if (c === ';') {
        const decl = src.slice(start, i).replaceAll(LICENSED, '').trim();
        if (decl && !decl.startsWith('@import') && !decl.startsWith('@source') && !decl.startsWith('@plugin')) own.decls.push(decl);
        i++;
        start = i;
      } else i++;
    }
    return { selector, decls: own.decls };
  };
  block(null);
  return out;
};
// The classes a selector's first compound names, outside `:has()` and `:not()`,
// which name other elements.
const firstCompounds = selector => {
  const parts = [];
  let depth = 0, cur = '';
  for (const c of selector) {
    if (c === '(' || c === '[') depth++;
    if (c === ')' || c === ']') depth--;
    if (c === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += c;
  }
  parts.push(cur);
  return parts.map(part => {
    let d = 0, compound = '';
    for (const c of part.trim()) {
      if (c === '(' || c === '[') d++;
      if (c === ')' || c === ']') d--;
      if (d === 0 && /[\s>+~]/.test(c)) break;
      compound += c;
    }
    let bare = compound, prev;
    do { prev = bare; bare = bare.replace(/:(?:has|not)\([^()]*\)/g, ''); } while (bare !== prev);
    return [...bare.matchAll(/\.((?:\\.|[-\w])+)/g)].map(m => m[1]);
  }).flat();
};
const dressedList = fs.existsSync(baseCss) ? (fs.readFileSync(baseCss, 'utf8').match(/^\s*@dressed ([^\n]+)/m)?.[1].trim().split(/\s+/) ?? []) : [];
const isDressed = name => dressedList.some(d => name === d || name.startsWith(`${d}__`) || name.startsWith(`${d}--`));
const restated = walk(SRC_DIR, '.css').flatMap(rulesIn).filter(r => !r.licensed && firstCompounds(r.text).some(isDressed) && r.decls.some(d => !d.startsWith('--')));
if (restated.length) {
  const verb = CHECK_RESTATED ? 'must set tokens instead' : 'advisory';
  console.error(`check-classes: ${restated.length} rule(s) restate a class base.css dresses with tokens (${verb}):\n`);
  for (const r of restated) console.error(`  ${r.file}:${r.line}  ${r.text.replace(/\s+/g, ' ').slice(0, 90)}`);
  console.error('\n  Set the class\'s tokens (base.css lists them beside its rules), or license the rule with a `/* licensed: <why> */` comment above it.\n');
}
const restatedFailed = CHECK_RESTATED && restated.length > 0 && !WARN_ONLY;

const cssFiles = walk(STATIC_DIR, '.css');
if (!cssFiles.length) {
  console.log('check-classes: no built CSS under .next/static — run `npm run build` first. Skipping the build checks.');
  process.exit(restatedFailed ? 1 : 0);
}

// Every class selector present in the emitted stylesheets, unescaped.
const emitted = new Set();
for (const f of cssFiles) {
  for (const m of fs.readFileSync(f, 'utf8').matchAll(/\.((?:\\.|[-\w])+)/g)) {
    emitted.add(m[1].replace(/\\/g, ''));
  }
}

// Classes defined by this project's stylesheets or by wiki-formant's base.css.
// Everything else the build emitted is a Tailwind utility, which is what makes
// the composition count derivable rather than a maintained prefix list. Read
// from rule preludes only, so a decimal in a value or a class named in a
// comment is not taken for a selector.
const classesIn = file => {
  const out = new Set();
  const css = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [, prelude] of css.matchAll(/([^{};]*)\{/g)) {
    if (prelude.trim().startsWith('@')) continue;
    for (const m of prelude.matchAll(/\.((?:\\.|[-\w])+)/g)) {
      const name = m[1].replace(/\\/g, '');
      if (/^[A-Za-z_-]/.test(name)) out.add(name);
    }
  }
  return out;
};
const ownCss = walk(SRC_DIR, '.css');
const globalsFile = ownCss.find(f => f.endsWith('globals.css'));
const own = new Set(ownCss.flatMap(f => [...classesIn(f)]));
const named = new Set([...own, ...(fs.existsSync(baseCss) ? classesIn(baseCss) : [])]);

// Only bare literals: anything interpolated is beyond a static check.
const dead = new Map();
const compositions = [];
for (const f of walk(SRC_DIR, '.tsx')) {
  fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/className=(?:"([^"]*)"|\{'([^']*)')/g)) {
      const raw = (m[1] ?? m[2] ?? '').split(/\s+/);
      let utilities = 0;
      for (const tok of raw) {
        if (!tok || tok.includes('$') || tok.includes('{')) continue;
        const base = tok.replace(/^[a-z-]+:/, '').replace(/^!/, ''); // strip variant, important
        if (emitted.has(tok) || emitted.has(base)) {
          if (!named.has(base)) utilities++;
          continue;
        }
        if (!dead.has(tok)) dead.set(tok, []);
        dead.get(tok).push(`${f}:${i + 1}`);
      }
      if (utilities >= 3) compositions.push({ at: `${f}:${i + 1}`, n: utilities, s: (m[1] ?? m[2]) });
    }
  });
}

// A composition hides in a `cn()` call as easily as in a literal, over as many lines.
for (const f of walk(SRC_DIR, '.tsx')) {
  const src = fs.readFileSync(f, 'utf8');
  for (const call of src.matchAll(/\bcn\((?:[^()]|\([^()]*\))*\)/g)) {
    for (const s of call[0].matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)) {
      const text = s[1] ?? s[2];
      const n = text.split(/\s+/).filter(t => { const base = t.replace(/^[a-z-]+:/, '').replace(/^!/, ''); return (emitted.has(t) || emitted.has(base)) && !named.has(base); }).length;
      if (n >= 3) compositions.push({ at: `${f}:${src.slice(0, call.index + s.index).split('\n').length}`, n, s: text });
    }
  }
}

const CHECK_COMPOSITIONS = process.argv.includes('--compositions');
const CHECK_UNUSED = process.argv.includes('--unused');

if (compositions.length) {
  const verb = CHECK_COMPOSITIONS ? 'must be named' : 'should be named (advisory)';
  console.error(`check-classes: ${compositions.length} inline composition(s) of 3+ utilities ${verb}:\n`);
  for (const c of compositions.sort((a, b) => b.n - a.n).slice(0, 20)) {
    console.error(`  ${String(c.n).padStart(2)} utils  ${c.at}  ${c.s.slice(0, 72)}`);
  }
  if (compositions.length > 20) console.error(`  … and ${compositions.length - 20} more`);
  console.error('');
}

// Every token in the JavaScript the build ships, server and client. A selector
// is referenced when its name appears whole, when a prefix of it ending in `-`
// or `_` does, which is how `editorial-banner-${variant}` is written, or when it
// splits at a `-` or `_` into two shipped tokens, which is how `RailShell`'s
// `${prefix}--open` is written.
const shipped = new Set();
for (const f of [...walk(STATIC_DIR, '.js'), ...walk('.next/server', '.js')]) {
  for (const [tok] of fs.readFileSync(f, 'utf8').matchAll(/[\w-]+/g)) shipped.add(tok);
}
const referenced = name =>
  shipped.has(name) ||
  [...name].some((c, i) => i >= 3 && (c === '-' || c === '_') && (shipped.has(name.slice(0, i + 1)) || (shipped.has(name.slice(0, i)) && shipped.has(name.slice(i)))));
const unused = [...own].filter(n => !referenced(n)).sort();

if (unused.length) {
  const verb = CHECK_UNUSED ? 'must be deleted' : 'advisory';
  console.error(`check-classes: ${unused.length} selector(s) in ${ownCss.join(', ')} referenced by nothing the build ships (${verb}):\n`);
  console.error(`  ${unused.join(', ')}\n`);
  console.error('  Class names inside HTML stored in a database do not count, so check stored content before deleting one.\n');
}

const advisoryFailed = (CHECK_COMPOSITIONS && compositions.length > 0) || (CHECK_UNUSED && unused.length > 0) || restatedFailed;

if (!dead.size) {
  console.log(`check-classes: clean — every className token resolves against ${emitted.size} emitted selectors.`);
  process.exit(advisoryFailed && !WARN_ONLY ? 1 : 0);
}

console.error(`check-classes: ${dead.size} className token(s) style nothing:\n`);
for (const [tok, at] of [...dead].sort((a, b) => b[1].length - a[1].length)) {
  console.error(`  ${tok.padEnd(24)} ${String(at.length).padStart(3)}x  ${at.slice(0, 4).join(', ')}${at.length > 4 ? ', …' : ''}`);
}
// Derived, not hardcoded: this runs in every sibling project and their
// globals.css does not sit at the same path. Found once, above.
console.error(`\nEither define it in ${globalsFile ?? 'your globals.css'} or delete the usage.`);
process.exit(WARN_ONLY ? 0 : 1);
