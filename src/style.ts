// The only stylesheet, served by this server: no third-party scripts, styles or fonts.

export const STYLE = `:root {
  color-scheme: light dark;
  --bg: #f6f6f3; --fg: #1b1c1a; --muted: #62645e; --line: #dfe0d9; --card: #fffffd;
  --accent: #1f6b52; --accent-fg: #fff; --soft: #eceee6; --ok: #2c7a3f; --warn: #9a5b00; --bad: #a33a32;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131412; --fg: #e8e9e4; --muted: #a0a29a; --line: #2c2e2a; --card: #1b1c1a;
    --accent: #7fd1b0; --accent-fg: #0d2219; --soft: #242621; --ok: #7cc98c; --warn: #e3a64a; --bad: #ef8d84;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); line-height: 1.5; font-size: 15px; }
a { color: var(--accent); }
header.top { border-bottom: 1px solid var(--line); background: var(--card); }
header.top .bar { max-width: 76rem; margin: 0 auto; padding: .6rem 1rem; display: flex; flex-wrap: wrap; align-items: center; gap: .4rem 1.1rem; }
header.top .brand { font-weight: 700; color: var(--fg); text-decoration: none; }
header.top nav { display: flex; gap: .9rem; flex: 1; flex-wrap: wrap; }
header.top nav a { color: var(--muted); text-decoration: none; }
header.top nav a[aria-current] { color: var(--fg); font-weight: 600; }
main { max-width: 76rem; margin: 0 auto; padding: 1.3rem 1rem 3rem; }
footer { max-width: 76rem; margin: 0 auto; padding: 1rem; color: var(--muted); font-size: .8rem; }
h1 { font-size: 1.5rem; margin: .2rem 0 .5rem; overflow-wrap: anywhere; }
h2 { font-size: 1.1rem; margin: 1.8rem 0 .6rem; }
h3 { font-size: 1rem; margin: 1.2rem 0 .4rem; }
p { margin: .4rem 0; }
.muted { color: var(--muted); }
.small { font-size: .85rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 1rem 1.1rem; }
.stack > * + * { margin-top: .9rem; }
.grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); }
.stat .value { font-size: 1.35rem; font-weight: 650; font-variant-numeric: tabular-nums; }
form { margin: 0; }
label { display: block; font-size: .86rem; font-weight: 600; margin: .7rem 0 .25rem; }
.hint { display: block; font-weight: 400; color: var(--muted); font-size: .8rem; }
input[type=text], input[type=email], input[type=password], input[type=number], input[type=date], input[type=file], select, textarea {
  width: 100%; font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: .45rem .55rem;
}
textarea { min-height: 4.5rem; }
button, .button {
  display: inline-block; font: inherit; font-weight: 600; border: 1px solid var(--accent); background: var(--accent); color: var(--accent-fg);
  border-radius: 8px; padding: .5rem 1rem; cursor: pointer; text-decoration: none; margin-top: .9rem;
}
button.secondary, .button.secondary { background: transparent; color: var(--accent); }
button.small { padding: .2rem .6rem; font-size: .8rem; margin: 0; }
button.danger { background: var(--bad); border-color: var(--bad); color: #fff; }
.error { color: var(--bad); font-weight: 600; }
.notice { border-left: 3px solid var(--accent); padding: .5rem .8rem; background: var(--soft); border-radius: 6px; }
.estimate { border-left: 3px solid var(--warn); padding: .5rem .8rem; background: var(--soft); border-radius: 6px; }
code, .key { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .88em; overflow-wrap: anywhere; }
.key { display: inline-block; background: var(--soft); border-radius: 6px; padding: .15rem .45rem; user-select: all; }
pre { background: var(--soft); border-radius: 8px; padding: .7rem; overflow-x: auto; font-size: .8rem; white-space: pre-wrap; overflow-wrap: anywhere; }
.table { overflow-x: auto; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
table { border-collapse: collapse; width: 100%; font-size: .88rem; }
th, td { text-align: left; padding: .45rem .65rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-size: .74rem; text-transform: uppercase; letter-spacing: .03em; color: var(--muted); }
td.n, th.n { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
tr:last-child td { border-bottom: 0; }
tr.total td { font-weight: 650; border-top: 2px solid var(--line); }
tr.sub td { color: var(--muted); }
tr.reversed td { text-decoration: line-through; color: var(--muted); }
.badge { display: inline-block; border-radius: 999px; padding: 0 .5rem; font-size: .72rem; font-weight: 650; border: 1px solid currentColor; white-space: nowrap; }
.s-ok { color: var(--ok); } .s-warn { color: var(--warn); } .s-bad { color: var(--bad); }
.row { display: flex; flex-wrap: wrap; gap: .6rem; align-items: end; }
.row > * { flex: 1 1 10rem; }
.row > button, .row > .button { flex: 0 0 auto; }
.inline { display: inline; }
.narrow { max-width: 32rem; }
ul.plain { list-style: none; padding: 0; margin: .3rem 0; }
ul.plain li { padding: .2rem 0; }
ol.steps li { margin: .3rem 0; }
@media print {
  header.top, .noprint, form { display: none !important; }
  body { background: #fff; color: #000; font-size: 11px; }
  main { max-width: none; padding: 0; }
  .table { border: 0; }
  a { color: inherit; text-decoration: none; }
}
`;
