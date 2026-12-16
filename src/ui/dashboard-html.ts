// `heijunka ui` dashboard: one self-contained HTML document (inline CSS + JS, system fonts, no CDN).
// It reads `GET /api/snapshot` once, then follows `GET /api/events` (SSE frames of FleetDashboardSnapshot,
// see ./types.ts). The client script is plain ES2017 kept in a raw string: it must not contain
// backticks or dollar-brace sequences, because the page is a String.raw template. Keep HTML/CSS ASCII
// (use entities such as &middot;): Bun rewrites non-ASCII in raw templates to literal \uXXXX text, which
// only stays correct inside the script's string literals.

const DEFAULT_TITLE = "heijunka · Fleet & Swarm Control";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

export function renderDashboardHtml(opts?: { title?: string }): string {
  const title = escapeHtml(opts?.title ?? DEFAULT_TITLE);
  return PAGE.replace(/__TITLE__/g, () => title);
}

const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>__TITLE__</title>
<style>
:root{
  --bg:#090b10; --bg2:#0c0f16; --panel:#111520; --panel2:#141927; --line:#1f2738; --line2:#2a3449;
  --text:#e6ebf5; --dim:#aab3c5; --muted:#6f7a90; --faint:#454f63;
  --cyan:#38e1ff; --emerald:#34d399; --amber:#fbbf24; --coral:#ff6b6b; --violet:#a78bfa; --indigo:#818cf8; --gold:#f5c542; --teal:#2dd4bf;
  --sans:ui-sans-serif,-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Inter,Roboto,"Helvetica Neue",Arial,sans-serif;
  --mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Monaco,Consolas,"JetBrains Mono","Liberation Mono",monospace;
}
*{box-sizing:border-box}
html,body{margin:0;height:100%;overflow:hidden}
body{background:radial-gradient(1100px 640px at 18% -12%,rgba(56,225,255,.065),transparent 60%),radial-gradient(900px 620px at 104% 112%,rgba(167,139,250,.06),transparent 60%),var(--bg);color:var(--text);font:13px/1.45 var(--sans);-webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums}
button,input{font:inherit;color:inherit}
.mono{font-family:var(--mono)}
#app{display:grid;grid-template-rows:auto 1fr;height:100vh;width:100vw;overflow-x:hidden}

/* ---------- top bar ---------- */
header{border-bottom:1px solid var(--line);background:linear-gradient(180deg,rgba(17,21,32,.92),rgba(12,15,22,.86));backdrop-filter:blur(12px);position:relative;z-index:5;max-width:100vw}
.bar1{display:flex;align-items:stretch;gap:12px;padding:8px 14px 7px;min-width:0}
.brand{display:flex;align-items:center;gap:9px;min-width:165px;flex:none}
.brand svg{flex:none;filter:drop-shadow(0 0 10px rgba(56,225,255,.35))}
.bt{font-weight:650;letter-spacing:.01em;font-size:14px}
.bs{color:var(--muted);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:185px}
.kpis{display:flex;flex:1;gap:0;min-width:0;overflow:hidden;border:1px solid var(--line);border-radius:12px;background:rgba(9,11,16,.5)}
.kpi{flex:1;min-width:0;padding:6px 10px;border-left:1px solid var(--line)}
.kpi:first-child{border-left:0}
.kl{font-size:9.5px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kv{font-size:18px;font-weight:620;line-height:1.25;white-space:nowrap;letter-spacing:-.01em}
.kv .of{color:var(--muted);font-weight:500;font-size:12.5px}
.ks{font-size:10px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kpi.ok .kv{color:var(--text)} .kpi.warn .kv{color:var(--amber)} .kpi.crit .kv{color:var(--coral)} .kpi.good .kv{color:var(--emerald)}
.conn{display:flex;align-items:center;gap:8px;padding:0 2px 0 4px;min-width:116px;flex:none}
.conn .dot{width:10px;height:10px;border-radius:50%;background:var(--cyan);box-shadow:0 0 0 0 rgba(56,225,255,.5);flex:none;transition:background .3s}
.conn.live .dot{background:var(--emerald);animation:ring 2.4s infinite}
.conn.retry .dot{background:var(--amber);animation:blink 1s infinite}
.conn.paused .dot{background:var(--violet)}
.conn.beat .dot{transform:scale(1.35)}
.conn .dot{transition:transform .25s,background .3s}
.cl{font-size:10px;letter-spacing:.12em;font-weight:650}
.conn.live .cl{color:var(--emerald)} .conn.retry .cl{color:var(--amber)} .conn.paused .cl{color:var(--violet)} .conn.connecting .cl{color:var(--cyan)}
.cs{font-size:10.5px;color:var(--muted);white-space:nowrap}
@keyframes ring{0%{box-shadow:0 0 0 0 rgba(52,211,153,.55)}70%{box-shadow:0 0 0 9px rgba(52,211,153,0)}100%{box-shadow:0 0 0 0 rgba(52,211,153,0)}}
@keyframes blink{50%{opacity:.35}}
.bar2{display:flex;align-items:center;gap:10px;padding:0 18px 9px}
.tabs{display:flex;gap:4px;padding:3px;border:1px solid var(--line);border-radius:11px;background:rgba(9,11,16,.55)}
.tabs button{display:flex;align-items:center;gap:7px;border:0;background:none;padding:5px 12px 5px 7px;border-radius:8px;color:var(--dim);cursor:pointer;font-size:12.5px;transition:background .15s,color .15s}
.tabs button:hover{color:var(--text);background:rgba(255,255,255,.035)}
.tabs button.on{color:var(--text);background:linear-gradient(180deg,rgba(56,225,255,.14),rgba(56,225,255,.05));box-shadow:inset 0 0 0 1px rgba(56,225,255,.28),0 0 18px -6px rgba(56,225,255,.5)}
kbd{font-family:var(--mono);font-size:10px;min-width:18px;height:18px;display:inline-grid;place-items:center;border:1px solid var(--line2);border-bottom-width:2px;border-radius:5px;color:var(--muted);background:var(--bg2)}
.tabs button.on kbd{color:var(--cyan);border-color:rgba(56,225,255,.4)}
.spacer{flex:1}
.search{position:relative;display:flex;align-items:center}
.search svg{position:absolute;left:9px;opacity:.55;pointer-events:none}
.search input{width:240px;height:30px;padding:0 30px 0 30px;border-radius:9px;border:1px solid var(--line);background:rgba(9,11,16,.7);outline:none;font-size:12.5px;transition:border-color .15s,box-shadow .15s}
.search input:focus{border-color:rgba(56,225,255,.45);box-shadow:0 0 0 3px rgba(56,225,255,.1)}
.search kbd{position:absolute;right:7px}
.btn{height:30px;display:inline-flex;align-items:center;gap:7px;padding:0 12px;border-radius:9px;border:1px solid var(--line);background:rgba(17,21,32,.9);cursor:pointer;font-size:12.5px;color:var(--dim);transition:border-color .15s,color .15s,background .15s}
.btn:hover{color:var(--text);border-color:var(--line2)}
.btn.on{color:var(--violet);border-color:rgba(167,139,250,.45);background:rgba(167,139,250,.08)}
.btn .cnt{font-family:var(--mono);font-size:10.5px;color:var(--violet)}

/* ---------- views ---------- */
main{position:relative;overflow:hidden;min-height:0}
.view{position:absolute;inset:0;display:none}
.view.on{display:block}
.view canvas{display:block;width:100%;height:100%;cursor:grab}
.view canvas.grabbing{cursor:grabbing}
.view canvas.pointing{cursor:pointer}
.scroll{overflow:auto;padding:18px 20px 48px;scrollbar-color:var(--line2) transparent}
.ovl{position:absolute;z-index:2;display:flex;gap:6px;flex-wrap:wrap;align-items:center;pointer-events:none}
.ovl > *{pointer-events:auto}
.ovl.tl{top:14px;left:16px;max-width:calc(100% - 440px)}
.ovl.bl{bottom:14px;left:16px}
.ovl.br{bottom:14px;right:16px;color:var(--muted);font-size:11px}
.chip{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border-radius:999px;border:1px solid var(--line);background:rgba(13,16,24,.82);backdrop-filter:blur(8px);color:var(--dim);font-size:11.5px;cursor:pointer;user-select:none;transition:border-color .15s,color .15s,opacity .15s}
.chip:hover{color:var(--text);border-color:var(--line2)}
.chip i{width:8px;height:8px;border-radius:50%;display:inline-block}
.chip.off{opacity:.42}
.chip.off i{background:transparent!important;box-shadow:inset 0 0 0 1.5px var(--muted)}
.chip.sel{color:var(--text);border-color:rgba(56,225,255,.45);background:rgba(56,225,255,.1)}
.sep{width:1px;height:18px;background:var(--line2);margin:0 4px}
.legend{display:flex;gap:12px;flex-wrap:wrap;padding:7px 12px;border-radius:10px;border:1px solid var(--line);background:rgba(13,16,24,.78);backdrop-filter:blur(8px);font-size:11px;color:var(--dim)}
.legend span{display:inline-flex;align-items:center;gap:6px}
.legend i{width:9px;height:9px;display:inline-block;border-radius:50%}
.empty{position:absolute;inset:0;display:none;place-items:center;text-align:center;color:var(--muted);pointer-events:none}
.empty b{display:block;color:var(--dim);font-weight:560;font-size:14px;margin-bottom:4px}

/* ---------- inspector ---------- */
.insp{position:absolute;top:12px;right:12px;bottom:12px;width:388px;max-width:calc(100% - 24px);z-index:4;display:flex;flex-direction:column;border:1px solid var(--line2);border-radius:16px;background:linear-gradient(180deg,rgba(20,25,39,.92),rgba(13,16,25,.94));backdrop-filter:blur(16px);box-shadow:0 24px 60px -20px rgba(0,0,0,.8),0 0 0 1px rgba(255,255,255,.02) inset;transform:translateX(calc(100% + 28px));transition:transform .28s cubic-bezier(.2,.8,.2,1);overflow:hidden}
.insp.open{transform:none}
.ih{padding:14px 16px 12px;border-bottom:1px solid var(--line);display:flex;gap:12px;align-items:flex-start}
.ih .glyph{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;flex:none}
.ih h3{margin:0;font-size:15px;font-weight:620;word-break:break-word}
.ih .sub{color:var(--muted);font-size:11.5px;margin-top:1px}
.ix{margin-left:auto;border:0;background:none;color:var(--muted);cursor:pointer;font-size:18px;line-height:1;padding:2px 4px;border-radius:6px}
.ix:hover{color:var(--text);background:rgba(255,255,255,.05)}
.ib{overflow:auto;padding:4px 16px 18px;flex:1}
.is{margin-top:14px}
.is h4{margin:0 0 7px;font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);font-weight:600;display:flex;justify-content:space-between}
.kvg{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;font-size:12px}
.kvg dt{color:var(--muted)}
.kvg dd{margin:0;text-align:right;font-family:var(--mono);font-size:11.5px;word-break:break-all}
.lrow{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;font-size:12px;cursor:pointer}
.lrow:hover{background:rgba(255,255,255,.04)}
.lrow i{width:7px;height:7px;border-radius:50%;flex:none}
.lrow .t{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lrow .m{color:var(--muted);font-size:11px;font-family:var(--mono)}
.iact{display:flex;gap:6px;margin-top:14px;flex-wrap:wrap}

/* ---------- pills / badges ---------- */
.pill{display:inline-flex;align-items:center;gap:5px;height:19px;padding:0 7px;border-radius:999px;font-size:10.5px;font-weight:560;letter-spacing:.02em;border:1px solid currentColor;white-space:nowrap}
.pill.solid{border-color:transparent}
.tone-cyan{color:var(--cyan)} .tone-emerald{color:var(--emerald)} .tone-amber{color:var(--amber)} .tone-coral{color:var(--coral)} .tone-violet{color:var(--violet)} .tone-indigo{color:var(--indigo)} .tone-gold{color:var(--gold)} .tone-teal{color:var(--teal)} .tone-muted{color:var(--muted)}
.bg-cyan{background:rgba(56,225,255,.1)} .bg-emerald{background:rgba(52,211,153,.1)} .bg-amber{background:rgba(251,191,36,.1)} .bg-coral{background:rgba(255,107,107,.1)} .bg-violet{background:rgba(167,139,250,.1)} .bg-gold{background:rgba(245,197,66,.1)} .bg-muted{background:rgba(111,122,144,.1)} .bg-indigo{background:rgba(129,140,248,.1)} .bg-teal{background:rgba(45,212,191,.1)}

/* ---------- panels ---------- */
.panel{border:1px solid var(--line);border-radius:14px;background:linear-gradient(180deg,rgba(20,25,39,.75),rgba(17,21,32,.75));box-shadow:0 1px 0 rgba(255,255,255,.025) inset;padding:14px 16px;min-width:0}
.ph{display:flex;align-items:center;gap:10px;margin-bottom:12px;flex-wrap:wrap}
.ph h2{margin:0;font-size:11px;letter-spacing:.11em;text-transform:uppercase;color:var(--dim);font-weight:640}
.ph .note{color:var(--muted);font-size:11.5px}
.ph .r{margin-left:auto;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.stack{display:grid;gap:16px}
.g2{display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:16px}
.g3{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:16px}
.sec-title{font-size:11px;letter-spacing:.11em;text-transform:uppercase;color:var(--dim);font-weight:640;margin:6px 2px -4px}
.muted{color:var(--muted)}
.nil{color:var(--muted);font-size:12px;padding:14px 2px;text-align:center}
.lg{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--dim)}
.lg i{width:9px;height:9px;border-radius:3px;display:inline-block}

/* gantt */
.gantt svg{display:block;width:100%}
.gantt .bar{cursor:default}
.gantt .run{animation:breathe 1.8s ease-in-out infinite}
@keyframes breathe{50%{opacity:.62}}
.gantt text{font-family:var(--sans)}

/* host cards */
.hostgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:16px}
.hc{position:relative;overflow:hidden}
.hc::before{content:"";position:absolute;inset:0 0 auto 0;height:2px;background:var(--accent,var(--cyan));opacity:.65}
.hc .top{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.hc .nm{font-size:15px;font-weight:640}
.hc .meta{color:var(--muted);font-size:11px}
.hc .r{margin-left:auto;display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.sparks{display:grid;grid-template-columns:1fr 1fr;gap:10px 14px}
.sp .h{display:flex;justify-content:space-between;align-items:baseline;font-size:10.5px;color:var(--muted);text-transform:uppercase;letter-spacing:.07em}
.sp .v{font-size:14px;color:var(--text);font-weight:600;letter-spacing:0;text-transform:none}
.sp svg{display:block;margin-top:3px}
.sp .rng{font-size:10px;color:var(--faint);font-family:var(--mono)}
.spark-empty{height:30px;margin-top:3px;border-radius:6px;border:1px dashed var(--line);display:grid;place-items:center;color:var(--faint);font-size:10.5px}
.hrow{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}
.badge{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:6px;font-size:10.5px;background:rgba(255,255,255,.04);border:1px solid var(--line);color:var(--dim)}
.badge.off{color:var(--faint);text-decoration:line-through;text-decoration-color:rgba(111,122,144,.5)}
.gov{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:6px 14px;margin-top:10px}
.gv{font-size:11px}
.gv .h{display:flex;justify-content:space-between;color:var(--muted)}
.gv .h b{color:var(--text);font-weight:600;font-family:var(--mono);font-size:11px}
.seg{display:flex;gap:2px;margin-top:3px}
.seg i{flex:1;height:5px;border-radius:2px;background:rgba(255,255,255,.07)}
.seg i.f{background:var(--emerald)}
.seg.lim i.f{background:var(--amber)}
.seg i.x{background:rgba(255,107,107,.25)}
.slots{display:flex;gap:3px;flex-wrap:wrap;margin-top:4px}
.slots i{width:12px;height:12px;border-radius:3px;border:1px solid rgba(45,212,191,.5)}
.slots i.u{background:var(--teal);box-shadow:0 0 8px -1px rgba(45,212,191,.7)}
.procs{margin-top:10px;font-size:11px;width:100%;border-collapse:collapse}
.procs td{padding:3px 0;border-top:1px solid rgba(31,39,56,.6)}
.procs td.c{font-family:var(--mono);color:var(--dim);max-width:200px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.procs td.n{text-align:right;font-family:var(--mono);color:var(--muted);padding-left:10px;white-space:nowrap}
.sub-h{font-size:10px;letter-spacing:.09em;text-transform:uppercase;color:var(--muted);margin-top:12px}

/* bars */
.bars{display:grid;gap:5px}
.br-row{display:grid;grid-template-columns:minmax(90px,150px) 1fr 62px;gap:10px;align-items:center;font-size:11.5px}
.br-row .l{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dim)}
.br-row .l small{color:var(--muted);font-family:var(--mono);margin-left:4px}
.br-row .tr{position:relative;height:14px;border-radius:4px;background:rgba(255,255,255,.035)}
.br-row .fl{position:absolute;left:0;top:0;bottom:0;border-radius:4px}
.br-row .bl{position:absolute;top:-3px;bottom:-3px;width:0;border-left:1px dashed rgba(230,235,245,.45)}
.br-row .v{text-align:right;font-family:var(--mono);font-size:11px;color:var(--text)}
a.br-row{text-decoration:none;color:inherit}
a.br-row:hover .l{color:var(--text)}
.speed{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:8px;font-size:11.5px;font-weight:600}
.speed small{font-weight:500;color:var(--dim);font-family:var(--mono)}

/* tables */
.tw{overflow:auto;max-height:520px;border-radius:10px;border:1px solid var(--line)}
table.t{width:100%;border-collapse:collapse;font-size:11.5px}
table.t th{position:sticky;top:0;background:#121724;text-align:left;font-weight:600;color:var(--muted);font-size:10px;letter-spacing:.08em;text-transform:uppercase;padding:8px 10px;border-bottom:1px solid var(--line);white-space:nowrap;cursor:pointer;user-select:none}
table.t th:hover{color:var(--text)}
table.t th.s{color:var(--cyan)}
table.t td{padding:6px 10px;border-bottom:1px solid rgba(31,39,56,.55);white-space:nowrap}
table.t tr:hover td{background:rgba(255,255,255,.022)}
table.t td.n{text-align:right;font-family:var(--mono)}
table.t td.c{font-family:var(--mono);max-width:340px;overflow:hidden;text-overflow:ellipsis;color:var(--dim)}
table.t td.w{white-space:normal;min-width:180px;color:var(--dim)}
.minibar{display:inline-block;height:4px;border-radius:2px;background:var(--cyan);vertical-align:middle;margin-right:6px;opacity:.75}

/* diagnose */
.sevs{display:flex;gap:12px;flex-wrap:wrap}
.sevc{flex:1;min-width:150px;padding:12px 14px;border-radius:12px;border:1px solid var(--line);background:rgba(9,11,16,.45)}
.sevc .n{font-size:26px;font-weight:650;line-height:1.1}
.sevc .l{font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}
.fgrp{display:grid;gap:10px}
.fgh{display:flex;align-items:center;gap:8px;font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;font-weight:650;margin-top:6px}
.fgh::after{content:"";flex:1;height:1px;background:var(--line)}
.fc{position:relative;padding:12px 14px 12px 18px;border-radius:12px;border:1px solid var(--line);background:rgba(9,11,16,.42);overflow:hidden}
.fc::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--acc)}
.fc .h{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.fc .ti{font-weight:600;font-size:13px}
.fc .de{color:var(--dim);font-size:12px;margin-top:4px}
.fc .rec{margin-top:8px;font-size:12px;color:var(--text);padding:7px 10px;border-radius:8px;background:rgba(56,225,255,.05);border:1px solid rgba(56,225,255,.14);display:flex;gap:8px}
.fc .rec b{color:var(--cyan);font-weight:600}
.okb{display:flex;align-items:center;gap:10px;padding:14px;border-radius:12px;border:1px solid rgba(52,211,153,.25);background:rgba(52,211,153,.06);color:var(--emerald)}
.feed{display:grid;gap:2px;max-height:460px;overflow:auto}
.fe{display:grid;grid-template-columns:64px 1fr;gap:10px;padding:7px 8px;border-radius:8px;font-size:12px}
.fe:hover{background:rgba(255,255,255,.025)}
.fe .tm{font-family:var(--mono);font-size:10.5px;color:var(--muted);padding-top:2px}
.fe .hd{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.fe .hd b{font-weight:600}
.fe .rs{color:var(--dim);margin-top:2px}
.fe .dt{font-family:var(--mono);font-size:10.5px;color:var(--muted);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.heat{display:grid;gap:3px;font-size:11px;overflow:auto}
.heat .hcell{height:26px;border-radius:5px;display:grid;place-items:center;font-family:var(--mono);font-size:10.5px;color:var(--text)}
.heat .hl{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dim);padding-right:6px;align-self:center}
.heat .hh{color:var(--muted);font-size:10px;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;align-self:end;padding-bottom:2px}

/* tooltip */
#tip{position:fixed;z-index:50;pointer-events:none;max-width:320px;padding:9px 11px;border-radius:10px;border:1px solid var(--line2);background:rgba(14,18,28,.96);backdrop-filter:blur(10px);box-shadow:0 14px 40px -12px rgba(0,0,0,.8);font-size:11.5px;color:var(--dim);opacity:0;transform:translateY(4px);transition:opacity .12s,transform .12s}
#tip.on{opacity:1;transform:none}
#tip b{color:var(--text);font-weight:600}
#tip .tk{display:grid;grid-template-columns:auto 1fr;gap:2px 12px;margin-top:5px}
#tip .tk span:nth-child(odd){color:var(--muted)}
#tip .tk span:nth-child(even){text-align:right;font-family:var(--mono);color:var(--text)}
::-webkit-scrollbar{width:10px;height:10px}
::-webkit-scrollbar-thumb{background:var(--line2);border-radius:10px;border:2px solid var(--bg)}
::-webkit-scrollbar-track{background:transparent}
@media (max-width:1100px){.kpi:nth-child(n+7){display:none}.search input{width:200px}}
@media (max-width:820px){.kpis{display:none}.bar2{flex-wrap:wrap}.ovl.tl{max-width:calc(100% - 32px)}}
</style>
</head>
<body>
<div id="app">
<header>
  <div class="bar1">
    <div class="brand">
      <svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#38e1ff"/><stop offset="1" stop-color="#a78bfa"/></linearGradient></defs><path d="M16 2.5 27.7 9.25v13.5L16 29.5 4.3 22.75V9.25Z" fill="none" stroke="url(#lg)" stroke-width="1.8"/><circle cx="16" cy="16" r="3.2" fill="#38e1ff"/><path d="M16 12.8V7.5M18.8 17.6l4.6 2.6M13.2 17.6l-4.6 2.6" stroke="url(#lg)" stroke-width="1.6" stroke-linecap="round"/></svg>
      <div><div class="bt">heijunka <span class="muted mono" id="ver" style="font-size:10.5px;font-weight:500"></span></div><div class="bs" id="subtitle">__TITLE__</div></div>
    </div>
    <div class="kpis">
      <div class="kpi" id="k-hosts"><div class="kl">Online Hosts</div><div class="kv">&mdash;</div><div class="ks">&nbsp;</div></div>
      <div class="kpi" id="k-cores"><div class="kl">Total Cores</div><div class="kv">&mdash;</div><div class="ks">&nbsp;</div></div>
      <div class="kpi" id="k-ram"><div class="kl">RAM Free</div><div class="kv">&mdash;</div><div class="ks">&nbsp;</div></div>
      <div class="kpi" id="k-agents"><div class="kl">Active Agents</div><div class="kv">&mdash;</div><div class="ks">&nbsp;</div></div>
      <div class="kpi" id="k-leases"><div class="kl">Active Leases</div><div class="kv">&mdash;</div><div class="ks">&nbsp;</div></div>
      <div class="kpi" id="k-warm"><div class="kl">Warm-Pool Hit</div><div class="kv">&mdash;</div><div class="ks">&nbsp;</div></div>
      <div class="kpi" id="k-ref"><div class="kl">Refusals / hr</div><div class="kv">&mdash;</div><div class="ks">&nbsp;</div></div>
    </div>
    <div class="conn connecting" id="conn"><span class="dot"></span><div><div class="cl" id="conn-l">CONNECTING</div><div class="cs" id="conn-s">opening stream&hellip;</div></div></div>
  </div>
  <div class="bar2">
    <nav class="tabs" id="tabs">
      <button data-v="1" class="on"><kbd>1</kbd>Graph</button>
      <button data-v="2"><kbd>2</kbd>3D Space</button>
      <button data-v="3"><kbd>3</kbd>Flow &amp; Metrics</button>
      <button data-v="4"><kbd>4</kbd>Diagnose &amp; Tune</button>
      <button data-v="5"><kbd>5</kbd>Work &amp; Projects</button>
    </nav>
    <div class="spacer"></div>
    <label class="search"><svg width="14" height="14" viewBox="0 0 16 16"><circle cx="7" cy="7" r="5" fill="none" stroke="#aab3c5" stroke-width="1.6"/><path d="m11 11 3.5 3.5" stroke="#aab3c5" stroke-width="1.6" stroke-linecap="round"/></svg><input id="q" type="search" placeholder="Filter hosts, agents, leases, tasks&hellip;" autocomplete="off" spellcheck="false"><kbd>/</kbd></label>
    <button class="btn" id="pause" title="Pause / resume the live stream (P)"><svg width="12" height="12" viewBox="0 0 12 12" id="pause-ic"><rect x="2" y="1.5" width="2.6" height="9" rx="1" fill="currentColor"/><rect x="7.4" y="1.5" width="2.6" height="9" rx="1" fill="currentColor"/></svg><span id="pause-l">Pause</span><span class="cnt" id="pause-n"></span></button>
  </div>
</header>
<main id="views">
  <section class="view on" id="view-1">
    <canvas id="gcv"></canvas>
    <div class="ovl tl" id="edge-toggles"></div>
    <div class="ovl bl"><div class="legend" id="g-legend"></div></div>
    <div class="ovl br" id="g-stats"></div>
    <div class="empty" id="g-empty"><div><b>No graph nodes yet</b>Waiting for the first fleet snapshot.</div></div>
  </section>
  <section class="view" id="view-2">
    <canvas id="tcv"></canvas>
    <div class="ovl tl" id="presets"></div>
    <div class="ovl bl"><div class="legend" id="t-legend"></div></div>
    <div class="ovl br">drag to orbit &middot; scroll to zoom &middot; click to inspect</div>
    <div class="empty" id="t-empty"><div><b>No hosts in this snapshot</b>Platforms appear once a host reports in.</div></div>
  </section>
  <section class="view scroll" id="view-3"></section>
  <section class="view scroll" id="view-4"></section>
  <section class="view scroll" id="view-5"></section>
  <aside class="insp" id="insp" aria-label="Inspector">
    <div class="ih" id="insp-h"></div>
    <div class="ib" id="insp-b"></div>
  </aside>
</main>
</div>
<div id="tip"></div>
<script>
(function () {
'use strict';

/* ================= constants ================= */
var C = { bg:'#090b10', panel:'#111520', line:'#1f2738', text:'#e6ebf5', dim:'#aab3c5', muted:'#6f7a90', faint:'#454f63',
  cyan:'#38e1ff', emerald:'#34d399', amber:'#fbbf24', coral:'#ff6b6b', violet:'#a78bfa', indigo:'#818cf8', gold:'#f5c542', teal:'#2dd4bf' };
var SANS = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Inter, Roboto, sans-serif';
var MONO = 'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace';
var EDGE_KINDS = ['mesh', 'lease', 'task', 'mail', 'landq', 'refusal', 'warm_pool'];
var EDGE_COLOR = { mesh:C.cyan, lease:C.emerald, task:C.indigo, mail:C.violet, landq:C.gold, refusal:C.coral, warm_pool:C.teal };
var EDGE_REST = { mesh:300, lease:72, task:84, mail:150, landq:96, refusal:170, warm_pool:72 };
var STATUS_COLOR = { active:C.cyan, working:C.emerald, waiting:C.indigo, landing:C.gold, warn:C.amber, critical:C.coral, idle:C.muted, done:'#4b5568' };
var KIND_COLOR = { host:C.cyan, repo:C.teal, coordinator:C.violet, swarm:C.violet, agent:C.cyan, lease:C.emerald, task:C.indigo, landq:C.gold };
var KIND_R = { host:24, repo:13, coordinator:14, swarm:13, agent:8, lease:8, task:6, landq:12 };
var KIND_CHARGE = { host:3.2, repo:1.7, coordinator:1.5, swarm:1.4, agent:0.8, lease:0.75, task:0.7, landq:1.1 };
var GANTT_COLOR = { gate:C.gold, heavy:C.coral, check:C.cyan, sim:C.violet, agent:C.emerald, landq:C.gold, dev:C.teal };
var SEV = { critical:{ l:'CRIT', c:C.coral, tone:'coral' }, warn:{ l:'WARN', c:C.amber, tone:'amber' }, info:{ l:'INFO', c:C.cyan, tone:'cyan' } };
var VIEW_HASH = { 1:'graph', 2:'space', 3:'flow', 4:'tune', 5:'work' };

var S = {
  snap: null, pending: null, pendingCount: 0, paused: false, view: 1, filter: '', selected: null,
  edgeOn: { mesh:true, lease:true, task:true, mail:true, landq:true, refusal:true, warm_pool:true },
  conn: 'connecting', lastFrameAt: 0, retryAt: 0, dirty: { 3:true, 4:true, 5:true }, sort: { key:'ts', dir:-1 }
};
var TIPS = {};

/* ================= helpers ================= */
function $(id) { return document.getElementById(id); }
function arr(v) { return Array.isArray(v) ? v : []; }
function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;';
  });
}
function rgba(hex, a) { var n = parseInt(hex.slice(1), 16); return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')'; }
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function pad(n) { return n < 10 ? '0' + n : String(n); }
function fx(n, d) { return n == null || !isFinite(n) ? '—' : Number(n).toFixed(d || 0); }
function fmtMs(ms) {
  if (ms == null || !isFinite(ms)) return '—';
  if (ms < 1000) return Math.round(ms) + 'ms';
  var s = ms / 1000; if (s < 60) return s.toFixed(s < 10 ? 1 : 0) + 's';
  var m = Math.floor(s / 60); s = Math.round(s % 60);
  if (m < 60) return m + 'm' + (s ? ' ' + pad(s) + 's' : '');
  return Math.floor(m / 60) + 'h ' + pad(m % 60) + 'm';
}
function fmtS(s) { return s == null ? '—' : fmtMs(s * 1000); }
function fmtMb(mb) { if (mb == null || !isFinite(mb)) return '—'; return mb >= 1024 ? (mb / 1024).toFixed(1) + 'G' : Math.round(mb) + 'M'; }
function ago(ts) {
  if (!ts) return '—';
  var d = (Date.now() - ts) / 1000; if (d < 0) d = 0;
  if (d < 4) return 'just now'; if (d < 60) return Math.round(d) + 's ago';
  if (d < 3600) return Math.round(d / 60) + 'm ago'; if (d < 86400) return Math.round(d / 3600) + 'h ago';
  return Math.round(d / 86400) + 'd ago';
}
function clock(ts) { var d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
function hm(ts) { var d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
function parseTs(v) { if (typeof v === 'number') return v; var t = Date.parse(v || ''); return isFinite(t) ? t : 0; }
function hash(s) { var h = 2166136261; for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967295; }
function match(text) { return !S.filter || String(text).toLowerCase().indexOf(S.filter) >= 0; }
function nodeText(n) { return n.id + ' ' + n.label + ' ' + (n.sublabel || '') + ' ' + (n.host || '') + ' ' + (n.group || '') + ' ' + n.kind + ' ' + n.status; }
function loadColor(lpc) { return lpc >= 1.2 ? C.coral : lpc >= 0.85 ? C.amber : lpc >= 0.5 ? C.cyan : C.emerald; }
function median(xs) { if (!xs.length) return 0; var s = xs.slice().sort(function (a, b) { return a - b; }); return s[Math.floor(s.length / 2)]; }
function pill(text, tone, solid) { return '<span class="pill tone-' + tone + (solid ? ' solid bg-' + tone : '') + '">' + esc(text) + '</span>'; }
function tipKV(title, rows) {
  var h = '<b>' + esc(title) + '</b><div class="tk">';
  rows.forEach(function (r) { if (r[1] != null && r[1] !== '') h += '<span>' + esc(r[0]) + '</span><span>' + esc(r[1]) + '</span>'; });
  return h + '</div>';
}
function hostCard(name) { var hs = S.snap ? S.snap.hosts : []; for (var i = 0; i < hs.length; i++) if (hs[i].name === name) return hs[i]; return null; }
function graphNode(id) { var ns = S.snap ? S.snap.graph.nodes : []; for (var i = 0; i < ns.length; i++) if (ns[i].id === id) return ns[i]; return null; }
function hostStatus(h) { if (!h.reachable) return 'critical'; if (h.pressure === 'critical' || h.loadPerCore >= 1.2) return 'critical'; if (h.pressure === 'warn' || h.loadPerCore >= 0.85 || h.swapPagesS > 50) return 'warn'; return 'active'; }

function normalize(d) {
  d = d || {};
  d.at = d.at || Date.now();
  d.fleet = d.fleet || {};
  ['hostsOnline', 'hostsTotal', 'totalCores', 'totalMemGb', 'availMemGb', 'totalAgents', 'activeLeases', 'refusalsLastHour'].forEach(function (k) { d.fleet[k] = num(d.fleet[k]); });
  if (typeof d.fleet.warmPoolHitRate !== 'number') d.fleet.warmPoolHitRate = null;
  d.hosts = arr(d.hosts);
  d.graph = d.graph || {}; d.graph.nodes = arr(d.graph.nodes); d.graph.edges = arr(d.graph.edges);
  ['gantt', 'governors', 'tuneEvents', 'refusals', 'runMetrics', 'landq', 'staticChecks', 'tasks', 'instances', 'liveAgents', 'ciRuns'].forEach(function (k) { d[k] = arr(d[k]); });
  d.diagnose = d.diagnose || {};
  d.diagnose.findings = arr(d.diagnose.findings);
  d.diagnose.summary = d.diagnose.summary || { critical:0, warn:0, info:0 };
  d.hosts.forEach(function (h) {
    h.samples = arr(h.samples).slice().sort(function (a, b) { return a.ts - b.ts; });
    h.leases = arr(h.leases); h.topProcs = arr(h.topProcs); h.admits = arr(h.admits);
    h.capabilities = h.capabilities || {}; h.configuredCaps = h.configuredCaps || {}; h.governorCaps = h.governorCaps || {};
    h.warmPool = h.warmPool || { used:0, total:0, repos:0 };
    ['cores', 'load1', 'loadPerCore', 'memAvailGb', 'memTotalGb', 'swapGb', 'swapPagesS', 'agentProcs', 'simsBooted', 'queued', 'landingWaits'].forEach(function (k) { h[k] = num(h[k]); });
  });
  d.refusals.forEach(function (r) { r.hosts = arr(r.hosts); r.hosts.forEach(function (x) { x.causes = arr(x.causes); }); });
  return d;
}

/* ================= tooltip ================= */
var tipEl = $('tip');
function showTip(html, x, y) {
  tipEl.innerHTML = html; tipEl.classList.add('on');
  var w = tipEl.offsetWidth, h = tipEl.offsetHeight;
  var px = x + 14, py = y + 14;
  if (px + w > innerWidth - 8) px = x - w - 14;
  if (py + h > innerHeight - 8) py = y - h - 14;
  tipEl.style.left = Math.max(8, px) + 'px'; tipEl.style.top = Math.max(8, py) + 'px';
}
function hideTip() { tipEl.classList.remove('on'); }
document.addEventListener('mousemove', function (e) {
  if (e.target && e.target.tagName === 'CANVAS') return;
  var el = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (el && TIPS[el.getAttribute('data-tip')]) showTip(TIPS[el.getAttribute('data-tip')], e.clientX, e.clientY); else hideTip();
});

/* ================= header / KPIs ================= */
function kpi(id, value, sub, tone) {
  var el = $(id); el.className = 'kpi ' + (tone || 'ok');
  el.children[1].innerHTML = value; el.children[2].innerHTML = sub || '&nbsp;';
}
function renderHeader() {
  var s = S.snap, f = s.fleet;
  $('ver').textContent = s.version ? 'v' + s.version : '';
  kpi('k-hosts', f.hostsOnline + '<span class="of"> / ' + f.hostsTotal + '</span>', s.localHost ? 'local · ' + esc(s.localHost) : '', f.hostsOnline < f.hostsTotal ? (f.hostsOnline === 0 ? 'crit' : 'warn') : 'ok');
  var load = 0; s.hosts.forEach(function (h) { if (h.reachable) load += h.load1; });
  kpi('k-cores', String(f.totalCores), 'load ' + fx(load, 1) + ' · ' + (f.totalCores ? fx(load / f.totalCores, 2) : '—') + '/core', f.totalCores && load / f.totalCores >= 1 ? 'warn' : 'ok');
  var pct = f.totalMemGb ? f.availMemGb / f.totalMemGb : 0;
  kpi('k-ram', fx(f.availMemGb, 0) + '<span class="of"> GB</span>', 'of ' + fx(f.totalMemGb, 0) + ' GB · ' + Math.round(pct * 100) + '% free', f.totalMemGb && pct < 0.1 ? 'crit' : pct < 0.2 && f.totalMemGb ? 'warn' : 'ok');
  kpi('k-agents', String(f.totalAgents), s.instances.filter(function (i) { return i.alive; }).length + ' heijunka instances live', 'ok');
  var landing = 0; s.hosts.forEach(function (h) { h.leases.forEach(function (l) { if (l.landing) landing++; }); });
  kpi('k-leases', String(f.activeLeases), landing ? landing + ' landing' : 'none landing', 'ok');
  var wr = f.warmPoolHitRate;
  if (wr != null && wr > 1) wr = wr / 100;
  var slots = 0, used = 0; s.hosts.forEach(function (h) { slots += h.warmPool.total; used += h.warmPool.used; });
  kpi('k-warm', wr == null ? '—' : Math.round(wr * 100) + '<span class="of">%</span>', slots ? used + ' / ' + slots + ' slots busy' : 'no warm pool yet', wr == null ? 'ok' : wr >= 0.7 ? 'good' : wr < 0.3 ? 'warn' : 'ok');
  kpi('k-ref', String(f.refusalsLastHour), s.refusals.length ? 'last ' + ago(s.refusals[s.refusals.length - 1].at) : 'no refusals', f.refusalsLastHour > 10 ? 'crit' : f.refusalsLastHour > 0 ? 'warn' : 'good');
  renderConn();
}
function setConn(state) { S.conn = state; renderConn(); }
function renderConn() {
  var el = $('conn'), st = S.paused ? 'paused' : S.conn;
  el.className = 'conn ' + st + (el.classList.contains('beat') ? ' beat' : '');
  $('conn-l').textContent = st === 'live' ? 'LIVE' : st === 'retry' ? 'RECONNECTING' : st === 'paused' ? 'PAUSED' : 'CONNECTING';
  var sub;
  if (S.paused) sub = S.pendingCount ? S.pendingCount + ' frame' + (S.pendingCount === 1 ? '' : 's') + ' buffered' : 'stream held';
  else if (st === 'retry') sub = 'retry in ' + Math.max(0, Math.ceil((S.retryAt - Date.now()) / 1000)) + 's';
  else sub = S.snap ? 'updated ' + ago(S.lastFrameAt || S.snap.at) : 'opening stream…';
  $('conn-s').textContent = sub;
  $('pause-l').textContent = S.paused ? 'Resume' : 'Pause';
  $('pause-n').textContent = S.paused && S.pendingCount ? '+' + S.pendingCount : '';
  $('pause').classList.toggle('on', S.paused);
  $('pause-ic').innerHTML = S.paused ? '<path d="M3 1.5v9l7.5-4.5z" fill="currentColor"/>' : '<rect x="2" y="1.5" width="2.6" height="9" rx="1" fill="currentColor"/><rect x="7.4" y="1.5" width="2.6" height="9" rx="1" fill="currentColor"/>';
}
var beatTimer = 0;
function pulse() { var el = $('conn'); el.classList.add('beat'); clearTimeout(beatTimer); beatTimer = setTimeout(function () { el.classList.remove('beat'); }, 260); }

/* ================= data flow ================= */
function apply(d) {
  S.snap = normalize(d);
  if (!S.lastFrameAt) S.lastFrameAt = Date.now();
  renderHeader();
  syncGraph(S.snap);
  sync3d(S.snap);
  S.dirty[3] = true; S.dirty[4] = true; S.dirty[5] = true;
  renderVisible();
  if (S.selected) renderInspector();
  $('g-empty').style.display = S.snap.graph.nodes.length ? 'none' : 'grid';
  $('t-empty').style.display = S.snap.hosts.length ? 'none' : 'grid';
}
function receive(d) {
  S.lastFrameAt = Date.now(); pulse();
  if (S.paused) { S.pending = d; S.pendingCount++; renderConn(); return; }
  apply(d);
}
var es = null, backoff = 1000, retryTimer = 0;
function connect() {
  if (es) { try { es.close(); } catch (e) {} es = null; }
  if (S.conn !== 'retry') setConn('connecting');
  try { es = new EventSource('/api/events'); } catch (e) { scheduleRetry(); return; }
  es.onopen = function () { backoff = 1000; setConn('live'); };
  es.onmessage = function (ev) {
    var d; try { d = JSON.parse(ev.data); } catch (e) { return; }
    if (S.conn !== 'live') { backoff = 1000; setConn('live'); }
    receive(d);
  };
  es.onerror = function () { if (es) { es.close(); es = null; } setConn('retry'); scheduleRetry(); };
}
function scheduleRetry() {
  clearTimeout(retryTimer);
  var wait = backoff + Math.round(Math.random() * 400);
  backoff = Math.min(30000, backoff * 2);
  S.retryAt = Date.now() + wait; renderConn();
  retryTimer = setTimeout(connect, wait);
}
function togglePause() {
  S.paused = !S.paused;
  if (!S.paused && S.pending) { var p = S.pending; S.pending = null; S.pendingCount = 0; apply(p); }
  renderConn();
}

/* ================= views ================= */
function setView(v) {
  if (v === S.view) return;
  S.view = v;
  Array.prototype.forEach.call(document.querySelectorAll('#tabs button'), function (b) { b.classList.toggle('on', Number(b.getAttribute('data-v')) === v); });
  for (var i = 1; i <= 5; i++) $('view-' + i).classList.toggle('on', i === v);
  try { history.replaceState(null, '', '#' + VIEW_HASH[v]); } catch (e) {}
  hideTip();
  resizeCanvases();
  renderVisible();
}
function renderVisible() {
  if (!S.snap) return;
  if (S.view === 3 && S.dirty[3]) { renderFlow(); S.dirty[3] = false; }
  if (S.view === 4 && S.dirty[4]) { renderTune(); S.dirty[4] = false; }
  if (S.view === 5 && S.dirty[5]) { renderWork(); S.dirty[5] = false; }
}

/* ================= canvas sizing ================= */
function fitCanvas(cv, o) {
  var r = cv.getBoundingClientRect(), dpr = Math.min(2.5, window.devicePixelRatio || 1);
  if (!r.width || !r.height) return;
  var w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  o.W = r.width; o.H = r.height; o.dpr = dpr;
}
function resizeCanvases() {
  if (S.view === 1) { var first = !G.W; fitCanvas(G.cv, G); if (first && G.list.length) fitGraph(); }
  if (S.view === 2) fitCanvas(T.cv, T);
}

/* ======================================================================
   VIEW 1 · force graph
   ====================================================================== */
var G = { cv:$('gcv'), ctx:null, W:0, H:0, dpr:1, nodes:new Map(), list:[], edges:[], adj:new Map(),
  cam:{ k:1, tx:0, ty:0 }, alpha:1, alphaTarget:0.012, drag:null, hover:null, fitted:false };
G.ctx = G.cv.getContext('2d');

function gRadius(n) { return (KIND_R[n.kind] || 8) * Math.sqrt(clamp(n.weight || 1, 0.5, 3)); }
function syncGraph(d) {
  var byNode = {};
  d.graph.edges.forEach(function (e) { (byNode[e.source] = byNode[e.source] || []).push(e.target); (byNode[e.target] = byNode[e.target] || []).push(e.source); });
  var seen = new Set(), changed = 0, hostIdx = 0;
  var hostCount = d.graph.nodes.filter(function (n) { return n.kind === 'host'; }).length;
  d.graph.nodes.forEach(function (n) {
    seen.add(n.id);
    var g = G.nodes.get(n.id);
    if (n.kind === 'host') hostIdx++;
    if (g) { g.d = n; g.r = gRadius(n); return; }
    g = { id:n.id, d:n, x:0, y:0, vx:0, vy:0, pinned:false, r:gRadius(n), born:performance.now() };
    var nb = (byNode[n.id] || []).map(function (id) { return G.nodes.get(id); }).filter(Boolean)[0];
    if (!nb && n.host) nb = G.nodes.get('host:' + n.host);
    if (n.kind === 'host' && !nb) {
      var a = (hostIdx / Math.max(1, hostCount)) * Math.PI * 2 + hash(n.id) * 0.4, R = hostCount > 1 ? 280 : 0;
      g.x = Math.cos(a) * R; g.y = Math.sin(a) * R;
    } else if (nb) {
      var ang = hash(n.id) * Math.PI * 2, rr = (EDGE_REST.lease) * (0.7 + hash(n.id + 'r') * 0.5);
      g.x = nb.x + Math.cos(ang) * rr; g.y = nb.y + Math.sin(ang) * rr;
    } else {
      g.x = (hash(n.id) - 0.5) * 360; g.y = (hash(n.id + 'y') - 0.5) * 360;
    }
    G.nodes.set(n.id, g); changed++;
  });
  G.nodes.forEach(function (g, id) { if (!seen.has(id)) { G.nodes.delete(id); changed++; } });
  G.list = Array.from(G.nodes.values()).sort(function (a, b) { return a.r - b.r; });
  G.edges = d.graph.edges.filter(function (e) { return G.nodes.has(e.source) && G.nodes.has(e.target) && e.source !== e.target; })
    .map(function (e) { return { d:e, a:G.nodes.get(e.source), b:G.nodes.get(e.target), ph:hash(e.id) }; });
  G.adj = new Map();
  G.edges.forEach(function (e) {
    if (!G.adj.has(e.a.id)) G.adj.set(e.a.id, new Set());
    if (!G.adj.has(e.b.id)) G.adj.set(e.b.id, new Set());
    G.adj.get(e.a.id).add(e.b.id); G.adj.get(e.b.id).add(e.a.id);
  });
  if (changed) G.alpha = Math.max(G.alpha, G.fitted ? 0.35 : 1);
  if (!G.fitted && G.list.length) {
    for (var i = 0; i < 220; i++) gTick();
    G.alpha = 0.2;
    if (G.W) fitGraph();
    G.fitted = true;
  }
  renderEdgeToggles();
}
function gTick() {
  var L = G.list, n = L.length, a = G.alpha, i, j;
  for (i = 0; i < n; i++) {
    var p = L[i], cp = KIND_CHARGE[p.d.kind] || 1;
    for (j = i + 1; j < n; j++) {
      var q = L[j], dx = q.x - p.x, dy = q.y - p.y, d2 = dx * dx + dy * dy;
      if (d2 > 640000) continue;
      if (d2 < 1) { dx = (hash(p.id + q.id) - 0.5); dy = 0.5 - hash(q.id + p.id); d2 = dx * dx + dy * dy + 0.01; }
      var d = Math.sqrt(d2), f = 2600 * cp * (KIND_CHARGE[q.d.kind] || 1) * a / d2, ux = dx / d, uy = dy / d;
      var min = p.r + q.r + 8;
      if (d < min) f += (min - d) * 0.25;
      p.vx -= ux * f; p.vy -= uy * f; q.vx += ux * f; q.vy += uy * f;
    }
  }
  G.edges.forEach(function (e) {
    var dx = e.b.x - e.a.x, dy = e.b.y - e.a.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
    var rest = (EDGE_REST[e.d.kind] || 100) + (e.a.r + e.b.r) * 0.5;
    var k = (e.d.kind === 'mesh' ? 0.018 : 0.07) * Math.max(a, 0.08);
    var f = (d - rest) / d * k;
    e.a.vx += dx * f; e.a.vy += dy * f; e.b.vx -= dx * f; e.b.vy -= dy * f;
  });
  for (i = 0; i < n; i++) {
    var g = L[i];
    g.vx -= g.x * 0.0035 * a; g.vy -= g.y * 0.0035 * a;
    if (g.pinned || (G.drag && G.drag.node === g)) { g.vx = 0; g.vy = 0; continue; }
    g.vx *= 0.6; g.vy *= 0.6;
    g.x += clamp(g.vx, -40, 40); g.y += clamp(g.vy, -40, 40);
  }
  G.alpha += (G.alphaTarget - G.alpha) * 0.02;
}
function fitGraph() {
  if (!G.list.length || !G.W) return;
  var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  G.list.forEach(function (g) { x0 = Math.min(x0, g.x - g.r); y0 = Math.min(y0, g.y - g.r); x1 = Math.max(x1, g.x + g.r); y1 = Math.max(y1, g.y + g.r); });
  var padR = S.selected ? 420 : 60;
  var k = clamp(Math.min((G.W - 120 - padR) / Math.max(1, x1 - x0), (G.H - 140) / Math.max(1, y1 - y0)), 0.2, 1.6);
  G.cam.k = k;
  G.cam.tx = (G.W - padR + 60) / 2 - (x0 + x1) / 2 * k;
  G.cam.ty = G.H / 2 - (y0 + y1) / 2 * k + 10;
}
function gScreen(g) { return { x:g.x * G.cam.k + G.cam.tx, y:g.y * G.cam.k + G.cam.ty }; }
function gSR(g) { return g.r * Math.pow(G.cam.k, 0.72); }
function gPick(x, y) {
  for (var i = G.list.length - 1; i >= 0; i--) {
    var g = G.list[i], p = gScreen(g), r = Math.max(7, gSR(g) + 3);
    if ((p.x - x) * (p.x - x) + (p.y - y) * (p.y - y) <= r * r) return g;
  }
  return null;
}
function hexPath(ctx, x, y, r, rot) {
  ctx.beginPath();
  for (var i = 0; i < 6; i++) { var a = rot + i * Math.PI / 3; ctx[i ? 'lineTo' : 'moveTo'](x + Math.cos(a) * r, y + Math.sin(a) * r); }
  ctx.closePath();
}
function starPath(ctx, x, y, r, pts, inner) {
  ctx.beginPath();
  for (var i = 0; i < pts * 2; i++) { var a = -Math.PI / 2 + i * Math.PI / pts, rr = i % 2 ? r * inner : r; ctx[i ? 'lineTo' : 'moveTo'](x + Math.cos(a) * rr, y + Math.sin(a) * rr); }
  ctx.closePath();
}
function rrect(ctx, x, y, w, h, r) {
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function glow(ctx, x, y, r, color, a) {
  var gr = ctx.createRadialGradient(x, y, 0, x, y, r);
  gr.addColorStop(0, rgba(color, a)); gr.addColorStop(1, rgba(color, 0));
  ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
}
function drawGNode(ctx, g, x, y, r, t, dim) {
  var n = g.d, kc = KIND_COLOR[n.kind] || C.cyan, sc = STATUS_COLOR[n.status] || kc;
  ctx.globalAlpha = dim ? 0.13 : 1;
  var m = n.metrics || {};
  if (n.kind === 'host') {
    var lpc = Number(m.load_per_core); if (!isFinite(lpc)) { var hc = hostCard(n.host || n.label); lpc = hc ? hc.loadPerCore : 0; }
    var lc = loadColor(lpc);
    if (!dim) glow(ctx, x, y, r * (2.6 + Math.sin(t / 900 + g.x) * 0.15), n.status === 'critical' ? C.coral : lc, 0.22);
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.beginPath(); ctx.arc(x, y, r * 1.42, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = lc; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.arc(x, y, r * 1.42, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * clamp(lpc / 1.5, 0.02, 1)); ctx.stroke();
    ctx.lineCap = 'butt';
    hexPath(ctx, x, y, r, Math.PI / 6);
    var fg = ctx.createRadialGradient(x, y - r * 0.4, 0, x, y, r);
    fg.addColorStop(0, '#1b2236'); fg.addColorStop(1, '#0e121c');
    ctx.fillStyle = fg; ctx.fill();
    ctx.lineWidth = 1.8; ctx.strokeStyle = n.status === 'critical' ? C.coral : n.status === 'warn' ? C.amber : C.cyan; ctx.stroke();
    hexPath(ctx, x, y, r * 0.58, Math.PI / 6); ctx.lineWidth = 1; ctx.strokeStyle = rgba(C.cyan, 0.3); ctx.stroke();
    ctx.fillStyle = lc; ctx.beginPath(); ctx.arc(x, y, Math.max(2, r * 0.17), 0, Math.PI * 2); ctx.fill();
  } else if (n.kind === 'repo') {
    if (!dim) glow(ctx, x, y, r * 2.2, C.teal, 0.14);
    ctx.save(); ctx.translate(x, y); ctx.rotate(Math.PI / 4);
    rrect(ctx, -r * 0.82, -r * 0.82, r * 1.64, r * 1.64, r * 0.35);
    ctx.fillStyle = rgba(C.teal, 0.14); ctx.fill(); ctx.lineWidth = 1.6; ctx.strokeStyle = C.teal; ctx.stroke();
    ctx.restore();
  } else if (n.kind === 'coordinator') {
    if (!dim) glow(ctx, x, y, r * 2.6, C.violet, 0.28);
    starPath(ctx, x, y, r * 1.15, 5, 0.48); ctx.fillStyle = rgba(C.violet, 0.3); ctx.fill();
    ctx.lineWidth = 1.5; ctx.strokeStyle = C.violet; ctx.stroke();
  } else if (n.kind === 'swarm') {
    if (!dim) glow(ctx, x, y, r * 2.5, C.violet, 0.22);
    var cnt = clamp(Number(m.processes) || 6, 3, 9);
    for (var i = 0; i < cnt; i++) {
      var a = t / 1400 + i / cnt * Math.PI * 2;
      ctx.fillStyle = i % 3 === 0 ? C.cyan : C.violet;
      ctx.beginPath(); ctx.arc(x + Math.cos(a) * r * 0.95, y + Math.sin(a) * r * 0.95, Math.max(1.5, r * 0.2), 0, Math.PI * 2); ctx.fill();
    }
    ctx.fillStyle = rgba(C.violet, 0.35); ctx.strokeStyle = C.violet; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.arc(x, y, r * 0.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  } else if (n.kind === 'agent') {
    if (!dim) glow(ctx, x, y, r * 2.6, n.status === 'idle' ? C.muted : C.cyan, 0.3);
    var og = ctx.createRadialGradient(x - r * 0.3, y - r * 0.3, 0, x, y, r);
    var oc = n.status === 'idle' ? C.muted : n.status === 'waiting' ? C.amber : C.cyan;
    og.addColorStop(0, '#ffffff'); og.addColorStop(0.35, oc); og.addColorStop(1, rgba(oc, 0.35));
    ctx.fillStyle = og; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  } else if (n.kind === 'lease') {
    var lc2 = n.status === 'landing' ? C.gold : n.sublabel === 'full gate' ? C.amber : C.emerald;
    var ph = ((t / 1600) + hash(g.id)) % 1;
    if (!dim) { ctx.strokeStyle = rgba(lc2, 0.55 * (1 - ph)); ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(x, y, r * (1 + ph * 1.8), 0, Math.PI * 2); ctx.stroke(); glow(ctx, x, y, r * 2.2, lc2, 0.25); }
    ctx.fillStyle = rgba(lc2, 0.85); ctx.beginPath(); ctx.arc(x, y, r * 0.75, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = lc2; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke();
  } else if (n.kind === 'task') {
    var tc = n.status === 'warn' ? C.amber : C.indigo;
    if (!dim) glow(ctx, x, y, r * 2.2, tc, 0.22);
    ctx.fillStyle = tc; ctx.beginPath(); ctx.arc(x, y, r * 0.8, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = rgba(tc, 0.6); ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(x, y, r * 1.35, 0, Math.PI * 2); ctx.stroke();
  } else if (n.kind === 'landq') {
    if (!dim) glow(ctx, x, y, r * 2.8, C.gold, 0.26);
    var w = r * 2.8, h = r * 1.15;
    rrect(ctx, x - w / 2, y - h / 2, w, h, h / 2);
    ctx.fillStyle = rgba(C.gold, 0.16); ctx.fill(); ctx.strokeStyle = C.gold; ctx.lineWidth = 1.6; ctx.stroke();
    var ph2 = (t / 900) % 1;
    for (var k2 = 0; k2 < 3; k2++) {
      var px = x - w / 2 + h / 2 + ((ph2 + k2 / 3) % 1) * (w - h);
      ctx.fillStyle = C.gold; ctx.beginPath(); ctx.arc(px, y, Math.max(1.4, h * 0.17), 0, Math.PI * 2); ctx.fill();
    }
  } else {
    ctx.fillStyle = kc; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  }
  if (!dim && n.kind !== 'host' && (n.status === 'warn' || n.status === 'critical')) {
    ctx.setLineDash([3, 3]); ctx.strokeStyle = sc; ctx.lineWidth = 1.3;
    ctx.beginPath(); ctx.arc(x, y, r + 5, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
  }
  if (g.pinned && !dim) { ctx.fillStyle = C.text; ctx.beginPath(); ctx.arc(x + r * 0.85, y - r * 0.85, 2.2, 0, Math.PI * 2); ctx.fill(); }
  if (S.selected === g.id) {
    ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.arc(x, y, r * (n.kind === 'host' ? 1.75 : 1.6) + 4, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.globalAlpha = 1;
}
function drawGraph(t) {
  var ctx = G.ctx, W = G.W, H = G.H; if (!W) return;
  ctx.setTransform(G.dpr, 0, 0, G.dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  var k = G.cam.k;
  // dot grid in world space
  var step = 60 * k; while (step < 22) step *= 2;
  var ox = ((G.cam.tx % step) + step) % step, oy = ((G.cam.ty % step) + step) % step;
  ctx.fillStyle = 'rgba(120,140,180,0.09)';
  for (var gx = ox; gx < W; gx += step) for (var gy = oy; gy < H; gy += step) ctx.fillRect(gx - 0.6, gy - 0.6, 1.2, 1.2);
  var sel = S.selected && G.nodes.has(S.selected) ? S.selected : null;
  var nbr = sel ? (G.adj.get(sel) || new Set()) : null;
  var filt = !!S.filter;
  function isDim(g) { if (sel) return !(g.id === sel || nbr.has(g.id)); if (filt) return !match(nodeText(g.d)); return false; }
  // edges
  G.edges.forEach(function (e) {
    var kind = e.d.kind; if (!S.edgeOn[kind]) return;
    var a = gScreen(e.a), b = gScreen(e.b);
    var focusE = sel && (e.a.id === sel || e.b.id === sel);
    var dim = sel ? !focusE : filt ? !(match(nodeText(e.a.d)) || match(nodeText(e.b.d))) : false;
    var col = kind === 'refusal' && e.d.status === 'warn' ? C.amber : e.d.status === 'error' && kind !== 'refusal' ? C.coral : (EDGE_COLOR[kind] || C.muted);
    var al = dim ? 0.05 : focusE ? 0.9 : e.d.active ? (kind === 'mesh' ? 0.32 : 0.5) : 0.18;
    ctx.strokeStyle = rgba(col, al); ctx.lineWidth = focusE ? 2 : kind === 'mesh' ? 1.3 : 1;
    if (kind === 'refusal' || (e.d.status === 'error')) ctx.setLineDash([6, 5]);
    ctx.beginPath();
    if (kind === 'mesh') {
      var mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, dx = b.x - a.x, dy = b.y - a.y, bend = 0.12;
      ctx.moveTo(a.x, a.y); ctx.quadraticCurveTo(mx - dy * bend, my + dx * bend, b.x, b.y);
    } else { ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); }
    ctx.stroke(); ctx.setLineDash([]);
    if (e.d.active && !dim && kind !== 'refusal') {
      var np = kind === 'mesh' ? 2 : 1, speed = kind === 'mesh' ? 0.00018 : 0.00045;
      for (var i = 0; i < np; i++) {
        var u = ((t * speed) + e.ph + i / np) % 1, px, py;
        if (kind === 'mesh') {
          var mx2 = (a.x + b.x) / 2 - (b.y - a.y) * 0.12, my2 = (a.y + b.y) / 2 + (b.x - a.x) * 0.12;
          px = (1 - u) * (1 - u) * a.x + 2 * u * (1 - u) * mx2 + u * u * b.x; py = (1 - u) * (1 - u) * a.y + 2 * u * (1 - u) * my2 + u * u * b.y;
        } else { px = a.x + (b.x - a.x) * u; py = a.y + (b.y - a.y) * u; }
        glow(ctx, px, py, 7, col, 0.55);
        ctx.fillStyle = '#ffffff'; ctx.globalAlpha = 0.85; ctx.beginPath(); ctx.arc(px, py, 1.4, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1;
      }
    }
  });
  // nodes
  var labels = [];
  G.list.forEach(function (g) {
    var p = gScreen(g), r = gSR(g);
    if (p.x < -80 || p.y < -80 || p.x > W + 80 || p.y > H + 80) return;
    var dim = isDim(g);
    var age = (t - g.born) / 500; var sc = age < 1 ? 0.4 + 0.6 * (1 - Math.pow(1 - age, 3)) : 1;
    drawGNode(ctx, g, p.x, p.y, r * sc, t, dim);
    var show = !dim && (g.d.kind === 'host' || g.d.kind === 'repo' || g.d.kind === 'coordinator' || g.d.kind === 'landq' || k > 0.85 || g === G.hover || g.id === sel || (nbr && nbr.has(g.id)) || (filt && match(nodeText(g.d))));
    if (show) labels.push([g, p, r]);
  });
  labels.forEach(function (l) {
    var g = l[0], p = l[1], r = l[2], host = g.d.kind === 'host';
    var y = p.y + r * (host ? 1.42 : 1) + (host ? 15 : 12);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = (host ? '600 12.5px ' : '500 11px ') + SANS;
    ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(9,11,16,0.9)'; ctx.strokeText(g.d.label, p.x, y);
    ctx.fillStyle = host ? C.text : C.dim; ctx.fillText(g.d.label, p.x, y);
    if (g.d.sublabel && (host || g === G.hover || g.id === sel)) {
      ctx.font = '10px ' + MONO; ctx.strokeText(g.d.sublabel, p.x, y + 14);
      ctx.fillStyle = C.muted; ctx.fillText(g.d.sublabel, p.x, y + 14);
    }
  });
  $('g-stats').textContent = G.list.length + ' nodes · ' + G.edges.length + ' edges · ' + Math.round(k * 100) + '%';
}
function renderEdgeToggles() {
  var counts = {}; G.edges.forEach(function (e) { counts[e.d.kind] = (counts[e.d.kind] || 0) + 1; });
  var h = '';
  EDGE_KINDS.forEach(function (k) {
    h += '<span class="chip' + (S.edgeOn[k] ? '' : ' off') + '" data-edge="' + k + '"><i style="background:' + EDGE_COLOR[k] + ';box-shadow:0 0 8px ' + rgba(EDGE_COLOR[k], 0.7) + '"></i>' + k.replace('_', ' ') + ' <span class="mono" style="color:var(--muted)">' + (counts[k] || 0) + '</span></span>';
  });
  h += '<span class="sep"></span><span class="chip" data-act="fit">Fit view</span><span class="chip" data-act="unpin">Unpin all</span>';
  var el = $('edge-toggles'); if (el.innerHTML !== h) el.innerHTML = h;
}
$('edge-toggles').addEventListener('click', function (e) {
  var c = e.target.closest('.chip'); if (!c) return;
  var k = c.getAttribute('data-edge');
  if (k) { S.edgeOn[k] = !S.edgeOn[k]; renderEdgeToggles(); return; }
  var act = c.getAttribute('data-act');
  if (act === 'fit') fitGraph();
  if (act === 'unpin') { G.list.forEach(function (g) { g.pinned = false; }); G.alpha = Math.max(G.alpha, 0.3); }
});
(function legend() {
  var items = [['host', C.cyan, 'host'], ['repo', C.teal, 'repo'], ['coordinator', C.violet, 'coordinator · agents'], ['agent', C.cyan, 'agent'], ['lease', C.emerald, 'lease'], ['task', C.indigo, 'task'], ['landq', C.gold, 'merge queue']];
  $('g-legend').innerHTML = items.map(function (i) {
    var shape = i[0] === 'host' ? 'border-radius:2px;transform:rotate(30deg)' : i[0] === 'repo' ? 'border-radius:2px;transform:rotate(45deg)' : i[0] === 'landq' ? 'width:14px;border-radius:5px' : '';
    return '<span><i style="background:' + i[1] + ';box-shadow:0 0 8px ' + rgba(i[1], 0.7) + ';' + shape + '"></i>' + i[2] + '</span>';
  }).join('');
  $('t-legend').innerHTML = [['platform · load ring', C.cyan], ['RAM ring', C.violet], ['swap pulse', C.coral], ['lease', C.emerald], ['agents', C.cyan], ['warm slot', C.teal], ['task', C.indigo], ['merge queue', C.gold]].map(function (i) {
    return '<span><i style="background:' + i[1] + ';box-shadow:0 0 8px ' + rgba(i[1], 0.7) + '"></i>' + i[0] + '</span>';
  }).join('');
})();

function canvasPt(cv, e) { var r = cv.getBoundingClientRect(); return { x:e.clientX - r.left, y:e.clientY - r.top }; }
G.cv.addEventListener('pointerdown', function (e) {
  var p = canvasPt(G.cv, e), hit = gPick(p.x, p.y);
  G.cv.setPointerCapture(e.pointerId);
  G.drag = { node:hit, sx:p.x, sy:p.y, tx:G.cam.tx, ty:G.cam.ty, moved:false };
  G.cv.classList.add('grabbing'); hideTip();
});
G.cv.addEventListener('pointermove', function (e) {
  var p = canvasPt(G.cv, e), d = G.drag;
  if (d) {
    var dx = p.x - d.sx, dy = p.y - d.sy;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) > 3) { d.moved = true; if (d.node) { G.alphaTarget = 0.18; G.alpha = Math.max(G.alpha, 0.18); } }
    if (!d.moved) return;
    if (d.node) { d.node.x = (p.x - G.cam.tx) / G.cam.k; d.node.y = (p.y - G.cam.ty) / G.cam.k; d.node.pinned = true; d.node.vx = d.node.vy = 0; }
    else { G.cam.tx = d.tx + dx; G.cam.ty = d.ty + dy; }
    return;
  }
  var hit = gPick(p.x, p.y);
  G.hover = hit;
  G.cv.classList.toggle('pointing', !!hit);
  if (hit) {
    var n = hit.d, rows = [['kind', n.kind], ['status', n.status]];
    if (n.host) rows.push(['host', n.host]);
    var m = n.metrics || {}; Object.keys(m).slice(0, 5).forEach(function (k) { rows.push([k.replace(/_/g, ' '), String(m[k])]); });
    showTip(tipKV(n.label, rows), e.clientX, e.clientY);
  } else hideTip();
});
function gEnd(e) {
  var d = G.drag; if (!d) return;
  G.drag = null; G.alphaTarget = 0.012; G.cv.classList.remove('grabbing');
  if (!d.moved) select(d.node ? d.node.id : null);
}
G.cv.addEventListener('pointerup', gEnd);
G.cv.addEventListener('pointercancel', gEnd);
G.cv.addEventListener('pointerleave', function () { if (!G.drag) { G.hover = null; hideTip(); } });
G.cv.addEventListener('dblclick', function (e) {
  var p = canvasPt(G.cv, e), hit = gPick(p.x, p.y);
  if (hit) { hit.pinned = false; G.alpha = Math.max(G.alpha, 0.25); }
  else { G.list.forEach(function (g) { g.pinned = false; }); fitGraph(); }
});
G.cv.addEventListener('wheel', function (e) {
  e.preventDefault();
  var p = canvasPt(G.cv, e), k = G.cam.k, k2 = clamp(k * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), 0.12, 4.5);
  G.cam.tx = p.x - (p.x - G.cam.tx) * (k2 / k); G.cam.ty = p.y - (p.y - G.cam.ty) * (k2 / k); G.cam.k = k2;
}, { passive:false });

/* ======================================================================
   VIEW 2 · 3D spatial fleet
   ====================================================================== */
var T = { cv:$('tcv'), ctx:null, W:0, H:0, dpr:1, f:800, last:0,
  c:{ yaw:0.7, pitch:0.6, dist:1500, tx:0, ty:30, tz:0 }, tg:{ yaw:0.7, pitch:0.6, dist:1500, tx:0, ty:30, tz:0 },
  drift:true, orbit:false, hosts:[], pos:{}, R:0, picks:[], drag:null, preset:'overview', presetKey:null, stars:[] };
T.ctx = T.cv.getContext('2d');
(function () {
  for (var i = 0; i < 520; i++) {
    var u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2, s = Math.sqrt(1 - u * u);
    T.stars.push({ x:s * Math.cos(th), y:Math.abs(u) * 0.9 + 0.05, z:s * Math.sin(th), m:Math.random(), tw:Math.random() * 6 });
  }
})();
function sync3d(d) {
  T.hosts = d.hosts.slice().sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
  var n = T.hosts.length;
  T.R = n <= 1 ? 0 : n === 2 ? 330 : 260 + n * 70;
  T.pos = {};
  T.hosts.forEach(function (h, i) {
    var a = -Math.PI / 2 + i / Math.max(1, n) * Math.PI * 2;
    T.pos[h.name] = { x:Math.cos(a) * T.R, z:Math.sin(a) * T.R };
  });
  var key = T.hosts.map(function (h) { return h.name; }).join('|');
  if (key !== T.presetKey) {
    T.presetKey = key; renderPresets();
    if (T.preset === 'overview') applyPreset('overview', true);
  }
}
function renderPresets() {
  var h = '<span class="chip" data-p="overview">Fleet Overview</span><span class="chip" data-p="top">Top-Down Mesh</span>';
  T.hosts.forEach(function (x) { h += '<span class="chip" data-p="host:' + esc(x.name) + '">Focus ' + esc(x.name) + '</span>'; });
  h += '<span class="chip" data-p="orbit">Auto-Orbit</span><span class="sep"></span><span class="chip" data-p="drift">Drift</span>';
  $('presets').innerHTML = h; markPresets();
}
function markPresets() {
  Array.prototype.forEach.call(document.querySelectorAll('#presets .chip'), function (c) {
    var p = c.getAttribute('data-p');
    c.classList.toggle('sel', p === 'drift' ? T.drift : p === 'orbit' ? T.orbit : p === T.preset);
    if (p === 'drift') c.classList.toggle('off', !T.drift);
  });
}
function applyPreset(p, quiet) {
  var R = T.R, g = T.tg;
  if (p === 'drift') { T.drift = !T.drift; markPresets(); return; }
  T.orbit = p === 'orbit';
  if (p === 'overview' || p === 'orbit') { g.pitch = 0.58; g.dist = 900 + R * 1.9; g.tx = 0; g.ty = 30; g.tz = 0; }
  else if (p === 'top') { g.pitch = 1.47; g.dist = 1000 + R * 2.1; g.tx = 0; g.ty = 0; g.tz = 0; }
  else if (p.indexOf('host:') === 0) { var hp = T.pos[p.slice(5)]; if (hp) { g.tx = hp.x; g.tz = hp.z; g.ty = 60; g.dist = 640; g.pitch = 0.5; } }
  T.preset = p;
  if (quiet) { T.c.dist = g.dist; T.c.pitch = g.pitch; T.c.tx = g.tx; T.c.ty = g.ty; T.c.tz = g.tz; }
  markPresets();
}
$('presets').addEventListener('click', function (e) { var c = e.target.closest('.chip'); if (c) applyPreset(c.getAttribute('data-p')); });

function P(x, y, z) {
  var c = T.c, dx = x - c.tx, dy = y - c.ty, dz = z - c.tz;
  var cy = Math.cos(c.yaw), sy = Math.sin(c.yaw), x1 = dx * cy - dz * sy, z1 = dx * sy + dz * cy;
  var cp = Math.cos(c.pitch), sp = Math.sin(c.pitch), y2 = dy * cp + z1 * sp, z2 = -dy * sp + z1 * cp;
  var depth = z2 + c.dist; if (depth < 60) return null;
  var s = T.f / depth;
  return { x:T.W / 2 + x1 * s, y:T.H * 0.53 - y2 * s, z:depth, s:s };
}
function ringPts(cx, cy, cz, r, a0, a1, seg) {
  var out = [];
  for (var i = 0; i <= seg; i++) { var a = a0 + (a1 - a0) * i / seg, p = P(cx + Math.cos(a) * r, cy, cz + Math.sin(a) * r); if (p) out.push(p); }
  return out;
}
function poly(ctx, pts, close) {
  if (pts.length < 2) return false;
  ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y);
  for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  if (close) ctx.closePath();
  return true;
}
function bez(a, b, h, u) {
  var cx = (a.x + b.x) / 2, cz = (a.z + b.z) / 2, cy = h, v = 1 - u;
  return { x:v * v * a.x + 2 * u * v * cx + u * u * b.x, y:v * v * a.y + 2 * u * v * cy + u * u * b.y, z:v * v * a.z + 2 * u * v * cz + u * u * b.z };
}
function draw3d(t) {
  var ctx = T.ctx, W = T.W, H = T.H; if (!W) return;
  var dt = Math.min(64, t - (T.last || t)); T.last = t;
  if (T.orbit) T.tg.yaw += dt * 0.00022; else if (T.drift && !T.drag) T.tg.yaw += dt * 0.000045;
  var c = T.c, g = T.tg, k = 1 - Math.pow(0.0025, dt / 1000);
  c.yaw += (g.yaw - c.yaw) * k; c.pitch += (g.pitch - c.pitch) * k; c.dist += (g.dist - c.dist) * k;
  c.tx += (g.tx - c.tx) * k; c.ty += (g.ty - c.ty) * k; c.tz += (g.tz - c.tz) * k;
  T.f = Math.min(W, H) * 1.2;
  ctx.setTransform(T.dpr, 0, 0, T.dpr, 0, 0);
  var bg = ctx.createRadialGradient(W / 2, H * 0.62, 0, W / 2, H * 0.62, Math.max(W, H) * 0.85);
  bg.addColorStop(0, '#101626'); bg.addColorStop(0.55, '#0a0d15'); bg.addColorStop(1, '#06080c');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
  // stars (rotation only)
  var cy = Math.cos(c.yaw), sy = Math.sin(c.yaw), cp = Math.cos(c.pitch), sp = Math.sin(c.pitch);
  T.stars.forEach(function (s) {
    var x1 = s.x * cy - s.z * sy, z1 = s.x * sy + s.z * cy, y2 = s.y * cp + z1 * sp, z2 = -s.y * sp + z1 * cp;
    if (z2 <= 0.08) return;
    var sx = W / 2 + x1 / z2 * T.f * 0.55, sy2 = H * 0.53 - y2 / z2 * T.f * 0.55;
    if (sx < 0 || sy2 < 0 || sx > W || sy2 > H) return;
    ctx.fillStyle = 'rgba(200,220,255,' + (0.15 + 0.4 * s.m * (0.65 + 0.35 * Math.sin(t / 900 + s.tw))) + ')';
    var r = s.m > 0.93 ? 1.4 : 0.8; ctx.fillRect(sx, sy2, r, r);
  });
  // floor grid
  var step = 120, N = Math.max(8, Math.ceil((T.R + 500) / step));
  ctx.lineWidth = 1;
  for (var gi = -N; gi <= N; gi++) {
    for (var axis = 0; axis < 2; axis++) {
      var prev = null;
      for (var sj = 0; sj <= 16; sj++) {
        var v = -N * step + sj * (2 * N * step) / 16;
        var wx = axis ? gi * step : v, wz = axis ? v : gi * step;
        var p = P(wx, 0, wz);
        if (p && prev) {
          var rr = Math.sqrt(wx * wx + wz * wz) / (N * step);
          var al = 0.11 * Math.max(0, 1 - rr) * (gi === 0 ? 1.8 : 1);
          if (al > 0.004) { ctx.strokeStyle = 'rgba(56,225,255,' + al.toFixed(3) + ')'; ctx.beginPath(); ctx.moveTo(prev.x, prev.y); ctx.lineTo(p.x, p.y); ctx.stroke(); }
        }
        prev = p;
      }
    }
  }
  var items = [], labels = [];
  T.picks = [];
  var snap = S.snap;
  var landqNode = snap ? graphNode('landq:train') : null;
  T.hosts.forEach(function (h) { draw3dHost(h, t, items, labels, landqNode); });
  if (snap) draw3dArcs(t, items, snap);
  items.sort(function (a, b) { return b.z - a.z; });
  items.forEach(function (it) { it.f(); });
  labels.sort(function (a, b) { return b.z - a.z; });
  labels.forEach(function (l) { l.f(); });
}
function pushPick(p, r, id) { if (p) T.picks.push({ x:p.x, y:p.y, r:Math.max(6, r), id:id }); }
function draw3dHost(h, t, items, labels, landqNode) {
  var ctx = T.ctx, pos = T.pos[h.name]; if (!pos) return;
  var hx = pos.x, hz = pos.z, R = 92, top = 34;
  var cen = P(hx, top, hz); if (!cen) return;
  var st = hostStatus(h), dimmed = S.filter && !match(h.name + ' ' + h.role + ' ' + h.platform);
  var stroke = st === 'critical' ? C.coral : st === 'warn' ? C.amber : C.cyan;
  var hostAlpha = dimmed ? 0.25 : h.reachable ? 1 : 0.55;
  var hostId = 'host:' + h.name;
  // floor glow
  items.push({ z:cen.z + 400, f:function () {
    var pts = ringPts(hx, 0, hz, 170, 0, Math.PI * 2, 40); if (!poly(ctx, pts, true)) return;
    var c0 = P(hx, 0, hz); if (!c0) return;
    var gr = ctx.createRadialGradient(c0.x, c0.y, 0, c0.x, c0.y, 170 * c0.s * 1.3);
    gr.addColorStop(0, rgba(stroke, 0.16 * hostAlpha)); gr.addColorStop(1, rgba(stroke, 0));
    ctx.fillStyle = gr; ctx.fill();
  } });
  var corners = [];
  for (var i = 0; i < 6; i++) { var a = Math.PI / 6 + i * Math.PI / 3; corners.push([hx + Math.cos(a) * R, hz + Math.sin(a) * R, a]); }
  // side faces
  for (var j = 0; j < 6; j++) {
    (function (c1, c2) {
      var pts = [P(c1[0], 0, c1[1]), P(c2[0], 0, c2[1]), P(c2[0], top, c2[1]), P(c1[0], top, c1[1])];
      if (pts.some(function (p) { return !p; })) return;
      var z = (pts[0].z + pts[1].z + pts[2].z + pts[3].z) / 4;
      var mid = (c1[2] + c2[2]) / 2, light = 0.5 + 0.5 * Math.cos(mid + T.c.yaw - 2.2);
      items.push({ z:z, f:function () {
        ctx.globalAlpha = hostAlpha;
        poly(ctx, pts, true);
        var l = Math.round(14 + light * 16);
        ctx.fillStyle = 'rgb(' + l + ',' + (l + 4) + ',' + (l + 16) + ')'; ctx.fill();
        ctx.strokeStyle = rgba(stroke, 0.28); ctx.lineWidth = 1; ctx.stroke();
        ctx.globalAlpha = 1;
      } });
    })(corners[j], corners[(j + 1) % 6]);
  }
  // top face + rings
  var lpc = h.loadPerCore, memUsed = h.memTotalGb ? 1 - h.memAvailGb / h.memTotalGb : 0;
  items.push({ z:cen.z - 60, f:function () {
    ctx.globalAlpha = hostAlpha;
    var pts = corners.map(function (c2) { return P(c2[0], top, c2[1]); }).filter(Boolean);
    if (poly(ctx, pts, true)) {
      var gr = ctx.createRadialGradient(cen.x, cen.y, 0, cen.x, cen.y, R * cen.s * 1.2);
      gr.addColorStop(0, '#1d2742'); gr.addColorStop(1, '#101521');
      ctx.fillStyle = gr; ctx.fill();
      ctx.shadowColor = stroke; ctx.shadowBlur = 14; ctx.strokeStyle = stroke; ctx.lineWidth = 1.6; ctx.stroke(); ctx.shadowBlur = 0;
    }
    var inner = corners.map(function (c2) { return P(hx + (c2[0] - hx) * 0.55, top + 0.5, hz + (c2[1] - hz) * 0.55); }).filter(Boolean);
    if (poly(ctx, inner, true)) { ctx.strokeStyle = rgba(C.cyan, 0.22); ctx.lineWidth = 1; ctx.stroke(); }
    glow(ctx, cen.x, cen.y, 34 * cen.s * 1.6, loadColor(lpc), 0.45);
    // CPU ring
    var y = top + 10, a0 = -Math.PI / 2;
    ctx.lineCap = 'round';
    if (poly(ctx, ringPts(hx, y, hz, 112, 0, Math.PI * 2, 64), false)) { ctx.strokeStyle = 'rgba(255,255,255,0.07)'; ctx.lineWidth = Math.max(1.5, 4 * cen.s); ctx.stroke(); }
    if (h.reachable && poly(ctx, ringPts(hx, y, hz, 112, a0, a0 + Math.PI * 2 * clamp(lpc / 1.5, 0.01, 1), 64), false)) {
      ctx.strokeStyle = loadColor(lpc); ctx.shadowColor = loadColor(lpc); ctx.shadowBlur = 10; ctx.lineWidth = Math.max(1.8, 4.5 * cen.s); ctx.stroke(); ctx.shadowBlur = 0;
    }
    // RAM ring
    if (poly(ctx, ringPts(hx, y, hz, 128, 0, Math.PI * 2, 64), false)) { ctx.strokeStyle = 'rgba(255,255,255,0.05)'; ctx.lineWidth = Math.max(1, 2.5 * cen.s); ctx.stroke(); }
    if (h.reachable && poly(ctx, ringPts(hx, y, hz, 128, a0, a0 + Math.PI * 2 * clamp(memUsed, 0.01, 1), 64), false)) {
      ctx.strokeStyle = memUsed > 0.9 ? C.coral : C.violet; ctx.lineWidth = Math.max(1.2, 2.8 * cen.s); ctx.stroke();
    }
    ctx.lineCap = 'butt';
    // swap paging pulse
    if (h.swapPagesS > 0) {
      var rate = clamp(h.swapPagesS / 200, 0.25, 2.5);
      for (var q = 0; q < 2; q++) {
        var ph = ((t / 1000) * rate * 0.6 + q / 2) % 1;
        if (poly(ctx, ringPts(hx, top + 2, hz, R + ph * 110, 0, Math.PI * 2, 48), true)) { ctx.strokeStyle = rgba(C.coral, 0.6 * (1 - ph)); ctx.lineWidth = 1.5; ctx.stroke(); }
      }
    }
    // agent beam
    if (h.agentProcs > 0) {
      var b0 = P(hx, top, hz), b1 = P(hx, top + 60 + Math.min(160, h.agentProcs * 6), hz);
      if (b0 && b1) {
        var lg = ctx.createLinearGradient(b0.x, b0.y, b1.x, b1.y);
        lg.addColorStop(0, rgba(C.cyan, 0.5)); lg.addColorStop(1, rgba(C.cyan, 0));
        ctx.strokeStyle = lg; ctx.lineWidth = Math.max(1, 3 * cen.s); ctx.beginPath(); ctx.moveTo(b0.x, b0.y); ctx.lineTo(b1.x, b1.y); ctx.stroke();
      }
    }
    if (S.selected === hostId && poly(ctx, ringPts(hx, top, hz, R + 18, 0, Math.PI * 2, 48), true)) { ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.lineWidth = 1.5; ctx.setLineDash([5, 5]); ctx.stroke(); ctx.setLineDash([]); }
    ctx.globalAlpha = 1;
    pushPick(cen, R * cen.s, hostId);
  } });
  // label
  labels.push({ z:cen.z, f:function () {
    var lp = P(hx, top + 150, hz); if (!lp) return;
    ctx.globalAlpha = dimmed ? 0.35 : 1;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    var name = h.name, sub = h.reachable ? fx(lpc, 2) + '/core · ' + fx(h.memAvailGb, 0) + 'G free' + (h.swapPagesS > 0 ? ' · swap ' + Math.round(h.swapPagesS) + '/s' : '') : 'offline';
    ctx.font = '600 13px ' + SANS; var w1 = ctx.measureText(name).width;
    ctx.font = '10.5px ' + MONO; var w2 = ctx.measureText(sub).width;
    var w = Math.max(w1, w2) + 22;
    rrect(ctx, lp.x - w / 2, lp.y - 19, w, 38, 9);
    ctx.fillStyle = 'rgba(13,16,24,0.82)'; ctx.fill(); ctx.strokeStyle = rgba(stroke, 0.45); ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = C.text; ctx.font = '600 13px ' + SANS; ctx.fillText(name, lp.x, lp.y - 6);
    ctx.fillStyle = h.reachable ? C.dim : C.coral; ctx.font = '10.5px ' + MONO; ctx.fillText(sub, lp.x, lp.y + 9);
    var stem = P(hx, top + 130, hz), base = P(hx, top + 40, hz);
    if (stem && base) { ctx.strokeStyle = rgba(stroke, 0.25); ctx.beginPath(); ctx.moveTo(stem.x, stem.y); ctx.lineTo(base.x, base.y); ctx.stroke(); }
    ctx.globalAlpha = 1;
  } });
  if (!h.reachable) return;
  // orbit guides
  [[150, 70], [190, 112], [222, 150]].forEach(function (o) {
    var cp0 = P(hx, o[1], hz); if (!cp0) return;
    items.push({ z:cp0.z + 30, f:function () {
      if (poly(ctx, ringPts(hx, o[1], hz, o[0], 0, Math.PI * 2, 56), true)) { ctx.strokeStyle = 'rgba(140,160,200,' + (dimmed ? 0.02 : 0.07) + ')'; ctx.lineWidth = 1; ctx.stroke(); }
    } });
  });
  function orb(x, y, z, r, color, id, shape, tipLabel) {
    var p = P(x, y, z); if (!p) return;
    items.push({ z:p.z, f:function () {
      var rr = Math.max(1.6, r * p.s);
      ctx.globalAlpha = dimmed ? 0.25 : 1;
      glow(ctx, p.x, p.y, rr * 3.2, color, 0.38);
      ctx.fillStyle = color;
      if (shape === 'square') ctx.fillRect(p.x - rr, p.y - rr, rr * 2, rr * 2);
      else if (shape === 'hollow') { ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.strokeRect(p.x - rr, p.y - rr, rr * 2, rr * 2); }
      else if (shape === 'diamond') { ctx.beginPath(); ctx.moveTo(p.x, p.y - rr * 1.4); ctx.lineTo(p.x + rr, p.y); ctx.lineTo(p.x, p.y + rr * 1.4); ctx.lineTo(p.x - rr, p.y); ctx.closePath(); ctx.fill(); }
      else { ctx.beginPath(); ctx.arc(p.x, p.y, rr, 0, Math.PI * 2); ctx.fill(); }
      if (S.selected === id && id) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.4; ctx.beginPath(); ctx.arc(p.x, p.y, rr + 5, 0, Math.PI * 2); ctx.stroke(); }
      ctx.globalAlpha = 1;
      if (id) T.picks.push({ x:p.x, y:p.y, r:Math.max(7, rr + 4), id:id, label:tipLabel });
    } });
  }
  // leases
  var nl = h.leases.length;
  h.leases.forEach(function (l, i) {
    var a = i / Math.max(1, nl) * Math.PI * 2 + t * 0.00022 + hash(h.name) * 6;
    var col = l.landing ? C.gold : l.gate ? C.amber : l.kind === 'heavy' ? C.coral : C.emerald;
    orb(hx + Math.cos(a) * 150, 70 + (l.landing ? 14 : 0) + Math.sin(t / 700 + i) * 3, hz + Math.sin(a) * 150, l.gate || l.landing ? 8 : 6, col, 'lease:' + l.id, 'dot', (l.label || l.kind + ' lease') + ' · ' + l.holder);
  });
  // agent swarm
  var na = Math.min(36, h.agentProcs);
  for (var ai = 0; ai < na; ai++) {
    var aa = ai / na * Math.PI * 2 - t * 0.00035, wob = Math.sin(t / 800 + ai * 1.7) * 7;
    orb(hx + Math.cos(aa) * 190, 112 + wob, hz + Math.sin(aa) * 190, 3.4, ai % 4 === 0 ? C.violet : C.cyan, 'agents:' + h.name, 'dot', h.agentProcs + ' agents on ' + h.name);
  }
  // warm pool slots
  var wt = Math.min(24, h.warmPool.total);
  for (var wi = 0; wi < wt; wi++) {
    var wa = wi / wt * Math.PI * 2 + t * 0.00008;
    orb(hx + Math.cos(wa) * 122, 20, hz + Math.sin(wa) * 122, 3.2, C.teal, hostId, wi < h.warmPool.used ? 'square' : 'hollow', 'warm slot ' + (wi + 1) + (wi < h.warmPool.used ? ' · busy' : ' · free'));
  }
  // tasks
  var tasks = (S.snap ? S.snap.tasks : []).filter(function (x) { return x.host === h.name && x.status !== 'closed' && x.status !== 'done'; }).slice(0, 14);
  tasks.forEach(function (tk, i) {
    var ta = i / Math.max(1, tasks.length) * Math.PI * 2 + t * 0.00012;
    orb(hx + Math.cos(ta) * 222, 150, hz + Math.sin(ta) * 222, 4.5, tk.status === 'blocked' ? C.amber : C.indigo, 'task:' + tk.id, 'dot', (tk.title || tk.role) + ' · ' + tk.project_slug + ' · ' + tk.status);
  });
  // landq rail
  if (landqNode && landqNode.host === h.name) {
    var bob = Math.sin(t / 600) * 6;
    orb(hx, 230 + bob, hz, 10, C.gold, 'landq:train', 'diamond', landqNode.label);
    var r0 = P(hx, top + 8, hz), r1 = P(hx, 220 + bob, hz);
    if (r0 && r1) items.push({ z:r0.z - 1, f:function () { ctx.strokeStyle = rgba(C.gold, 0.4); ctx.setLineDash([3, 4]); ctx.lineWidth = 1.2; ctx.beginPath(); ctx.moveTo(r0.x, r0.y); ctx.lineTo(r1.x, r1.y); ctx.stroke(); ctx.setLineDash([]); } });
  }
}
function draw3dArcs(t, items, snap) {
  var ctx = T.ctx, nodeHost = {};
  snap.graph.nodes.forEach(function (n) { if (n.host) nodeHost[n.id] = n.host; if (n.kind === 'host') nodeHost[n.id] = n.label; });
  var arcs = [];
  snap.graph.edges.forEach(function (e) {
    var ha = nodeHost[e.source], hb = nodeHost[e.target];
    if (e.kind === 'mesh') { if (ha && hb) arcs.push({ a:ha, b:hb, col:e.active ? C.cyan : C.coral, active:e.active, dashed:!e.active, h:200, np:2, sp:0.00016, ph:hash(e.id), id:e.id }); return; }
    if (!ha || !hb || ha === hb) return;
    if (e.kind === 'mail') arcs.push({ a:ha, b:hb, col:C.violet, active:true, h:260, np:3, sp:0.0004, ph:hash(e.id), id:e.id });
    else if (e.kind === 'refusal') arcs.push({ a:ha, b:hb, col:e.status === 'warn' ? C.amber : C.coral, active:false, dashed:true, h:170, np:0, sp:0, ph:0, id:e.id });
    else if (e.kind === 'landq') arcs.push({ a:ha, b:hb, col:C.gold, active:true, h:300, np:3, sp:0.0005, ph:hash(e.id), id:e.id });
  });
  var lq = graphNode('landq:train');
  if (lq && lq.host) snap.hosts.forEach(function (h) {
    if (h.name === lq.host) return;
    var landing = h.leases.filter(function (l) { return l.landing; }).length;
    if (landing) arcs.push({ a:h.name, b:lq.host, col:C.gold, active:true, h:320, np:2 + Math.min(4, landing), sp:0.0005, ph:hash(h.name + 'lq'), id:'landq:' + h.name });
  });
  arcs.forEach(function (ar) {
    var pa = T.pos[ar.a], pb = T.pos[ar.b]; if (!pa || !pb) return;
    if (S.filter && !match(ar.a) && !match(ar.b)) return;
    var A = { x:pa.x, y:50, z:pa.z }, B = { x:pb.x, y:50, z:pb.z };
    var span = Math.sqrt((A.x - B.x) * (A.x - B.x) + (A.z - B.z) * (A.z - B.z));
    var hgt = ar.h + span * 0.12;
    var pts = []; for (var i = 0; i <= 30; i++) { var bp = bez(A, B, hgt, i / 30), q = P(bp.x, bp.y, bp.z); if (q) pts.push(q); }
    if (pts.length < 2) return;
    var mid = pts[Math.floor(pts.length / 2)];
    items.push({ z:mid.z, f:function () {
      if (ar.dashed) ctx.setLineDash([7, 6]);
      poly(ctx, pts, false);
      ctx.strokeStyle = rgba(ar.col, ar.active ? 0.38 : 0.3); ctx.lineWidth = ar.active ? 1.6 : 1.2; ctx.stroke();
      if (ar.active) { ctx.strokeStyle = rgba(ar.col, 0.08); ctx.lineWidth = 6; ctx.stroke(); }
      ctx.setLineDash([]);
      for (var k = 0; k < ar.np; k++) {
        var u = ((t * ar.sp) + ar.ph + k / ar.np) % 1, b = bez(A, B, hgt, u), p = P(b.x, b.y, b.z);
        if (!p) continue;
        glow(ctx, p.x, p.y, Math.max(5, 16 * p.s), ar.col, 0.7);
        ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(1, 2.2 * p.s), 0, Math.PI * 2); ctx.fill();
      }
    } });
  });
}
function t3Pick(x, y) {
  for (var i = T.picks.length - 1; i >= 0; i--) { var p = T.picks[i]; if ((p.x - x) * (p.x - x) + (p.y - y) * (p.y - y) <= p.r * p.r) return p; }
  return null;
}
T.cv.addEventListener('pointerdown', function (e) {
  var p = canvasPt(T.cv, e); T.cv.setPointerCapture(e.pointerId);
  T.drag = { sx:p.x, sy:p.y, lx:p.x, ly:p.y, moved:false }; T.cv.classList.add('grabbing'); hideTip();
});
T.cv.addEventListener('pointermove', function (e) {
  var p = canvasPt(T.cv, e), d = T.drag;
  if (d) {
    if (!d.moved && Math.abs(p.x - d.sx) + Math.abs(p.y - d.sy) > 3) { d.moved = true; if (T.orbit) { T.orbit = false; T.preset = ''; markPresets(); } }
    if (d.moved) { T.tg.yaw += (p.x - d.lx) * 0.006; T.tg.pitch = clamp(T.tg.pitch + (p.y - d.ly) * 0.005, 0.06, 1.52); }
    d.lx = p.x; d.ly = p.y; return;
  }
  var hit = t3Pick(p.x, p.y);
  T.cv.classList.toggle('pointing', !!hit);
  if (hit) { var n = graphNode(hit.id); showTip('<b>' + esc(hit.label || (n ? n.label : hit.id)) + '</b>' + (n && n.sublabel ? '<div class="mono" style="margin-top:3px">' + esc(n.sublabel) + '</div>' : ''), e.clientX, e.clientY); }
  else hideTip();
});
function tEnd() {
  var d = T.drag; if (!d) return;
  T.drag = null; T.cv.classList.remove('grabbing');
  if (!d.moved) { var hit = t3Pick(d.sx, d.sy); select(hit ? hit.id : null); }
}
T.cv.addEventListener('pointerup', tEnd);
T.cv.addEventListener('pointercancel', tEnd);
T.cv.addEventListener('pointerleave', function () { if (!T.drag) hideTip(); });
T.cv.addEventListener('wheel', function (e) { e.preventDefault(); T.tg.dist = clamp(T.tg.dist * Math.exp(e.deltaY * 0.0012), 260, 6000); }, { passive:false });
T.cv.addEventListener('dblclick', function () { applyPreset('overview'); });

/* ======================================================================
   Inspector
   ====================================================================== */
function select(id) {
  S.selected = id;
  if (id) { renderInspector(); $('insp').classList.add('open'); }
  else $('insp').classList.remove('open');
}
function lease(id) {
  var hs = S.snap.hosts;
  for (var i = 0; i < hs.length; i++) for (var j = 0; j < hs[i].leases.length; j++) if ('lease:' + hs[i].leases[j].id === id) return { l:hs[i].leases[j], h:hs[i] };
  return null;
}
function leaseRow(l) {
  var col = l.landing ? 'gold' : l.gate ? 'amber' : 'emerald';
  return '<div class="lrow" data-go="lease:' + esc(l.id) + '"><i style="background:var(--' + col + ')"></i><span class="t">' + esc(l.label || l.kind + ' lease') + ' <span class="muted">· ' + esc(l.holder) + '</span></span><span class="m">' + esc(l.kind) + ' · ' + fmtMs(Date.now() - l.acquired_at) + '</span></div>';
}
function renderInspector() {
  if (!S.snap || !S.selected) return;
  var id = S.selected, n = graphNode(id);
  var hn = n ? (n.kind === 'host' ? n.label : n.host) : (id.indexOf('host:') === 0 ? id.slice(5) : null);
  var hc = hn ? hostCard(hn) : null;
  if (!n && hc && id === 'host:' + hc.name) n = { id:id, kind:'host', label:hc.name, sublabel:hc.role, status:hostStatus(hc), weight:1, metrics:{} };
  if (!n && id.indexOf('task:') === 0) {
    var tkFallback = S.snap.tasks.find(function (x) { return 'task:' + x.id === id; });
    if (tkFallback) n = { id:id, kind:'task', label:tkFallback.title || tkFallback.id, sublabel:tkFallback.project_slug + ' · ' + tkFallback.role, host:tkFallback.host || undefined, group:tkFallback.project_slug, status:tkFallback.status === 'done' || tkFallback.status === 'closed' ? 'done' : tkFallback.status === 'blocked' ? 'warn' : 'working', weight:1, metrics:{} };
  }
  if (!n && id.indexOf('inst:') === 0) {
    var instFallback = S.snap.instances.find(function (x) { return 'inst:' + x.id === id; });
    if (instFallback) n = { id:id, kind:instFallback.role === 'orchestrator' ? 'coordinator' : 'agent', label:instFallback.role + ' · ' + instFallback.project_slug, sublabel:instFallback.harness + (instFallback.model ? '/' + instFallback.model : ''), group:instFallback.project_slug, status:instFallback.alive ? 'working' : 'idle', weight:1, metrics:{} };
  }
  var hH = $('insp-h'), hB = $('insp-b');
  if (!n) {
    hH.innerHTML = '<div><h3>' + esc(id) + '</h3><div class="sub">no longer in the live snapshot</div></div><button class="ix" data-close>×</button>';
    hB.innerHTML = '<div class="nil">This item finished or moved. It stays selected until you close the drawer.</div>';
    return;
  }
  var kc = KIND_COLOR[n.kind] || C.cyan, sc = STATUS_COLOR[n.status] || C.muted;
  var statusTone = { active:'cyan', working:'emerald', waiting:'indigo', landing:'gold', warn:'amber', critical:'coral', idle:'muted', done:'muted' }[n.status] || 'muted';
  hH.innerHTML = '<div class="glyph" style="background:' + rgba(kc, 0.12) + ';box-shadow:inset 0 0 0 1px ' + rgba(kc, 0.4) + ',0 0 22px -6px ' + rgba(kc, 0.7) + '"><span style="width:10px;height:10px;border-radius:' + (n.kind === 'host' ? '2px' : '50%') + ';background:' + kc + ';box-shadow:0 0 10px ' + kc + '"></span></div>' +
    '<div style="min-width:0"><h3>' + esc(n.label) + '</h3><div class="sub">' + esc(n.kind) + (n.sublabel ? ' · ' + esc(n.sublabel) : '') + '</div><div style="margin-top:6px;display:flex;gap:5px;flex-wrap:wrap">' + pill(n.status, statusTone, true) + (n.host && n.kind !== 'host' ? pill(n.host, 'cyan') : '') + (n.group && n.group !== n.host ? pill(n.group, 'muted') : '') + '</div></div><button class="ix" data-close title="Close (Esc)">×</button>';
  var b = '';
  if (hc && n.kind === 'host') {
    var ls = hc.samples;
    b += '<div class="is"><h4>Live <span>' + esc(hc.platform) + ' · ' + esc(hc.arch) + '</span></h4><div class="sparks">' +
      sparkCell('Load / core', ls.map(function (s) { return s.cores ? s.load1 / s.cores : 0; }), hc.loadPerCore, loadColor(hc.loadPerCore), 2, '') +
      sparkCell('RAM free', ls.map(function (s) { return s.mem_avail_gb; }), hc.memAvailGb, C.violet, 1, 'G') + '</div></div>';
  }
  if (n.kind === 'task') {
    var tid0 = id.indexOf('task:') === 0 ? id.slice(5) : id;
    var tk = S.snap.tasks.find(function (x) { return x.id === tid0; });
    if (tk) {
      b += '<div class="is"><h4>Task Contract <span>' + esc(tk.project_slug) + (tk.linear_ref ? ' · ' + esc(tk.linear_ref) : '') + '</span></h4>' +
        '<div style="font-size:12.5px;line-height:1.5;color:var(--text);margin-bottom:8px;white-space:pre-wrap">' + esc(tk.brief) + '</div>' +
        (tk.completion_condition ? '<div style="font-size:11.5px;color:var(--dim);margin-bottom:8px"><b>Done when:</b> ' + esc(tk.completion_condition) + '</div>' : '') +
        '<dl class="kvg"><dt>project</dt><dd>' + esc(tk.project_slug) + '</dd><dt>owner</dt><dd>' + esc(tk.owner_id) + '</dd>' +
        (tk.harness ? '<dt>runtime</dt><dd>' + esc(tk.harness + (tk.model ? '/' + tk.model : '') + (tk.effort ? ' @' + tk.effort : '')) + '</dd>' : '') +
        (tk.verifier_id ? '<dt>verifier</dt><dd>' + esc(tk.verifier_id) + '</dd>' : '') +
        (tk.branch ? '<dt>branch</dt><dd class="mono">' + esc(tk.branch) + '</dd>' : '') +
        (tk.worktree_path ? '<dt>worktree</dt><dd class="mono" style="word-break:break-all">' + esc(tk.worktree_path) + '</dd>' : '') +
        (tk.program ? '<dt>program</dt><dd>' + esc(tk.program + (tk.workstream ? ' / ' + tk.workstream : '')) + '</dd>' : '') +
        '</dl>' +
        (tk.latest_update ? '<div style="margin-top:8px;padding:7px 9px;border:1px solid var(--line);border-radius:8px;background:rgba(255,255,255,.02)"><div class="muted" style="font-size:10.5px">' + esc(tk.latest_update.from) + ' · ' + ago(tk.latest_update.at) + '</div><div style="font-size:11.5px;color:var(--dim);margin-top:2px">' + esc(tk.latest_update.text) + '</div></div>' : '') +
        '</div>';
    }
  }
  if (n.kind === 'agent' || n.kind === 'coordinator') {
    var iid0 = id.indexOf('inst:') === 0 ? id.slice(5) : id;
    var inst0 = S.snap.instances.find(function (x) { return x.id === iid0; });
    if (inst0) {
      b += '<div class="is"><h4>Agent Session <span>' + esc(inst0.project_slug) + '</span></h4><dl class="kvg">' +
        '<dt>role</dt><dd>' + esc(inst0.role) + ' (' + esc(inst0.mode) + ')</dd>' +
        '<dt>project</dt><dd>' + esc(inst0.project_slug) + '</dd>' +
        '<dt>runtime</dt><dd>' + esc(inst0.harness + (inst0.model ? '/' + inst0.model : '') + (inst0.effort ? ' @' + inst0.effort : '')) + '</dd>' +
        (inst0.branch ? '<dt>branch</dt><dd class="mono">' + esc(inst0.branch) + '</dd>' : '') +
        (inst0.cwd ? '<dt>cwd</dt><dd class="mono" style="word-break:break-all">' + esc(inst0.cwd) + '</dd>' : '') +
        (inst0.active_task_title ? '<dt>active task</dt><dd><a href="#" data-go="task:' + esc(inst0.active_task_id) + '">' + esc(inst0.active_task_title) + '</a></dd>' : '') +
        '<dt>last seen</dt><dd>' + ago(inst0.last_seen) + '</dd></dl>' +
        (inst0.latest_activity ? '<div style="margin-top:8px;font-size:11.5px;color:var(--dim)">' + esc(inst0.latest_activity) + '</div>' : '') +
        '</div>';
    }
  }
  if (n.kind === 'swarm' && hn) {
    var hostLive = S.snap.liveAgents.filter(function (a) { return a.host === hn; });
    if (hostLive.length) {
      b += '<div class="is"><h4>Live CLI Agents on ' + esc(hn) + ' <span>' + hostLive.length + '</span></h4>' + hostLive.map(function (a) {
        return '<div class="lrow"' + (a.instance_id ? ' data-go="inst:' + esc(a.instance_id) + '"' : '') + '><i style="background:var(--cyan)"></i><span class="t"><b>' + esc(a.project) + '</b>' + (a.branch ? ' <span class="mono muted">' + esc(a.branch) + '</span>' : '') + (a.task_title ? ' · ' + esc(a.task_title) : '') + '</span><span class="m">' + esc(a.harness) + ' · pid ' + a.pid + '</span></div>';
      }).join('') + '</div>';
    }
  }
  var m = n.metrics || {}, keys = Object.keys(m);
  if (keys.length) {
    b += '<div class="is"><h4>Metrics</h4><dl class="kvg">' + keys.map(function (k) { return '<dt>' + esc(k.replace(/_/g, ' ')) + '</dt><dd>' + esc(m[k]) + '</dd>'; }).join('') + '</dl></div>';
  }
  var es2 = S.snap.graph.edges.filter(function (e) { return e.source === id || e.target === id; });
  if (es2.length) {
    b += '<div class="is"><h4>Connections <span>' + es2.length + '</span></h4>' + es2.slice(0, 40).map(function (e) {
      var other = e.source === id ? e.target : e.source, on = graphNode(other);
      return '<div class="lrow" data-go="' + esc(other) + '"><i style="background:' + (EDGE_COLOR[e.kind] || C.muted) + '"></i><span class="t">' + (e.source === id ? '→ ' : '← ') + esc(on ? on.label : other) + (e.label ? ' <span class="muted">· ' + esc(e.label) + '</span>' : '') + '</span><span class="m">' + esc(e.kind) + (e.active ? ' ●' : '') + '</span></div>';
    }).join('') + '</div>';
  }
  var related = [];
  if (n.kind === 'lease' || n.kind === 'landq') { var lr = lease(id); if (lr) related = [lr.l]; }
  else if (hc) related = hc.leases;
  if (related.length) b += '<div class="is"><h4>Leases <span>' + related.length + '</span></h4>' + related.slice(0, 12).map(leaseRow).join('') + '</div>';
  if (n.kind === 'lease') { var lr2 = lease(id); if (lr2) b += '<div class="is"><h4>Lease</h4><dl class="kvg"><dt>kind</dt><dd>' + esc(lr2.l.kind) + '</dd><dt>holder</dt><dd>' + esc(lr2.l.holder) + '</dd><dt>task</dt><dd>' + esc(lr2.l.task_id || '—') + '</dd><dt>acquired</dt><dd>' + clock(lr2.l.acquired_at) + '</dd><dt>expires</dt><dd>' + clock(lr2.l.expires_at) + '</dd>' + (lr2.l.port != null ? '<dt>port</dt><dd>' + lr2.l.port + '</dd>' : '') + '</dl></div>'; }
  var finds = S.snap.diagnose.findings.filter(function (f) { return hn && f.host === hn; });
  if (finds.length) b += '<div class="is"><h4>Findings <span>' + finds.length + '</span></h4><div class="fgrp">' + finds.map(findingCard).join('') + '</div></div>';
  var refs = S.snap.refusals.filter(function (r) { return hn && r.hosts.some(function (x) { return x.host === hn; }); }).slice(-6).reverse();
  if (refs.length) b += '<div class="is"><h4>Recent refusals</h4>' + refs.map(function (r) {
    var cs = []; r.hosts.forEach(function (x) { if (x.host === hn) cs = cs.concat(x.causes); });
    return '<div class="lrow"><i style="background:var(--coral)"></i><span class="t">' + esc(r.actor) + ' <span class="muted">· ' + esc(r.kind) + '</span></span><span class="m">' + esc(cs.join(', ')) + ' · ' + ago(r.at) + '</span></div>';
  }).join('') + '</div>';
  var gn = G.nodes.get(id);
  b += '<div class="iact">' + (gn ? '<button class="btn" data-pin>' + (gn.pinned ? 'Unpin node' : 'Pin node') + '</button>' : '') +
    (hn && T.pos[hn] ? '<button class="btn" data-focus3d="' + esc(hn) + '">Focus in 3D</button>' : '') +
    (S.view !== 1 ? '<button class="btn" data-graph>Show in graph</button>' : '') + '</div>';
  hB.innerHTML = b;
}
$('insp').addEventListener('click', function (e) {
  var t = e.target;
  if (t.closest('[data-close]')) { select(null); return; }
  var go = t.closest('[data-go]'); if (go) { select(go.getAttribute('data-go')); return; }
  if (t.closest('[data-pin]')) { var g = G.nodes.get(S.selected); if (g) { g.pinned = !g.pinned; G.alpha = Math.max(G.alpha, 0.2); } renderInspector(); return; }
  var f3 = t.closest('[data-focus3d]'); if (f3) { setView(2); applyPreset('host:' + f3.getAttribute('data-focus3d')); return; }
  if (t.closest('[data-graph]')) { setView(1); var gg = G.nodes.get(S.selected); if (gg && G.W) { G.cam.tx = (G.W - 400) / 2 - gg.x * G.cam.k; G.cam.ty = G.H / 2 - gg.y * G.cam.k; } }
});

/* ======================================================================
   VIEW 3 · flow & metrics
   ====================================================================== */
var gid = 0;
function spark(vals, color, h) {
  var w = 200; h = h || 30;
  if (!vals.length) return '<div class="spark-empty">collecting samples…</div>';
  if (vals.length === 1) vals = [vals[0], vals[0]];
  var mn = Math.min.apply(null, vals), mx = Math.max.apply(null, vals);
  if (mx - mn < 1e-9) { mx = mn + 1; mn = mn - 1; }
  var n = vals.length, d = '';
  for (var i = 0; i < n; i++) { var x = i / (n - 1) * w, y = h - 2 - (vals[i] - mn) / (mx - mn) * (h - 5); d += (i ? 'L' : 'M') + x.toFixed(1) + ',' + y.toFixed(1); }
  var id = 'sg' + (++gid);
  return '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" width="100%" height="' + h + '"><defs><linearGradient id="' + id + '" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="' + color + '" stop-opacity=".3"/><stop offset="1" stop-color="' + color + '" stop-opacity="0"/></linearGradient></defs>' +
    '<path d="' + d + 'L' + w + ',' + h + 'L0,' + h + 'Z" fill="url(#' + id + ')"/><path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="1.6" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>';
}
function sparkCell(label, vals, cur, color, dec, unit) {
  var rng = vals.length ? fx(Math.min.apply(null, vals), dec) + '–' + fx(Math.max.apply(null, vals), dec) + unit : '';
  return '<div class="sp"><div class="h"><span>' + esc(label) + '</span><span class="v" style="color:' + color + '">' + fx(cur, dec) + '<small class="muted">' + unit + '</small></span></div>' + spark(vals, color) + '<div class="rng">' + rng + '</div></div>';
}
function hostCardHtml(h) {
  var st = hostStatus(h), acc = st === 'critical' ? C.coral : st === 'warn' ? C.amber : C.cyan;
  var s = h.samples, lc = loadColor(h.loadPerCore);
  var pressTone = h.pressure === 'critical' ? 'coral' : h.pressure === 'warn' ? 'amber' : 'emerald';
  var out = '<div class="panel hc" style="--accent:' + acc + '"><div class="top"><span style="width:9px;height:9px;border-radius:50%;background:' + (h.reachable ? acc : C.coral) + ';box-shadow:0 0 10px ' + acc + '"></span><div><div class="nm">' + esc(h.name) + (h.local ? ' <span class="pill tone-cyan" style="vertical-align:2px">local</span>' : '') + '</div><div class="meta">' + esc(h.role) + ' · ' + esc(h.platform) + '/' + esc(h.arch) + ' · ' + h.cores + ' cores · ' + fx(h.memTotalGb, 0) + 'G</div></div><div class="r">' +
    (h.reachable ? pill(h.pressure || 'ok', pressTone, true) : pill('unreachable', 'coral', true)) + (h.simsBooted ? pill(h.simsBooted + ' sims', 'violet') : '') + (h.queued ? pill(h.queued + ' queued', 'amber') : '') + (h.landingWaits ? pill(h.landingWaits + ' landing waits', 'gold') : '') + '</div></div>';
  if (!h.reachable) return out + '<div class="nil" style="color:var(--coral)">' + esc(h.error || 'host did not answer the probe') + '</div></div>';
  out += '<div class="sparks">' +
    sparkCell('Load / core', s.map(function (x) { return x.cores ? x.load1 / x.cores : 0; }), h.loadPerCore, lc, 2, '') +
    sparkCell('Available RAM', s.map(function (x) { return x.mem_avail_gb; }), h.memAvailGb, C.violet, 1, 'G') +
    sparkCell('Swap paging', s.map(function (x) { return x.swap_pages_s; }), h.swapPagesS, h.swapPagesS > 0 ? C.coral : C.muted, 0, '/s') +
    sparkCell('Agent procs', s.map(function (x) { return x.agent_procs; }), h.agentProcs, C.cyan, 0, '') + '</div>';
  var caps = Object.keys(h.capabilities);
  if (caps.length) out += '<div class="hrow">' + caps.sort().map(function (k) { return '<span class="badge' + (h.capabilities[k] ? '' : ' off') + '">' + esc(k) + '</span>'; }).join('') + '</div>';
  var kinds = {}; Object.keys(h.configuredCaps).forEach(function (k) { kinds[k] = 1; }); Object.keys(h.governorCaps).forEach(function (k) { kinds[k] = 1; });
  var kl = Object.keys(kinds).sort();
  if (kl.length) {
    var inUse = {}; h.leases.forEach(function (l) { inUse[l.kind] = (inUse[l.kind] || 0) + 1; });
    out += '<div class="sub-h">AIMD governor · in use / dynamic / max</div><div class="gov">' + kl.map(function (k) {
      var mx = h.configuredCaps[k] != null ? h.configuredCaps[k] : h.governorCaps[k];
      var dyn = h.governorCaps[k] != null ? h.governorCaps[k] : mx, used = inUse[k] || 0, cells = '';
      var total = Math.min(16, Math.max(mx || 0, 1));
      for (var i = 0; i < total; i++) cells += '<i class="' + (i < used ? 'f' : i >= dyn ? 'x' : '') + '"></i>';
      return '<div class="gv"><div class="h"><span>' + esc(k) + (h.admits.indexOf(k) >= 0 ? '' : ' <span style="color:var(--coral)">✕</span>') + '</span><b>' + used + ' / ' + dyn + '<span class="muted"> / ' + mx + '</span></b></div><div class="seg' + (dyn < mx ? ' lim' : '') + '">' + cells + '</div></div>';
    }).join('') + '</div>';
  }
  if (h.warmPool.total) {
    var sl = ''; for (var i = 0; i < Math.min(40, h.warmPool.total); i++) sl += '<i class="' + (i < h.warmPool.used ? 'u' : '') + '"></i>';
    out += '<div class="sub-h">Warm pool · ' + h.warmPool.used + ' / ' + h.warmPool.total + ' slots · ' + h.warmPool.repos + ' repos</div><div class="slots">' + sl + '</div>';
  }
  if (h.topProcs.length) {
    out += '<div class="sub-h">Top processes</div><table class="procs">' + h.topProcs.slice(0, 5).map(function (p) {
      return '<tr><td class="c" title="' + esc(p.command) + '">' + esc(p.command) + '</td><td class="n">' + fx(p.cpu, 0) + '%</td><td class="n">' + fmtMb(p.rssMb) + '</td></tr>';
    }).join('') + '</table>';
  }
  return out + '</div>';
}
function ganttHtml(width) {
  var s = S.snap, now = s.at, span = 3600000, w0 = now - span;
  var items = s.gantt.filter(function (g) { return g.endTs >= w0 && match(g.host + ' ' + g.kind + ' ' + g.label + ' ' + g.status); });
  var hostNames = s.hosts.map(function (h) { return h.name; });
  items.forEach(function (g) { if (hostNames.indexOf(g.host) < 0) hostNames.push(g.host); });
  var labelW = 118, axisH = 22, laneH = 18, gap = 4, rowPad = 8, plotW = Math.max(200, width - labelW - 8);
  function X(ts) { return labelW + clamp((ts - w0) / span, 0, 1) * plotW; }
  var rows = [], y = axisH;
  hostNames.forEach(function (hn) {
    var its = items.filter(function (g) { return g.host === hn; }).sort(function (a, b) { return a.startTs - b.startTs; });
    var lanes = [];
    its.forEach(function (g) { var li = 0; while (li < lanes.length && lanes[li] > g.startTs) li++; lanes[li] = Math.max(g.endTs, g.startTs + 20000); g._lane = li; });
    var n = Math.max(1, lanes.length), h = n * (laneH + gap) - gap + rowPad * 2;
    rows.push({ host:hn, its:its, y:y, h:h }); y += h;
  });
  var H = y + 6, out = '<svg width="' + width + '" height="' + H + '" viewBox="0 0 ' + width + ' ' + H + '">';
  out += '<defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="' + C.coral + '" stroke-opacity=".5" stroke-width="2"/></pattern></defs>';
  for (var m = 0; m <= 6; m++) {
    var tx = labelW + m / 6 * plotW, ts = w0 + m / 6 * span;
    out += '<line x1="' + tx + '" y1="' + (axisH - 4) + '" x2="' + tx + '" y2="' + H + '" stroke="' + C.line + '" stroke-dasharray="' + (m === 6 ? '0' : '2 4') + '"/>';
    out += '<text x="' + tx + '" y="12" fill="' + C.muted + '" font-size="10" text-anchor="' + (m === 0 ? 'start' : m === 6 ? 'end' : 'middle') + '">' + (m === 6 ? 'now' : '−' + (60 - m * 10) + 'm · ' + hm(ts)) + '</text>';
  }
  rows.forEach(function (r, ri) {
    if (ri % 2 === 0) out += '<rect x="0" y="' + r.y + '" width="' + width + '" height="' + r.h + '" fill="rgba(255,255,255,0.018)"/>';
    var hc = hostCard(r.host);
    out += '<circle cx="8" cy="' + (r.y + r.h / 2) + '" r="3.5" fill="' + (hc && hc.reachable ? C.emerald : C.coral) + '"/>';
    out += '<text x="18" y="' + (r.y + r.h / 2 + 4) + '" fill="' + C.text + '" font-size="12" font-weight="600">' + esc(r.host) + '</text>';
    if (!r.its.length) out += '<text x="' + (labelW + 8) + '" y="' + (r.y + r.h / 2 + 4) + '" fill="' + C.faint + '" font-size="11">idle</text>';
    r.its.forEach(function (g) {
      var x0 = X(g.startTs), x1 = Math.max(x0 + 3, X(g.endTs)), by = r.y + rowPad + g._lane * (laneH + gap);
      var col = g.status === 'failed' ? C.coral : g.status === 'landing' ? C.gold : (GANTT_COLOR[g.kind] || C.indigo);
      var key = 'g' + g.id; TIPS[key] = tipKV(g.label, [['kind', g.kind], ['host', g.host], ['status', g.status], ['window', clock(g.startTs) + ' → ' + (g.status === 'running' || g.status === 'landing' ? 'now' : clock(g.endTs))], ['duration', fmtMs(g.endTs - g.startTs)], ['warm pool', g.warmHit == null ? '' : g.warmHit ? 'hit' : 'miss'], ['peak RSS', g.peakRssMb != null ? fmtMb(g.peakRssMb) : ''], ['auto-tune', g.autoTunedReason || '']]);
      var fill = g.status === 'failed' ? 'url(#hatch)' : rgba(col, g.status === 'ok' ? 0.55 : 0.32);
      out += '<g data-tip="' + esc(key) + '" class="bar' + (g.status === 'running' || g.status === 'landing' ? ' run' : '') + '"><rect x="' + x0.toFixed(1) + '" y="' + by + '" width="' + (x1 - x0).toFixed(1) + '" height="' + laneH + '" rx="4" fill="' + fill + '" stroke="' + col + '" stroke-opacity="' + (g.status === 'ok' ? 0.5 : 0.95) + '"' + (g.status === 'landing' ? ' stroke-dasharray="4 3"' : '') + '/>';
      if (g.status === 'running' || g.status === 'landing') out += '<circle cx="' + (x1 - 5).toFixed(1) + '" cy="' + (by + laneH / 2) + '" r="2.6" fill="' + col + '"/>';
      if (g.warmHit) out += '<rect x="' + (x0 + 2).toFixed(1) + '" y="' + (by + 2) + '" width="3" height="' + (laneH - 4) + '" rx="1.5" fill="' + C.teal + '"/>';
      if (x1 - x0 > 64) {
        var maxCh = Math.floor((x1 - x0 - 16) / 6.2), lbl = g.label.length > maxCh ? g.label.slice(0, Math.max(1, maxCh - 1)) + '…' : g.label;
        out += '<text x="' + (x0 + (g.warmHit ? 9 : 7)).toFixed(1) + '" y="' + (by + 12.5) + '" fill="' + C.text + '" font-size="10.5" pointer-events="none">' + esc(lbl) + '</text>';
      }
      out += '</g>';
    });
  });
  out += '<line x1="' + (labelW + plotW) + '" y1="' + (axisH - 4) + '" x2="' + (labelW + plotW) + '" y2="' + H + '" stroke="' + C.cyan + '" stroke-opacity=".6"/>';
  return out + '</svg>';
}
function speedBadge(durs, label) {
  var v = durs.filter(function (x) { return x != null && x > 0; });
  if (v.length < 4) return '';
  var half = Math.floor(v.length / 2), before = median(v.slice(0, half)), after = median(v.slice(v.length - half));
  if (!before) return '';
  var pct = (before - after) / before, faster = pct > 0.02, slower = pct < -0.02;
  var tone = faster ? 'emerald' : slower ? 'coral' : 'muted';
  return '<span class="speed bg-' + tone + ' tone-' + tone + '" data-tip="' + label + '">' + (faster ? '▼ ' + Math.round(pct * 100) + '% faster' : slower ? '▲ ' + Math.round(-pct * 100) + '% slower' : '≈ flat') + ' <small>' + fmtS(before) + ' → ' + fmtS(after) + '</small></span>';
}
function bars(rows, baseline) {
  if (!rows.length) return '';
  var mx = Math.max.apply(null, rows.map(function (r) { return r.v || 0; }).concat([baseline || 0, 1]));
  return '<div class="bars">' + rows.map(function (r) {
    var tag = r.href ? 'a' : 'div', attrs = r.href ? ' href="' + esc(r.href) + '" target="_blank" rel="noopener"' : '';
    return '<' + tag + ' class="br-row"' + attrs + (r.tip ? ' data-tip="' + esc(r.tip) + '"' : '') + '><span class="l">' + esc(r.l) + (r.s ? '<small>' + esc(r.s) + '</small>' : '') + '</span><span class="tr"><span class="fl" style="width:' + ((r.v || 0) / mx * 100).toFixed(1) + '%;background:linear-gradient(90deg,' + rgba(r.c, 0.35) + ',' + r.c + ');box-shadow:0 0 12px -4px ' + r.c + '"></span>' + (baseline ? '<span class="bl" style="left:' + (baseline / mx * 100).toFixed(1) + '%"></span>' : '') + '</span><span class="v">' + esc(r.vl) + '</span></' + tag + '>';
  }).join('') + '</div>';
}
function renderFlow() {
  var s = S.snap, el = $('view-3'), st = el.scrollTop; gid = 0;
  Object.keys(TIPS).forEach(function (k) { if (k.charAt(0) !== 'd') delete TIPS[k]; });
  var width = Math.max(480, el.clientWidth - 40 - 34);
  var legend = Object.keys(GANTT_COLOR).map(function (k) { return '<span class="lg"><i style="background:' + GANTT_COLOR[k] + '"></i>' + k + '</span>'; }).join('') + '<span class="lg"><i style="background:' + C.teal + ';width:3px"></i>warm hit</span><span class="lg"><i style="background:transparent;border:1px solid ' + C.coral + '"></i>failed</span>';
  var gCount = s.gantt.filter(function (g) { return g.endTs >= s.at - 3600000; }).length;
  var h = '<div class="stack">';
  h += '<section class="panel gantt"><div class="ph"><h2>Live Gantt · last 60 min</h2><span class="note">' + gCount + ' runs & leases</span><div class="r">' + legend + '</div></div>' + (gCount ? ganttHtml(width) : '<div class="nil">No runs or leases in the last hour. Bars appear here when heijunka places work.</div>') + '</section>';
  var hosts = s.hosts.filter(function (x) { return match(x.name + ' ' + x.role + ' ' + x.platform + ' ' + x.leases.map(function (l) { return l.label + ' ' + l.holder; }).join(' ')); });
  h += '<div class="sec-title">Hosts · ' + hosts.length + '</div><div class="hostgrid">' + (hosts.length ? hosts.map(hostCardHtml).join('') : '<div class="panel nil">No hosts match.</div>') + '</div>';
  // landq
  var lq = s.landq.slice(-14);
  var lqRows = lq.map(function (x, i) { var c = x.status === 'failed' ? C.coral : x.status === 'running' ? C.cyan : C.gold; TIPS['l' + i] = tipKV(x.label, [['sha', (x.sha || '').slice(0, 10)], ['status', x.status], ['started', x.started_at], ['duration', fmtS(x.duration_s)]]); return { l:x.label, s:(x.sha || '').slice(0, 7), v:x.duration_s || 0, vl:x.status === 'running' && x.duration_s == null ? 'running' : fmtS(x.duration_s), c:c, tip:'l' + i }; });
  var lqDur = lq.map(function (x) { return x.duration_s; });
  var lqBase = lqDur.filter(function (x) { return x; }).length >= 4 ? median(lqDur.filter(function (x) { return x; }).slice(0, Math.floor(lqDur.filter(function (x) { return x; }).length / 2))) : 0;
  TIPS.lqs = 'Median of the older half of trains vs the newer half. Dashed line: the older median.';
  TIPS.scs = 'Median wall time of the older half of static-checks runs vs the newer half.';
  var sc = s.staticChecks.slice(-12);
  var scRows = sc.map(function (x, i) {
    var g = x.gates || {}, names = Object.keys(g), bad = names.filter(function (n) { return g[n] && g[n].status !== 'ok' && g[n].status !== 'pass' && g[n].status !== 'passed'; });
    var slow = names.slice().sort(function (a, b) { return (g[b].seconds || 0) - (g[a].seconds || 0); }).slice(0, 4);
    TIPS['s' + i] = tipKV('static-checks · ' + (x.ok ? 'pass' : 'fail'), [['when', x.ts], ['wall', fmtS(x.wall_s)], ['gates', String(names.length)], ['failing', bad.join(', ')]].concat(slow.map(function (n) { return [n, fmtS(g[n].seconds)]; })));
    var t0 = parseTs(x.ts);
    return { l:t0 ? hm(t0) + ' · ' + new Date(t0).toLocaleDateString(undefined, { month:'short', day:'numeric' }) : String(x.ts), s:names.length + ' gates', v:x.wall_s, vl:fmtS(x.wall_s), c:x.ok ? C.emerald : C.coral, tip:'s' + i };
  });
  var ci = s.ciRuns.slice(0, 12);
  var ciRows = ci.map(function (x, i) {
    var c = x.conclusion === 'success' ? C.emerald : x.conclusion === 'failure' ? C.coral : x.status !== 'completed' ? C.cyan : C.amber;
    TIPS['c' + i] = tipKV(x.name, [['branch', x.branch], ['status', x.status], ['conclusion', x.conclusion || '—'], ['duration', fmtS(x.duration_s)], ['created', x.created_at]]);
    return { l:x.name, s:x.branch, v:x.duration_s || 0, vl:x.duration_s == null ? x.status : fmtS(x.duration_s), c:c, tip:'c' + i, href:x.url };
  });
  h += '<div class="sec-title">Dev & CI performance</div><div class="g3">';
  h += '<section class="panel"><div class="ph"><h2>Merge queue / landings</h2><div class="r">' + speedBadge(lqDur, 'lqs') + '</div></div>' + (lqRows.length ? bars(lqRows, lqBase) : '<div class="nil">No merge queue runs recorded yet.</div>') + '</section>';
  h += '<section class="panel"><div class="ph"><h2>Gate / check wall time</h2><div class="r">' + speedBadge(sc.map(function (x) { return x.wall_s; }), 'scs') + '</div></div>' + (scRows.length ? bars(scRows, 0) : '<div class="nil">No full gate check logs recorded yet.</div>') + '</section>';
  h += '<section class="panel"><div class="ph"><h2>Recent CI runs</h2><span class="note">' + ci.length + '</span></div>' + (ciRows.length ? bars(ciRows, 0) : '<div class="nil">No CI runs (gh unavailable or none recent).</div>') + '</section>';
  h += '</div>';
  h += runMetricsHtml();
  h += '</div>';
  el.innerHTML = h; el.scrollTop = st;
}
var RM_COLS = [['ts', 'When', 0], ['host', 'Host', 0], ['label', 'Command', 0], ['effective_kind', 'Kind', 0], ['warm_hit', 'Warm', 1], ['wait_ms', 'Wait', 1], ['install_ms', 'Install', 1], ['exec_ms', 'Exec', 1], ['peak_rss_mb', 'Peak RSS', 1], ['peak_cpu_pct', 'Peak CPU', 1], ['exit_code', 'Exit', 1], ['auto_tuned_reason', 'Auto-tune', 0]];
function runMetricsHtml() {
  var rows = S.snap.runMetrics.filter(function (r) { return match(r.host + ' ' + r.cmd + ' ' + (r.label || '') + ' ' + r.effective_kind + ' ' + (r.auto_tuned_reason || '')); });
  var k = S.sort.key, dir = S.sort.dir;
  rows = rows.slice().sort(function (a, b) {
    var x = k === 'label' ? (a.label || a.cmd) : a[k], y = k === 'label' ? (b.label || b.cmd) : b[k];
    if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
    return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * dir;
  }).slice(0, 250);
  var maxExec = Math.max.apply(null, rows.map(function (r) { return r.exec_ms || 0; }).concat([1]));
  var warm = S.snap.runMetrics.filter(function (r) { return r.warm_hit; }).length, tuned = S.snap.runMetrics.filter(function (r) { return r.auto_tuned_reason; }).length;
  var h = '<section class="panel"><div class="ph"><h2>Run metrics</h2><span class="note">' + S.snap.runMetrics.length + ' runs · ' + warm + ' warm hits · ' + tuned + ' auto-tuned</span><div class="r muted" style="font-size:11px">click a column to sort</div></div>';
  if (!rows.length) return h + '<div class="nil">No runs recorded' + (S.filter ? ' for this filter' : ' yet') + '.</div></section>';
  h += '<div class="tw"><table class="t"><thead><tr>' + RM_COLS.map(function (c) { return '<th data-sort="' + c[0] + '"' + (k === c[0] ? ' class="s"' : '') + (c[2] ? ' style="text-align:right"' : '') + '>' + c[1] + (k === c[0] ? (dir > 0 ? ' ▲' : ' ▼') : '') + '</th>'; }).join('') + '</tr></thead><tbody>';
  rows.forEach(function (r) {
    var kindCell = r.requested_kind !== r.effective_kind ? '<span class="muted">' + esc(r.requested_kind) + ' →</span> ' + esc(r.effective_kind) : esc(r.effective_kind);
    h += '<tr><td class="mono muted">' + hm(r.ts) + ' <span style="color:var(--faint)">' + ago(r.ts) + '</span></td><td>' + esc(r.host) + '</td><td class="c" title="' + esc(r.cmd) + '">' + esc(r.label || r.cmd) + '</td><td>' + kindCell + '</td>' +
      '<td class="n">' + (r.warm_hit ? '<span class="tone-teal">● hit</span>' : '<span class="muted">miss</span>') + '</td><td class="n">' + fmtMs(r.wait_ms) + '</td><td class="n">' + fmtMs(r.install_ms) + '</td>' +
      '<td class="n"><span class="minibar" style="width:' + Math.max(2, (r.exec_ms || 0) / maxExec * 56).toFixed(0) + 'px"></span>' + fmtMs(r.exec_ms) + '</td><td class="n">' + fmtMb(r.peak_rss_mb) + '</td><td class="n">' + (r.peak_cpu_pct == null ? '—' : fx(r.peak_cpu_pct, 0) + '%') + '</td>' +
      '<td class="n" style="color:' + (r.exit_code === 0 ? C.emerald : C.coral) + '">' + r.exit_code + '</td><td>' + (r.auto_tuned_reason ? '<span class="pill tone-violet solid bg-violet" title="' + esc(r.auto_tuned_reason) + '">auto-tuned</span> <span class="muted" style="font-size:11px">' + esc(r.auto_tuned_reason.slice(0, 60)) + '</span>' : '<span class="muted">—</span>') + '</td></tr>';
  });
  return h + '</tbody></table></div></section>';
}
$('view-3').addEventListener('click', function (e) {
  var th = e.target.closest('th[data-sort]'); if (!th) return;
  var k = th.getAttribute('data-sort');
  if (S.sort.key === k) S.sort.dir = -S.sort.dir; else { S.sort.key = k; S.sort.dir = k === 'host' || k === 'label' || k === 'effective_kind' ? 1 : -1; }
  renderFlow();
});

/* ======================================================================
   VIEW 4 · diagnose & tune
   ====================================================================== */
function findingCard(f) {
  var sv = SEV[f.severity] || SEV.info;
  return '<div class="fc" style="--acc:' + sv.c + '"><div class="h">' + pill(sv.l, sv.tone, true) + pill(String(f.category || '').replace(/_/g, ' '), 'muted') + (f.host ? pill(f.host, 'cyan') : '') + '<span class="ti">' + esc(f.title) + '</span></div>' +
    (f.detail ? '<div class="de">' + esc(f.detail) + '</div>' : '') + (f.recommendation ? '<div class="rec"><b>→</b><span>' + esc(f.recommendation) + '</span></div>' : '') + '</div>';
}
function cooldownText(until) {
  var ms = until - Date.now();
  return ms > 0 ? 'cooling · ' + fmtMs(ms) : 'ready';
}
function renderTune() {
  var s = S.snap, el = $('view-4'), st = el.scrollTop, dg = s.diagnose;
  Object.keys(TIPS).forEach(function (k) { if (k.charAt(0) === 'd') delete TIPS[k]; });
  var finds = dg.findings.filter(function (f) { return match(f.severity + ' ' + f.category + ' ' + (f.host || '') + ' ' + f.title + ' ' + f.detail + ' ' + f.recommendation); });
  var sum = dg.summary;
  var h = '<div class="stack">';
  h += '<div class="sevs">' + ['critical', 'warn', 'info'].map(function (k) {
    var sv = SEV[k], n = sum[k] || 0;
    return '<div class="sevc" style="border-color:' + (n ? rgba(sv.c, 0.35) : 'var(--line)') + ';background:' + (n ? rgba(sv.c, 0.06) : 'rgba(9,11,16,.45)') + '"><div class="n" style="color:' + (n ? sv.c : C.muted) + '">' + n + '</div><div class="l">' + sv.l + ' findings</div></div>';
  }).join('') + '<div class="sevc"><div class="n" style="color:' + C.violet + '">' + s.governors.filter(function (g) { return g.dynamic_cap < g.max_cap; }).length + '<span class="muted" style="font-size:14px"> / ' + s.governors.length + '</span></div><div class="l">governors backed off</div></div>' +
    '<div class="sevc"><div class="n" style="color:' + (s.fleet.refusalsLastHour ? C.coral : C.emerald) + '">' + s.fleet.refusalsLastHour + '</div><div class="l">refusals · last hour</div></div></div>';
  h += '<div class="g2" style="align-items:start"><section class="panel"><div class="ph"><h2>Diagnose</h2><span class="note">' + (dg.at ? 'ran ' + ago(dg.at) : '') + '</span></div>';
  if (!dg.findings.length) h += '<div class="okb"><svg width="18" height="18" viewBox="0 0 20 20"><circle cx="10" cy="10" r="9" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m6 10.5 2.6 2.6L14 7.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>Fleet healthy. No findings.</div>';
  else if (!finds.length) h += '<div class="nil">No findings match the filter.</div>';
  else ['critical', 'warn', 'info'].forEach(function (k) {
    var fs = finds.filter(function (f) { return f.severity === k; }); if (!fs.length) return;
    h += '<div class="fgh" style="color:' + SEV[k].c + '">' + SEV[k].l + ' · ' + fs.length + '</div><div class="fgrp">' + fs.map(findingCard).join('') + '</div>';
  });
  h += '</section>';
  // governors
  var govs = s.governors.filter(function (g) { return match(g.host + ' ' + g.kind + ' ' + (g.last_backoff_reason || '')); }).slice().sort(function (a, b) { return a.host === b.host ? String(a.kind).localeCompare(String(b.kind)) : a.host.localeCompare(b.host); });
  h += '<div class="stack"><section class="panel"><div class="ph"><h2>AIMD governors</h2><span class="note">configured ceiling vs live dynamic cap</span></div>';
  if (!govs.length) h += '<div class="nil">No governor state yet. Caps sit at their configured ceiling.</div>';
  else {
    h += '<div class="tw" style="max-height:none"><table class="t"><thead><tr><th>Host</th><th>Kind</th><th>Cap</th><th>State</th><th>Last backoff</th><th style="text-align:right">Updated</th></tr></thead><tbody>';
    govs.forEach(function (g) {
      var lim = g.dynamic_cap < g.max_cap, cells = '', tot = Math.min(16, Math.max(1, g.max_cap));
      for (var i = 0; i < tot; i++) cells += '<i class="' + (i < g.dynamic_cap ? 'f' : 'x') + '"></i>';
      var cooling = g.cooldown_until > Date.now();
      h += '<tr><td>' + esc(g.host) + '</td><td class="mono">' + esc(g.kind) + '</td><td style="min-width:130px"><div style="display:flex;justify-content:space-between;font-family:var(--mono);font-size:11px"><b style="color:' + (lim ? C.amber : C.emerald) + '">' + g.dynamic_cap + '</b><span class="muted">/ ' + g.max_cap + '</span></div><div class="seg' + (lim ? ' lim' : '') + '">' + cells + '</div></td>' +
        '<td>' + (cooling ? '<span class="pill tone-amber solid bg-amber" data-until="' + g.cooldown_until + '">' + cooldownText(g.cooldown_until) + '</span>' : lim ? pill('recovering · clean ' + ago(g.clean_since).replace(' ago', ''), 'cyan', true) : pill('at ceiling', 'emerald', true)) + '</td>' +
        '<td class="w">' + (g.last_backoff_reason ? esc(g.last_backoff_reason) : '<span class="muted">—</span>') + '</td><td class="n muted">' + ago(g.updated_at) + '</td></tr>';
    });
    h += '</tbody></table></div>';
  }
  h += '</section>';
  // tune events
  var evs = s.tuneEvents.filter(function (e) { return match(e.host + ' ' + e.category + ' ' + e.action + ' ' + e.reason + ' ' + e.details); }).slice().sort(function (a, b) { return b.ts - a.ts; }).slice(0, 80);
  var catTone = { workload:'cyan', governor:'violet', diagnose:'amber' };
  h += '<section class="panel"><div class="ph"><h2>Auto-tune audit feed</h2><span class="note">' + s.tuneEvents.length + ' events</span></div>';
  h += evs.length ? '<div class="feed">' + evs.map(function (e) {
    return '<div class="fe"><div class="tm">' + hm(e.ts) + '<br><span style="color:var(--faint)">' + ago(e.ts) + '</span></div><div><div class="hd">' + pill(e.category, catTone[e.category] || 'muted', true) + '<b>' + esc(e.action) + '</b><span class="muted">' + esc(e.host) + '</span></div><div class="rs">' + esc(e.reason) + '</div>' + (e.details ? '<div class="dt" title="' + esc(e.details) + '">' + esc(e.details) + '</div>' : '') + '</div></div>';
  }).join('') + '</div>' : '<div class="nil">No auto-tune decisions yet.</div>';
  h += '</section></div></div>';
  // refusals
  var refs = s.refusals.filter(function (r) { return match(r.actor + ' ' + r.kind + ' ' + (r.label || '') + ' ' + r.hosts.map(function (x) { return x.host + ' ' + x.causes.join(' '); }).join(' ')); });
  var byActor = {}, causeTot = {};
  refs.forEach(function (r) {
    var a = r.actor || 'unknown'; byActor[a] = byActor[a] || { tot:0, c:{} };
    r.hosts.forEach(function (x) { (x.causes.length ? x.causes : ['refused']).forEach(function (c) { byActor[a].c[c] = (byActor[a].c[c] || 0) + 1; byActor[a].tot++; causeTot[c] = (causeTot[c] || 0) + 1; }); });
  });
  var actors = Object.keys(byActor).sort(function (a, b) { return byActor[b].tot - byActor[a].tot; }).slice(0, 10);
  var causes = Object.keys(causeTot).sort(function (a, b) { return causeTot[b] - causeTot[a]; }).slice(0, 8);
  var hmax = 1; actors.forEach(function (a) { causes.forEach(function (c) { hmax = Math.max(hmax, byActor[a].c[c] || 0); }); });
  h += '<div class="g2" style="align-items:start"><section class="panel"><div class="ph"><h2>Refusal heatmap</h2><span class="note">caller × cause · ' + refs.length + ' refusals</span></div>';
  if (!actors.length) h += '<div class="nil">No refusals in the window. Every placement was admitted.</div>';
  else {
    h += '<div class="heat" style="grid-template-columns:minmax(110px,170px) repeat(' + causes.length + ',minmax(54px,1fr))"><span></span>' + causes.map(function (c) { return '<span class="hh" title="' + esc(c) + '">' + esc(c.replace(/_/g, ' ')) + '</span>'; }).join('');
    actors.forEach(function (a) {
      h += '<span class="hl" title="' + esc(a) + '">' + esc(a) + '</span>';
      causes.forEach(function (c) {
        var v = byActor[a].c[c] || 0, key = 'dh' + a + '|' + c;
        TIPS[key] = tipKV(a, [['cause', c], ['refusals', String(v)]]);
        h += '<span class="hcell" data-tip="' + esc(key) + '" style="background:' + (v ? rgba(C.coral, 0.12 + 0.78 * v / hmax) : 'rgba(255,255,255,0.025)') + ';color:' + (v ? C.text : C.faint) + '">' + (v || '·') + '</span>';
      });
    });
    h += '</div>';
  }
  h += '</section><section class="panel"><div class="ph"><h2>Refusal feed</h2></div>';
  h += refs.length ? '<div class="feed">' + refs.slice().sort(function (a, b) { return b.at - a.at; }).slice(0, 60).map(function (r) {
    return '<div class="fe"><div class="tm">' + hm(r.at) + '<br><span style="color:var(--faint)">' + ago(r.at) + '</span></div><div><div class="hd">' + pill(r.kind, 'coral', true) + '<b>' + esc(r.actor) + '</b>' + (r.label ? '<span class="muted">' + esc(r.label) + '</span>' : '') + '</div><div class="rs">' + r.hosts.map(function (x) { return '<span class="mono" style="color:var(--text)">' + esc(x.host) + '</span> <span class="muted">' + esc(x.causes.join(', ') || 'refused') + '</span>'; }).join(' · ') + '</div></div></div>';
  }).join('') + '</div>' : '<div class="nil">No refusals recorded.</div>';
  h += '</section></div></div>';
  el.innerHTML = h; el.scrollTop = st;
}

/* ======================================================================
   VIEW 5 · work & projects
   ====================================================================== */
function taskTone(st) {
  if (st === 'done' || st === 'closed') return { c:C.emerald, t:'emerald' };
  if (st === 'blocked' || st === 'failed') return { c:C.coral, t:'coral' };
  if (st === 'review' || st === 'verifying') return { c:C.amber, t:'amber' };
  return { c:C.indigo, t:'indigo' };
}
function renderWork() {
  var s = S.snap, el = $('view-5'), st = el.scrollTop;
  var tasks = s.tasks.filter(function (t) {
    return match([t.title, t.brief, t.project_slug, t.role, t.owner_id, t.host || '', t.branch || '', t.program || '', t.workstream || '', t.linear_ref || '', t.status, t.harness || '', t.model || '', t.latest_update ? t.latest_update.text : ''].join(' '));
  });
  var insts = s.instances.filter(function (i) {
    return match([i.id, i.role, i.project_slug, i.harness, i.model || '', i.branch || '', i.cwd || '', i.active_task_title || '', i.latest_activity || '', i.status].join(' '));
  });
  var live = s.liveAgents.filter(function (a) {
    return match([a.project, a.harness, a.host, a.branch || '', a.cwd || '', a.task_title || '', String(a.pid)].join(' '));
  });
  var activeTasks = tasks.filter(function (t) { return t.status !== 'done' && t.status !== 'closed'; });
  var aliveInsts = insts.filter(function (i) { return i.alive; });
  var groups = {};
  function grp(slug, root) {
    var k = slug || 'unscoped';
    if (!groups[k]) groups[k] = { slug:k, root:root || null, tasks:[], insts:[], live:[] };
    else if (root && !groups[k].root) groups[k].root = root;
    return groups[k];
  }
  tasks.forEach(function (t) { grp(t.project_slug, t.project_root).tasks.push(t); });
  insts.forEach(function (i) { grp(i.project_slug, i.project_root).insts.push(i); });
  live.forEach(function (a) { grp(a.project, a.cwd).live.push(a); });
  var projList = Object.keys(groups).map(function (k) { return groups[k]; }).sort(function (a, b) {
    var sa = a.tasks.filter(function (t) { return t.status !== 'done' && t.status !== 'closed'; }).length * 4 + a.insts.filter(function (i) { return i.alive; }).length * 3 + a.live.length * 2 + a.tasks.length;
    var sb = b.tasks.filter(function (t) { return t.status !== 'done' && t.status !== 'closed'; }).length * 4 + b.insts.filter(function (i) { return i.alive; }).length * 3 + b.live.length * 2 + b.tasks.length;
    return sb !== sa ? sb - sa : a.slug.localeCompare(b.slug);
  });

  var h = '<div class="stack">';
  h += '<div class="sevs">' +
    '<div class="sevc"><div class="n" style="color:' + C.indigo + '">' + activeTasks.length + '<span class="muted" style="font-size:14px"> / ' + tasks.length + '</span></div><div class="l">Active tasks</div></div>' +
    '<div class="sevc"><div class="n" style="color:' + C.teal + '">' + projList.length + '</div><div class="l">Projects with activity</div></div>' +
    '<div class="sevc"><div class="n" style="color:' + C.emerald + '">' + aliveInsts.length + '<span class="muted" style="font-size:14px"> / ' + insts.length + '</span></div><div class="l">Live sessions</div></div>' +
    '<div class="sevc"><div class="n" style="color:' + C.cyan + '">' + live.length + '</div><div class="l">Live CLI processes</div></div>' +
    '</div>';

  h += '<div class="sec-title">Active Work by Project</div>';
  if (!projList.length) {
    h += '<section class="panel"><div class="nil">No tasks, sessions, or agent processes' + (S.filter ? ' match this filter' : ' detected yet') + '.</div></section>';
  } else {
    projList.forEach(function (p) {
      var openT = p.tasks.filter(function (t) { return t.status !== 'done' && t.status !== 'closed'; }).length;
      var liveI = p.insts.filter(function (i) { return i.alive; }).length;
      h += '<section class="panel"><div class="ph"><h2>' + esc(p.slug) + '</h2>' +
        (p.root ? '<span class="note mono" title="' + esc(p.root) + '">' + esc(p.root) + '</span>' : '') +
        '<div class="r" style="display:flex;gap:6px;flex-wrap:wrap">' +
        (openT ? pill(openT + ' open task' + (openT === 1 ? '' : 's'), 'indigo', true) : '') +
        (liveI ? pill(liveI + ' live session' + (liveI === 1 ? '' : 's'), 'emerald', true) : '') +
        (p.live.length ? pill(p.live.length + ' CLI proc' + (p.live.length === 1 ? '' : 's'), 'cyan') : '') +
        '</div></div>';

      if (p.tasks.length) {
        var sortedTasks = p.tasks.slice().sort(function (a, b) {
          var da = a.status === 'done' || a.status === 'closed' ? 1 : 0;
          var db = b.status === 'done' || b.status === 'closed' ? 1 : 0;
          return da !== db ? da - db : b.updated_at - a.updated_at;
        });
        h += '<div class="fgrp" style="margin-bottom:' + (p.insts.length || p.live.length ? '14px' : '0') + '">';
        sortedTasks.forEach(function (t) {
          var tt = taskTone(t.status);
          var rt = t.harness ? t.harness + (t.model ? '/' + t.model : '') + (t.effort ? ' @' + t.effort : '') : '';
          var briefBody = (t.brief || '').trim();
          var shortBrief = briefBody.length > 260 ? briefBody.slice(0, 260) + '…' : briefBody;
          h += '<div class="fc" data-open-node="task:' + esc(t.id) + '" style="--acc:' + tt.c + ';cursor:pointer">' +
            '<div class="h">' + pill(t.status, tt.t, true) + pill(t.role, 'muted') +
            (t.host ? pill(t.host, 'cyan') : '') +
            (rt ? pill(rt, 'violet') : '') +
            (t.linear_ref ? pill(t.linear_ref, 'amber') : '') +
            (t.program ? pill(t.program + (t.workstream ? ' / ' + t.workstream : ''), 'teal') : '') +
            '<span class="ti">' + esc(t.title) + '</span>' +
            '<span class="muted mono" style="margin-left:auto;font-size:10.5px">' + ago(t.updated_at) + '</span></div>' +
            (shortBrief && shortBrief !== t.title ? '<div class="de" style="white-space:pre-wrap">' + esc(shortBrief) + '</div>' : '') +
            '<div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:6px;font-size:11px;color:var(--muted)">' +
            '<span>owner: <b style="color:var(--dim);font-weight:500">' + esc(t.owner_id) + '</b></span>' +
            (t.verifier_id ? '<span>verifier: <b style="color:var(--dim);font-weight:500">' + esc(t.verifier_id) + '</b></span>' : '') +
            (t.branch ? '<span class="mono">branch: ' + esc(t.branch) + '</span>' : '') +
            (t.completion_condition ? '<span>done when: <span style="color:var(--dim)">' + esc(t.completion_condition.slice(0, 120)) + '</span></span>' : '') +
            '</div>' +
            (t.latest_update ? '<div class="rec"><b>' + esc(t.latest_update.from) + ' · ' + ago(t.latest_update.at) + '</b><span>' + esc(t.latest_update.text.slice(0, 220)) + '</span></div>' : '') +
            '</div>';
        });
        h += '</div>';
      }

      if (p.insts.length) {
        h += '<div class="sub-h" style="margin-bottom:6px">Registered Agent Sessions</div><div class="tw" style="max-height:260px;margin-bottom:' + (p.live.length ? '12px' : '0') + '"><table class="t"><thead><tr><th>Role</th><th>Runtime</th><th>Branch / CWD</th><th>Working on</th><th>Status</th><th style="text-align:right">Seen</th></tr></thead><tbody>';
        p.insts.slice().sort(function (a, b) { return (b.alive ? 1 : 0) - (a.alive ? 1 : 0) || b.last_seen - a.last_seen; }).forEach(function (i) {
          var rt = i.harness + (i.model ? '/' + i.model : '') + (i.effort ? ' @' + i.effort : '');
          h += '<tr data-open-node="inst:' + esc(i.id) + '" style="cursor:pointer">' +
            '<td><b>' + esc(i.role) + '</b> <span class="muted" style="font-size:10.5px">' + esc(i.mode) + '</span></td>' +
            '<td class="mono" style="color:var(--dim)">' + esc(rt) + '</td>' +
            '<td class="c" title="' + esc(i.cwd || '') + '">' + (i.branch ? '<span class="tone-teal">' + esc(i.branch) + '</span> ' : '') + '<span class="muted">' + esc(i.cwd || '—') + '</span></td>' +
            '<td class="w">' + (i.active_task_title ? '<a href="#" data-open-node="task:' + esc(i.active_task_id) + '" style="color:var(--cyan);text-decoration:none">' + esc(i.active_task_title) + '</a>' : i.latest_activity ? esc(i.latest_activity.slice(0, 120)) : '<span class="muted">—</span>') + '</td>' +
            '<td>' + pill(i.alive ? 'live' : (i.status || 'idle'), i.alive ? 'emerald' : 'muted', i.alive) + (i.unread ? ' ' + pill(i.unread + ' unread', 'violet') : '') + '</td>' +
            '<td class="n muted">' + ago(i.last_seen) + '</td></tr>';
        });
        h += '</tbody></table></div>';
      }

      if (p.live.length) {
        h += '<div class="sub-h" style="margin-bottom:6px">Live Local CLI Processes</div><div class="tw" style="max-height:220px"><table class="t"><thead><tr><th>Harness</th><th>Host</th><th>PID</th><th>Branch</th><th>Working Directory</th><th>Matched Task</th></tr></thead><tbody>';
        p.live.forEach(function (a) {
          h += '<tr' + (a.instance_id ? ' data-open-node="inst:' + esc(a.instance_id) + '" style="cursor:pointer"' : '') + '>' +
            '<td>' + pill(a.harness, 'cyan') + '</td>' +
            '<td>' + esc(a.host) + '</td>' +
            '<td class="mono muted">' + a.pid + '</td>' +
            '<td class="mono" style="color:var(--teal)">' + esc(a.branch || '—') + '</td>' +
            '<td class="c" title="' + esc(a.cwd || '') + '">' + esc(a.cwd || '—') + '</td>' +
            '<td class="w">' + (a.task_title ? esc(a.task_title) : a.instance_id ? '<span class="mono muted">' + esc(a.instance_id) + '</span>' : '<span class="muted">unregistered session</span>') + '</td></tr>';
        });
        h += '</tbody></table></div>';
      }

      h += '</section>';
    });
  }
  h += '</div>';
  el.innerHTML = h; el.scrollTop = st;
}
$('view-5').addEventListener('click', function (e) {
  var nodeEl = e.target.closest('[data-open-node]');
  if (!nodeEl) return;
  if (nodeEl.tagName === 'A') e.preventDefault();
  select(nodeEl.getAttribute('data-open-node'));
});

/* ================= global wiring ================= */
$('tabs').addEventListener('click', function (e) { var b = e.target.closest('button[data-v]'); if (b) setView(Number(b.getAttribute('data-v'))); });
$('pause').addEventListener('click', togglePause);
var qTimer = 0;
$('q').addEventListener('input', function () {
  var v = this.value.trim().toLowerCase();
  clearTimeout(qTimer);
  qTimer = setTimeout(function () { S.filter = v; S.dirty[3] = true; S.dirty[4] = true; S.dirty[5] = true; renderVisible(); }, 120);
});
document.addEventListener('keydown', function (e) {
  var tag = e.target && e.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    if (e.key === 'Escape') { e.target.value = ''; S.filter = ''; S.dirty[3] = S.dirty[4] = S.dirty[5] = true; renderVisible(); e.target.blur(); }
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key >= '1' && e.key <= '5') { setView(Number(e.key)); e.preventDefault(); }
  else if (e.key === '/') { $('q').focus(); $('q').select(); e.preventDefault(); }
  else if (e.key === 'p' || e.key === 'P') togglePause();
  else if (e.key === 'f' || e.key === 'F') { if (S.view === 1) fitGraph(); else if (S.view === 2) applyPreset('overview'); }
  else if (e.key === 'Escape') { if (S.selected) select(null); }
});
var resizeTimer = 0;
window.addEventListener('resize', function () {
  resizeCanvases();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(function () { if (S.view === 3 && S.snap) renderFlow(); }, 150);
});
setInterval(function () {
  renderConn();
  Array.prototype.forEach.call(document.querySelectorAll('[data-until]'), function (el) { el.textContent = cooldownText(Number(el.getAttribute('data-until'))); });
}, 1000);

function loop(t) {
  if (S.view === 1) {
    if (!G.W) resizeCanvases();
    if (G.alpha > 0.004 || G.drag) gTick();
    drawGraph(t);
  } else if (S.view === 2) {
    if (!T.W) resizeCanvases();
    draw3d(t);
  }
  requestAnimationFrame(loop);
}

(function boot() {
  var hv = (location.hash || '').slice(1);
  Object.keys(VIEW_HASH).forEach(function (k) { if (VIEW_HASH[k] === hv) setView(Number(k)); });
  renderConn();
  requestAnimationFrame(loop);
  fetch('/api/snapshot', { cache:'no-store' })
    .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(function (d) { if (!S.snap) apply(d); })
    .catch(function () {})
    .then(connect);
})();
})();
</script>
</body>
</html>
`;
