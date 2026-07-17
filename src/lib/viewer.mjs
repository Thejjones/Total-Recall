// Self-contained HTML dashboard generator. No server, no port: the data is
// baked in at generation time and the file is opened straight from disk.
// Colors follow the dataviz reference palette (validated 2026-07-13, both modes).

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function ago(ts) {
  if (!ts) return 'never';
  const ms = Date.now() - Date.parse(ts);
  if (!Number.isFinite(ms)) return 'unknown';
  const m = Math.round(ms / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function barChart(daily) {
  // single series: captures per day (UTC), last 14 days. One hue, no legend —
  // the title names the series. Rounded data-ends, 2px gaps, recessive grid.
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    days.push({ day: d, c: daily.find((r) => r.day === d)?.c || 0 });
  }
  const W = 560, H = 120, PAD_L = 34, PAD_B = 18, PAD_T = 8;
  const max = Math.max(1, ...days.map((d) => d.c));
  const innerW = W - PAD_L - 6, innerH = H - PAD_T - PAD_B;
  const bw = Math.floor(innerW / days.length) - 2; // 2px surface gap between bars
  const bars = days.map((d, i) => {
    const h = Math.max(d.c > 0 ? 3 : 0, Math.round((d.c / max) * innerH));
    const x = PAD_L + i * (bw + 2), y = PAD_T + innerH - h, r = Math.min(3, bw / 2, h);
    if (h === 0) return `<g class="bar" data-day="${d.day}" data-c="0"><rect x="${x}" y="${PAD_T}" width="${bw}" height="${innerH}" fill="transparent"/></g>`;
    const path = `M${x},${y + r} Q${x},${y} ${x + r},${y} L${x + bw - r},${y} Q${x + bw},${y} ${x + bw},${y + r} L${x + bw},${y + h} L${x},${y + h} Z`;
    return `<g class="bar" data-day="${d.day}" data-c="${d.c}">`
      + `<rect x="${x}" y="${PAD_T}" width="${bw}" height="${innerH}" fill="transparent"/>`
      + `<path d="${path}" fill="var(--series-1)"/>`
      + `<text class="bar-label" x="${x + bw / 2}" y="${y - 4}" text-anchor="middle">${d.c}</text></g>`;
  }).join('');
  const grid = [0.5, 1].map((f) => {
    const y = PAD_T + innerH - f * innerH;
    const v = Math.round(f * max);
    return `<line x1="${PAD_L}" y1="${y}" x2="${W - 6}" y2="${y}" class="grid"/><text class="axis" x="${PAD_L - 6}" y="${y + 3}" text-anchor="end">${v}</text>`;
  }).join('');
  const xlabels = days.map((d, i) => (i % 3 === 0)
    ? `<text class="axis" x="${PAD_L + i * (bw + 2) + bw / 2}" y="${H - 4}" text-anchor="middle">${d.day.slice(5)}</text>` : '').join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Captured turns per day, last 14 days">
    ${grid}<line x1="${PAD_L}" y1="${PAD_T + innerH}" x2="${W - 6}" y2="${PAD_T + innerH}" class="axis-line"/>${bars}${xlabels}</svg>`;
}

export function buildViewerHtml(d) {
  const tiles = [
    ['Turns', d.counts.turns], ['Sessions', d.counts.summaries], ['Prompts', d.counts.prompts], ['Facts', d.counts.facts ?? 0],
    ['Queue', d.queueDepth], ['Engine', d.engine], ['Last capture', ago(d.lastTs)], ['Last injection', ago(d.lastInjectTs)],
  ].map(([k, v]) => `<div class="tile"><div class="tile-v">${esc(v)}</div><div class="tile-k">${esc(k)}</div></div>`).join('');

  const checks = d.checks.map((c) =>
    `<span class="check ${c.pass ? 'ok' : 'bad'}">${c.pass ? '✓' : '✗'} ${esc(c.name)}</span>`).join('');

  const projRows = d.projects.map((p) =>
    `<tr><td class="proj">${esc(clip(p.project, 58))}</td><td class="num">${p.turns}</td><td class="num">${p.summaries}</td><td class="muted">${esc(ago(p.last_ts))}</td></tr>`).join('');

  const feed = d.feed.map((f) => `
    <div class="row" data-text="${esc((f.project + ' ' + f.text + ' ' + (f.extra || '')).toLowerCase())}">
      <span class="chip ${f.kind === 'summary' ? 'chip-summary' : f.kind === 'prompt' ? 'chip-prompt' : 'chip-turn'}">${f.kind}</span>
      <div class="row-body">
        <div class="row-head"><span class="proj">${esc(clip(f.project, 44))}</span><span class="muted">${esc(String(f.ts).slice(0, 16).replace('T', ' '))}</span></div>
        <div class="row-text">${esc(clip(f.text, 280))}</div>
        ${f.extra ? `<div class="row-extra muted">${esc(clip(f.extra, 160))}</div>` : ''}
      </div>
    </div>`).join('');

  return `<!doctype html>
<html><head><meta charset="utf-8">
${d.watch ? '<meta http-equiv="refresh" content="5">' : ''}
<title>Total Recall — memory dashboard</title>
<style>
  :root{
    --surface:#fcfcfb; --surface-2:#f0efec; --text-1:#0b0b0b; --text-2:#52514e; --text-3:#8a887f;
    --series-1:#2a78d6; --series-2:#1baf7a; --good:#0ca30c; --critical:#d03b3b;
    --chip-turn-bg:#e3edfa; --chip-sum-bg:#dff3ea; --border:#e3e2dd;
  }
  @media (prefers-color-scheme: dark){ :root{
    --surface:#1a1a19; --surface-2:#242423; --text-1:#ffffff; --text-2:#c3c2b7; --text-3:#8a887f;
    --series-1:#3987e5; --series-2:#199e70; --good:#0ca30c; --critical:#d03b3b;
    --chip-turn-bg:#1d3557; --chip-sum-bg:#14402e; --border:#333330;
  }}
  *{box-sizing:border-box} body{margin:0;background:var(--surface);color:var(--text-1);
    font:14px/1.45 ui-sans-serif,system-ui,"Segoe UI",sans-serif;padding:28px 32px;max-width:1080px;margin-inline:auto}
  h1{font-size:19px;margin:0 0 2px} .sub{color:var(--text-2);margin:0 0 20px;font-size:13px}
  .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin-bottom:14px}
  .tile{background:var(--surface-2);border-radius:10px;padding:12px 14px}
  .tile-v{font-size:22px;font-weight:650;letter-spacing:-.01em} .tile-k{color:var(--text-2);font-size:12px;margin-top:2px}
  .checks{display:flex;gap:14px;flex-wrap:wrap;margin-bottom:26px;font-size:13px}
  .check.ok{color:var(--good)} .check.bad{color:var(--critical);font-weight:600}
  h2{font-size:14px;margin:26px 0 10px;color:var(--text-2);font-weight:600;text-transform:uppercase;letter-spacing:.04em}
  svg{width:100%;max-width:640px;height:auto;display:block}
  .grid{stroke:var(--border);stroke-width:1} .axis-line{stroke:var(--text-3);stroke-width:1}
  .axis{fill:var(--text-3);font-size:9px} .bar-label{fill:var(--text-2);font-size:10px;opacity:0;font-weight:600}
  .bar:hover .bar-label{opacity:1} .bar:hover path{opacity:.85}
  table{border-collapse:collapse;width:100%;max-width:760px} td,th{padding:6px 10px;text-align:left;border-bottom:1px solid var(--border);font-size:13px}
  th{color:var(--text-3);font-weight:600;font-size:12px} .num{text-align:right;font-variant-numeric:tabular-nums}
  .proj{font-weight:600} .muted{color:var(--text-3);font-size:12px}
  #filter{width:100%;max-width:420px;padding:8px 12px;border:1px solid var(--border);border-radius:8px;
    background:var(--surface-2);color:var(--text-1);font:inherit;margin-bottom:12px}
  .row{display:flex;gap:10px;padding:10px 0;border-bottom:1px solid var(--border);align-items:flex-start}
  .chip{font-size:11px;font-weight:650;padding:2px 8px;border-radius:99px;flex:none;margin-top:2px;color:var(--text-1)}
  .chip-turn{background:var(--chip-turn-bg)} .chip-summary{background:var(--chip-sum-bg)} .chip-prompt{background:var(--surface-2);border:1px solid var(--border)}
  .row-head{display:flex;gap:10px;justify-content:space-between;margin-bottom:2px}
  .row-text{color:var(--text-2)} .row-extra{margin-top:2px}
  footer{margin-top:30px;color:var(--text-3);font-size:12px}
</style></head><body>
<h1>Total Recall — memory dashboard</h1>
<p class="sub">Generated ${esc(d.generatedAt)}${d.watch ? ' · live (refreshes every 5s while the watcher runs)' : ` · regenerate with <code>node src/cli.mjs viewer</code>`}</p>
<div class="tiles">${tiles}</div>
<div class="checks">${checks}</div>
<h2>Captured turns per day (last 14 days, UTC)</h2>
${barChart(d.daily)}
<h2>Projects</h2>
<table><tr><th>Project</th><th class="num">Turns</th><th class="num">Sessions</th><th>Last activity</th></tr>${projRows}</table>
<h2>Recent activity</h2>
<input id="filter" placeholder="Filter by project or text…" oninput="
  const q=this.value.toLowerCase();
  document.querySelectorAll('.row').forEach(r=>r.style.display=r.dataset.text.includes(q)?'':'none')">
<div id="feed">${feed}</div>
<footer>Total Recall · no daemon, no port — this page is a static file at ~/.recall/viewer.html · data dir: ${esc(d.dataDir)}</footer>
</body></html>`;
}
