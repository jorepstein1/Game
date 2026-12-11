'use strict';
/* Hearthold — browser UI: rendering, input, timers and localStorage.
   All game rules live in sim.js; this file only reads `state`/`calc` and calls sim actions. */

const SAVE_KEY = 'hearthold-save-v1';          // storage slot (the name predates save versions; the version is the `v` field)
const BACKUP_KEY = SAVE_KEY + '-unreadable';    // copy of a save that failed to load
const TAB_KEY = SAVE_KEY + '-tab';              // id of the tab that currently owns the save
const TAB_ID = Date.now().toString(36) + Math.random().toString(36).slice(2);

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let lastTick = Date.now(); // wall-clock time the simulation has been advanced to

const BAR_SETTLE_MS = 350; // a second tap on the bottom bar is ignored this long after a tap that swapped its buttons

// UI-only state: nothing here is saved.
const ui = {
  screen: 'city',
  sel: {},               // { build: id } or { tile: 'x,y' }
  tab: 'build',
  sheet: false,          // phones: whether the tab's panel is open as a sheet over the map
  popKey: null,          // tile to play the placement animation on
  mapN: 0,               // map size last drawn; 0 forces a recentre on the hall
  mapPans: false,
  barMode: '',           // what the bottom bar is showing: 'build', 'tile' or 'terrain'
  barTapAt: -Infinity,   // when, and in which mode, the bar was last tapped
  barTapMode: '', barTapX: 0, barTapY: 0,
  warnedStarve: false,
  paused: false,         // another tab took over the save
  saveFailed: false,
  askedPersist: false,
};

// ───────────────────────── DOM patching ─────────────────────────
// Regions are described as HTML strings, then synced into the live DOM node by node. Unchanged output
// is skipped entirely, and changed output keeps existing elements, so focus, scroll position and a
// press in progress all survive a re-render.
const lastHTML = new WeakMap();
function patch(el, html) {
  if (lastHTML.get(el) === html) return;
  lastHTML.set(el, html);
  const tpl = document.createElement('template'); tpl.innerHTML = html;
  syncChildren(el, tpl.content);
}
function syncChildren(dst, src) {
  let d = dst.firstChild, s = src.firstChild;
  while (s) {
    const nextS = s.nextSibling;
    if (!d) dst.appendChild(s);
    else if (d.nodeType !== s.nodeType || d.nodeName !== s.nodeName) { dst.replaceChild(s, d); d = s.nextSibling; }
    else {
      if (d.nodeType === 1) {
        for (const a of [...d.attributes]) if (!s.hasAttribute(a.name)) d.removeAttribute(a.name);
        for (const a of s.attributes) if (d.getAttribute(a.name) !== a.value) d.setAttribute(a.name, a.value);
        syncChildren(d, s);
      } else if (d.nodeValue !== s.nodeValue) d.nodeValue = s.nodeValue;
      d = d.nextSibling;
    }
    s = nextS;
  }
  while (d) { const next = d.nextSibling; dst.removeChild(d); d = next; }
}

// ───────────────────────── Rendering: city screen ─────────────────────────
const costHTML = (cost, plain) => '<span class="cost">' + Object.keys(cost).map(r =>
  `<span class="${!plain && state.run.res[r] < cost[r] ? 'lack' : ''}">${RESOURCES[r].icon} ${fmt(cost[r])}</span>`).join('') + '</span>';
const tileAt = key => state.run.tiles[key];
// What a purchase would add each second at today's multipliers, for its card: "+4.0 gold/s".
// A trade's card also says what it uses up: "uses 1.2 iron/s".
const addsHTML = adds => { const ks = Object.keys(adds).filter(r => adds[r] > 0), us = Object.keys(adds).filter(r => adds[r] < -1e-9); // a trade that would leave the others hungrier can cost gold
  return (ks.length ? '<span class="adds">adds ' + ks.map(r => `<b>${fmtRate(adds[r])}</b> ${RESOURCES[r].icon}`).join(' ') + '</span>' : '')
    + (us.length ? '<span class="uses">uses ' + us.map(r => `${fmtRate(-adds[r]).slice(1)} ${RESOURCES[r].icon}`).join(' ') + '</span>' : ''); };
// The staffing the town would have with `work` more jobs to fill: a new workplace thins every other one when housing is short.
const staffAfter = work => Math.min(1, state.run.pop / Math.max(1, calc.need + (work || 0)));
// Buildings that feed or are the trades (food and every trade, iron and the forges, the Guildhall and the Tavern) are
// previewed with the game's own rules, so a Farm's card shows the gold its food brings the trades and a Blacksmith's the iron it uses.
// Lumber Camps eat spare food too, so a camp's card, and a Farm's or Mill's once a camp stands, are previewed the same way (the wood the camps make from the food).
const TRADE_LINKED = ['farm', 'mill', 'market', 'tavern', 'mine', 'smith', 'guild'];
const anyTrade = () => count('market') + count('smith') + count('guild') > 0;
const fedLinked = id => TRADES[id] || id === 'lumber' || (TRADE_LINKED.includes(id) && anyTrade()) || ((id === 'farm' || id === 'mill') && count('lumber') > 0);
function diffAdds(after) { const before = compute({ staff: calc.staff }), a = {};
  for (const r in before.base) { const d = after.base[r] - before.base[r]; if (Math.abs(d) > 1e-9) a[r] = d; } return a; }
function buildAdds(id) { const d = BUILDINGS[id], a = {}, L = kindLevel(id), st = d.work ? staffAfter(d.work * L) : 1;
  if (id === 'tavern') return anyTrade() ? bestPlotAdds('tavern', 'gold') : a;
  if (id === 'sawmill') { const o = sawmillBest().adds; for (const r in o) o[r] *= st; return o; }
  if (fedLinked(id)) { const o = diffAdds(afterBuild(id)); for (const r in o) o[r] *= st; return o; }
  if (d.glob) for (const r in calc.base) { if (calc.base[r] > 0) a[r] = calc.base[r] * d.glob * L; }
  else for (const r in d.out || {}) a[r] = d.out[r] * levelMultAt(id, L) * calc.mult * researchMult(id) * (d.out.food ? repBonus('food') : 1) * st;
  return a; }
// A Farm's or Mill's card, once the trades or camps eat: the food it makes, then what the eaters make of it, so a card
// never shows wood or gold alone: "adds +1.5 food; the Woodcutters make +0.4 wood from it".
function feedAddsHTML(id) {
  const d = BUILDINGS[id], st = d.work ? staffAfter(d.work * kindLevel(id)) : 1, before = compute({ staff: calc.staff }), after = afterBuild(id);
  const food = (after.foodMade - before.foodMade) * st, made = {}, who = [];
  for (const r of ['gold', 'wood']) { const x = (after.base[r] - before.base[r]) * st; if (x >= 0.05) made[r] = x; } // under 0.05 it would print as +0.0
  if (made.gold) who.push('trades'); if (made.wood) who.push('Woodcutters');
  const list = o => Object.keys(o).map(r => `<b>${fmtRate(o[r])}</b> ${RESOURCES[r].icon}`).join(' ');
  return food > 1e-9 ? `<span class="adds">adds ${list({ food })}${who.length ? `<span class="via">; the ${who.join(' and ')} make ${list(made)} from it</span>` : ''}</span>` : '';
}
// A Tavern does something only beside trades, a Sawmill only beside Lumber Camps: the card shows what it would add
// (of `res`) on the best open plot beside one. bestPlot also says where that is.
function bestPlot(id, res) { let best = { adds: {}, key: null }; const r = mapRadius(), run = state.run;
  for (let x = MAP_MID - r; x <= MAP_MID + r; x++) for (let y = MAP_MID - r; y <= MAP_MID + r; y++) {
    const k = x + ',' + y; if (run.tiles[k] || run.terrain[x][y] !== 'plain' || !givesTo(id, x, y)) continue;
    const o = diffAdds(afterBuild(id, k)); if ((o[res] || 0) > (best.adds[res] || 0)) best = { adds: o, key: k }; }
  return best; }
const bestPlotAdds = (id, res) => bestPlot(id, res).adds;
// The Sawmill's best plot: the wood it would add there, how many camps it would touch and whether it is by water.
function sawmillBest() { const b = bestPlot('sawmill', 'wood'); if (!b.key) return { adds: {}, camps: 0, water: false };
  const [x, y] = xy(b.key); return { adds: b.adds, camps: givesTo('sawmill', x, y), water: byWater(x, y) }; }
// What a Sawmill gives each Lumber Camp beside it, at the kind's level, by water or not.
const sawBoost = water => BUILDINGS.lumber.adj.building.sawmill * Math.sqrt(kindLevel('sawmill')) * (water ? 1 + SAWMILL_WATER : 1);
const campsText = n => n + ' ' + (n === 1 ? 'Lumber Camp' : plural('lumber'));
// The Sawmill's plot when placing one, in a line that fits two lines of a phone strip.
function sawmillPick() { const b = sawmillBest();
  if (!b.camps) return count('lumber') ? 'No open plot touches a Lumber Camp: clear land beside one, or build camps first.' : 'Build Lumber Camps first: it boosts the camps beside it.';
  return `Best plot: <b>${fmtRate(b.adds.wood || 0)}</b> ${RESOURCES.wood.icon}, beside ${campsText(b.camps)}${b.water ? ', by water' : ''}. Plots marked ▲ touch camps.`; }
// What a standing Sawmill does: the camps beside it, its boost, whether it is by water, and the wood it adds.
function sawmillLines(key) { const [x, y] = xy(key), n = givesTo('sawmill', x, y), w = byWater(x, y), tiles = state.run.tiles, keep = tiles[key];
  delete tiles[key]; const without = compute({ staff: calc.staff }); tiles[key] = keep; const wood = calc.base.wood - without.base.wood;
  return [n ? `Boosting <b>${campsText(n)}</b>${wood >= 0.05 ? `: <b>${fmtRate(wood)}</b> ${RESOURCES.wood.icon}` : ''}` : 'Boosting nothing: build Lumber Camps beside it',
    w ? `<span class="nw">By water: <b>${pct(sawBoost(true))}</b></span> <span class="nw">to each camp<span class="wide"> beside it</span></span>` : `<span class="nw">No water beside it: <b>${pct(sawBoost(false))}</b></span><span class="wide"> to each camp beside it (${pct(sawBoost(true))} by water)</span>`]; }
// The Sawmills that touch a camp (upgrading them is what counts): none, or whether every one of them is by water.
const sawmillsAtWork = () => Object.keys(state.run.tiles).filter(k => { const t = state.run.tiles[k]; return t.kind === 'building' && t.id === 'sawmill' && givesTo('sawmill', ...xy(k)) > 0; });
const sawmillsIdle = () => !sawmillsAtWork().length;
// Names of a kind in the plural, for "Upgrade all Farms", "Quarries", "Churches".
const plural = id => { const n = BUILDINGS[id].name; return /y$/.test(n) ? n.slice(0, -1) + 'ies' : /(ch|sh|s|x)$/.test(n) ? n + 'es' : n + 's'; };
const tileLevel = t => t.kind === 'hall' ? t.level : kindLevel(t.id);
// What one more level of a kind does to the whole town: the change in income, housing and jobs.
function kindUpgradeEffect(id) {
  const after = afterKindUpgrade(id), adds = {};
  for (const r in calc.base) { const d = after.base[r] - calc.base[r]; if (d > 1e-9) adds[r] = d; }
  return { adds, gold: after.base.gold - calc.base.gold, wood: after.base.wood - calc.base.wood, starved: after.supply < 0.995, campsShort: after.campWanted > 0 && after.campSupply < 0.995, housing: after.cap - calc.cap, jobs: after.need - calc.need };
}
// Plain effect text for the upgrade button: "output ×3", the flat gain for Cottages, Farms and Mills, housing for Cottages.
function kindUpgradeText(id, fx) {
  const d = BUILDINGS[id], parts = [];
  if (d.glob) parts.push('all production ' + pct(d.glob * count(id)));
  else if (TRADES[id] && fx.starved && !(id === 'guild' && guildsIdle())) parts.push('gold ' + fmtRate(fx.gold)); // short of food: the trades' true gain, which can be a loss
  else if (id === 'tavern') { const L = kindLevel(id);
    parts.push(tavernsIdle() ? 'no effect yet: no Tavern is beside a trade' : 'food saving ' + tavernCut(L) + ' → ' + tavernCut(L + 1) + (fx.gold > 0.05 ? ' · gold ' + fmtRate(fx.gold) : '')); }
  else if (id === 'sawmill') parts.push(sawmillsIdle() ? 'no effect yet: no Sawmill is beside a Lumber Camp' : (w => 'boost ' + pct(sawBoost(w)) + ' → ' + pct(sawBoost(w) * Math.sqrt((kindLevel(id) + 1) / kindLevel(id))))(sawmillsAtWork().every(k => byWater(...xy(k)))) + (fx.wood >= 0.05 ? ' · wood ' + fmtRate(fx.wood) : ''));
  else if (!d.out) { const b = BUILDINGS.market.adj.building[id] || 0, L = kindLevel(id); // the Guildhall
    parts.push(guildsIdle() ? 'no effect yet: no Guildhall is beside a Market or Blacksmith' : 'boost ' + pct(b * Math.sqrt(L)) + ' → ' + pct(b * Math.sqrt(L + 1))); }
  else if (id === 'lumber' && fx.campsShort) parts.push('wood ' + fmtRate(fx.wood)); // short of food after it: the camps' true gain, not ×3
  else if (!d.linear) parts.push('output ×' + OUT_GROWTH);
  else for (const r in fx.adds) parts.push(fmtRate(fx.adds[r]) + ' ' + RESOURCES[r].icon);
  if ((TRADES[id] && !(id === 'guild' && guildsIdle())) || id === 'lumber') parts.push('food ×' + TRADE_NEED_GROWTH);
  if (id === 'lumber' && fx.gold <= -0.05) parts.push('gold ' + fmtRate(fx.gold)); // camps first: hungrier camps leave the trades less
  if (fx.housing > 0) parts.push('+' + fmt(fx.housing) + ' housing');
  if (fx.jobs > 0) parts.push('needs ' + fmt(fx.jobs) + ' more ' + sprite('pop', 'villagers'));
  return parts.map((p, i) => `<span class="part">${p}${i < parts.length - 1 ? ' ·' : ''}</span>`).join(' '); // the line breaks after a "·", never inside a part
}
// The one upgrade button of a building's kind, for the inspector and the phone bar.
// The phone bar is narrow and already names the kind above the button, so it passes short and leaves the name out.
function kindUpgradeButton(id, cls, short) {
  const c = kindUpgradeCost(id), L = kindLevel(id), fx = kindUpgradeEffect(id), ok = canAfford(c) && L < MAX_LEVEL;
  return `<button class="${cls}${ok ? '' : ' cant'}" data-act="upkind" data-id="${id}"><b>Upgrade all${short ? '' : ' ' + plural(id)} to level ${L + 1}</b>${costHTML(c)}<span class="eff">${kindUpgradeText(id, fx)}</span>${hallDelay(c, fx.adds, fx.jobs)}</button>`;
}
const kindLine = id => `level ${kindLevel(id)} · ${count(id)} standing`;
function researchAdds(r) { const a = {}; if (!r.mult) return a;
  if (Object.keys(r.mult).some(id => fedLinked(id) && id !== 'lumber')) { const had = state.run.research[r.id]; state.run.research[r.id] = 1;
    const after = compute({ staff: calc.staff }); if (had) state.run.research[r.id] = had; else delete state.run.research[r.id]; return diffAdds(after); }
  for (const k in calc.tiles) { const t = state.run.tiles[k], o = BUILDINGS[t.id] && BUILDINGS[t.id].out; if (o && r.mult[t.id]) for (const res in o) a[res] = (a[res] || 0) + o[res] * calc.tiles[k].mult * (r.mult[t.id] - 1); }
  return a; }
// The trades in plain words, for the resource bar, the panels and the build cards.
const pctOf = x => Math.round(Math.max(0, Math.min(1, x)) * 100) + '%';
const tavernCut = l => pctOf(1 - 1 / (1 + TAVERN_SAVING * Math.sqrt(l))); // the share of food a Tavern of level l saves a trade beside it
// Who eats the spare food, in the order they eat it: "Trades eat 3 of 10 spare food/s (100% fed), then Woodcutters 7 (60% fed)".
const anyEater = () => anyTrade() || count('lumber') > 0;
function tradeLine() {
  const n = x => fmtRate(x).slice(1, -2), t = anyTrade() && { who: 'Trades', used: calc.foodUsed, fed: calc.supply }, c = count('lumber') > 0 && { who: 'Woodcutters', used: calc.campUsed, fed: calc.campSupply };
  const [a, b] = state.meta.feedFirst === 'camps' ? [c || t, c && t] : [t || c, t && c];
  return `${a.who} eat ${n(a.used)} of ${n(calc.surplus)} spare food/s (${pctOf(a.fed)} fed)` + (b ? `, then ${b.who} ${n(b.used)} (${pctOf(b.fed)} fed)` : '');
}
// What would feed the Lumber Camps, when they are short.
function campNote() {
  if (calc.campSupply >= 0.995) return '';
  if (calc.surplus > 0 && anyTrade() && state.meta.feedFirst !== 'camps' && calc.campUsed <= 1e-9) return 'The trades eat first and leave them nothing: more Farms or a Mill would feed them, or feed the Woodcutters first.';
  return calc.surplus <= 0 ? 'No spare food: build Farms or a Mill.' : `Woodcutters take at most ${pctOf(WOOD_SHARE)} of the spare food that comes to them: more Farms or a Mill would feed them${anyTrade() && state.meta.feedFirst !== 'camps' ? ' (the trades eat first)' : ''}.`;
}
// The same in a few words that fit the phone strip: "Fed 15%: add Farms", or "Fed 0%: the trades eat first" when they leave nothing.
function campWhy() {
  const why = calc.campWanted <= 0 ? 'no workers' : calc.campSupply >= 0.995 ? `fully fed, ×${1 + WOOD_FED} wood` : calc.surplus > 0 && anyTrade() && state.meta.feedFirst !== 'camps' && calc.campUsed <= 1e-9 ? 'the trades eat first' : 'add Farms';
  return `Fed <b>${pctOf(calc.campSupply)}</b>: ${why}`;
}
// All the camps together, in plain words: "Woodcutters get 1.5 of the 9.6 food/s they want".
const campLine = () => `Woodcutters get ${fmtRate(calc.campUsed).slice(1, -2)} of the ${fmtRate(calc.campWanted).slice(1, -2)} food/s they want`;
// Who eats the spare food first: on Lumber Camp and trade panels, once the town has both (before that there is nothing to choose).
function feedFirstHTML() {
  if (!(count('lumber') > 0 && anyTrade())) return '';
  const on = state.meta.feedFirst, b = (who, label) => `<button class="seg${on === who ? ' on' : ''}" data-act="feedFirst" data-id="${who}" aria-pressed="${on === who}">${label}</button>`;
  return `<p class="stat feedfirst"><span class="nw">Spare food goes first to:</span> <span class="segs">${b('trades', 'Trades')}${b('camps', 'Woodcutters')}</span></p>`;
}
const forgeLine = () => `Forges use ${fmtRate(calc.ironUsed).slice(1, -2)} iron/s (running at ${pctOf(calc.smithRun)})`;
// What would feed the trades, when they are short.
function tradeNote() {
  if (calc.supply >= 0.995) return '';
  return calc.surplus <= 0 ? 'No spare food: build Farms or a Mill.' : 'More Farms, a Mill or a Tavern beside them would feed them.';
}
// On a trade's build card, while the trades already standing are short of their supply.
function tradeWarning(id) {
  if (TRADES[id] && anyTrade() && calc.supply < 0.995) return `<p class="warn small">Trades are ${pctOf(calc.supply)} fed: Farms, a Mill${count('tavern') ? '' : ' or a Tavern'} first.</p>`;
  if (id === 'smith' && count('smith') && calc.smithRun < 0.995) return `<p class="warn small">Forges run at ${pctOf(calc.smithRun)}: Mines first.</p>`;
  return '';
}
// The Markets and Blacksmiths beside a Guildhall, by kind.
function guildTrades(key) {
  const [x, y] = xy(key), n = { market: 0, smith: 0 };
  for (const [a, b] of neighbors(x, y)) { const t = state.run.tiles[a + ',' + b]; if (t && t.kind === 'building' && hasOwn(n, t.id)) n[t.id]++; }
  return n;
}
// True when no Guildhall of the town touches a Market or Blacksmith: upgrading them would change nothing yet.
// Upgrades are by kind, so one Guildhall beside a trade is enough for the upgrade to count.
const guildsIdle = () => !Object.keys(state.run.tiles).some(k => { const t = state.run.tiles[k]; if (t.kind !== 'building' || t.id !== 'guild') return false; const n = guildTrades(k); return n.market + n.smith > 0; });
// What a Guildhall is boosting: the Markets and Blacksmiths beside it.
function guildLine(key) {
  const n = guildTrades(key);
  const parts = Object.keys(n).filter(id => n[id]).map(id => n[id] + ' ' + (n[id] > 1 ? plural(id) : BUILDINGS[id].name));
  return parts.length ? `Boosting <b>${parts.join(' and ')}</b> by ${pct(BUILDINGS.market.adj.building.guild * Math.sqrt(kindLevel('guild')))}` : 'Boosting nothing: build Markets or Blacksmiths beside it';
}
// The trades beside a Tavern, by kind, and whether any Tavern of the town touches one.
function tavernTrades(key) {
  const [x, y] = xy(key), n = { market: 0, smith: 0, guild: 0 };
  for (const [a, b] of neighbors(x, y)) { const t = state.run.tiles[a + ',' + b]; if (t && t.kind === 'building' && hasOwn(n, t.id)) n[t.id]++; }
  return n;
}
const tavernsIdle = () => !Object.keys(state.run.tiles).some(k => { const t = state.run.tiles[k]; if (t.kind !== 'building' || t.id !== 'tavern') return false; const n = tavernTrades(k); return n.market + n.smith + n.guild > 0; });
function tavernLine(key) {
  const n = tavernTrades(key), cut = tavernCut(kindLevel('tavern'));
  const parts = Object.keys(n).filter(id => n[id]).map(id => n[id] + ' ' + (n[id] > 1 ? plural(id) : BUILDINGS[id].name));
  return parts.length ? `Feeding <b>${parts.join(', ')}</b>: ${cut} less food` : 'Feeding nothing: build Markets, Blacksmiths or Guildhalls beside it';
}
// One line on the rested bonus: what it is doing now, or how far off it is.
function restLine() { const left = REST_AFTER_HOURS * 3600 - state.run.away;
  if (left > 0) return `${sprite('rest')} Rest: time away counts extra once the town has worked undisturbed for ${fmtDuration(left)} more since your last purchase.`;
  return `${sprite('rest')} Rested: time away counts extra, because the town has worked undisturbed since your last purchase.`; }
// Says so when abdication is open, wherever the player might be wondering what to do next.
const abdicateLine = () => canPrestige() ? `${sprite('crown')} <b>You can abdicate: ${fmt(pendingCrowns())} Crowns on offer</b>${pendingCrowns() >= CROWN_GOAL ? ', a good offer' : `; ${CROWN_GOAL} or more pays best`}. See the Realm tab.` : '';
// While the next hall is within HALL_NEAR_HOURS of income: what buying this would do to the wait for it.
const HALL_NEAR_HOURS = 12;
function hallDelay(cost, adds, work) {
  // no estimate while the town is short of hands, or would be after this purchase: the sum below assumes full staffing
  if (calc.staff < 1 || staffAfter(work) < 1 || !nextHallOpen()) return ''; // and none with no next hall to wait for
  const hall = tileAt(HALL_KEY), w = hallWait(); if (!isFinite(w) || w > HALL_NEAR_HOURS * 3600 || !canAfford(cost)) return '';
  const hc = upgradeCost(hall); let after = 0;
  for (const r in hc) { const need = hc[r] - state.run.res[r] + (cost[r] || 0), rate = calc.base[r] + ((adds && adds[r]) || 0); if (need > 0) after = Math.max(after, rate > 0 ? need / rate : Infinity); }
  const d = after - w, name = hallName(hall.level + 1);
  return d > 60 ? `<span class="delay">delays the ${name} by about ${isFinite(d) ? fmtDuration(d) : 'a long while'}</span>` : d < -60 ? `<span class="adds">brings the ${name} about ${fmtDuration(-d)} closer</span>` : '';
}
const AHall = level => 'A' + aHall(level).slice(1); // "A Royal Palace", to start a sentence
const crownsText = n => fmt(n) + (n === 1 ? ' Crown' : ' Crowns');
// With no next hall to raise (the last one, or the next needs more Crowns held): where the reign stands, what is
// left to do in it, and when a grander hall opens, with a note when abdicating now would hold enough Crowns for it.
// `short` is the phone strip's version, at most three lines that fit at 360px; the phone bar carries the unlock
// (hallBarNote), so the strip leaves it out. offer: false leaves out the Crowns on offer (where the abdicate line gives them).
function hallReach() { const lock = hallLocked(), after = state.meta.crowns + pendingCrowns(); return lock && canPrestige() && after >= lock.need ? after : 0; }
function hallEndLines(offer) {
  const name = hallName(hallLevel()), lock = hallLocked(), n = crownsText(pendingCrowns()), reach = hallReach(), was = offer === false ? '' : ` (${n} on offer)`;
  return { head: lock ? `The ${name} is the height of this reign.` : `The ${name} is the grandest hall there is.`,
    left: `Left to do: build Monuments (Research tab) and abdicate from the Realm tab${was}.`,
    opens: lock ? `${AHall(lock.level)} opens at ${lock.need} Crowns held (${fmt(state.meta.crowns)}/${lock.need}).${reach ? ` Abdicating now takes you to ${fmt(reach)}.` : ''}` : '',
    short: [lock ? 'The height of this reign.' : 'The grandest hall there is.', `Build Monuments, then abdicate (${n} on offer).`].concat(reach ? [`Abdicating now takes you to ${fmt(reach)} Crowns held.`] : []) };
}
// The phone bar where the hall's upgrade button would be: the unlock (or, at the last hall, where to go), never a button.
function hallBarNote() {
  const lock = hallLocked();
  return `<div class="bb act wide note"><b>${lock ? `${hallName(lock.level)} at ${lock.need} Crowns held (${fmt(state.meta.crowns)}/${lock.need})` : 'Abdicate from the Realm tab'}</b></div>`;
}
// The next hall: its price and how long the town needs to afford it at today's income. Shown at the top of Build.
function hallHint() {
  const hall = tileAt(HALL_KEY), icon = tileKind(hall).icon(hall);
  if (!nextHallOpen()) { const end = hallEndLines(!abdicateLine()); // the Crowns on offer once: in the abdicate line when it shows
    return `<button class="card hallhint" data-act="hall"><div class="ic">${icon}</div><div class="bd"><div class="nm">${end.head}</div><div class="muted when">${end.left}${end.opens ? ' ' + end.opens : ''}</div>${abdicateLine() ? `<div class="when">${abdicateLine()}</div>` : ''}<div class="muted when">${restLine()}</div></div></button>`; }
  const c = upgradeCost(hall), w = hallWait(), name = hallName(hall.level + 1);
  const when = w === 0 ? '<b class="ready">Ready to raise: tap here.</b>' : isFinite(w) ? `At this rate: ${name} in about <b>${fmtDuration(w)}</b>.` : 'Not all of this is being produced yet.';
  return `<button class="card hallhint${w === 0 ? ' glowcard' : ''}" data-act="hall"><div class="ic">${icon}</div><div class="bd"><div class="nm">Next: ${name}</div>${costHTML(c)}<div class="muted when">${when} Purchases that add income bring it closer; anything else puts it off.</div>${abdicateLine() ? `<div class="when">${abdicateLine()}</div>` : ''}<div class="muted when">${restLine()}</div></div></button>`;
}

function renderResources() {
  const run = state.run, res = run.res;
  let h = '';
  for (const r in RESOURCES) {
    if (r === 'iron' && hallLevel() < 3 && !res.iron) continue;
    if (r === 'stone' && !res.stone && !count('quarry')) continue;
    const bad = r === 'food' && run.starving;
    const tip = RESOURCES[r].name + (r === 'food' && anyEater() ? '. ' + tradeLine() : r === 'iron' && count('smith') ? '. ' + forgeLine() : '');
    h += `<div class="chip${bad ? ' bad' : ''}" title="${tip}"><span>${RESOURCES[r].icon}<b>${fmt(res[r])}</b></span><small class="${calc.rates[r] < 0 ? 'neg' : ''}">${fmtRate(calc.rates[r]).replace('/s', '<i>/s</i>')}</small></div>`;
  }
  const full = foodRateAt(calc.cap), hungry = run.pop < calc.cap - 0.5 && full < 0 && !run.starving;
  h += `<div class="chip${calc.staff < 1 ? ' bad' : ''}" title="Population of housing${hungry ? ' (short of food, so no one is moving in)' : ''}. Jobs to fill: ${fmt(calc.need)}${calc.staff < 1 ? ' (understaffed)' : ''}. Food upkeep: ${foodPerPop(run.pop).toFixed(2)} per villager per second. At full housing: food ${fmtRate(full)}"><span>${sprite('pop', 'villagers')}<b>${fmt(run.pop)}</b></span><small class="${calc.staff < 1 || hungry ? 'neg' : ''}">of ${fmt(calc.cap)}</small></div>`;
  if (state.meta.crowns) h += `<div class="chip crown timed" title="Crowns: ${pct(CROWN_BONUS)} production each"><span>${sprite('crown', 'Crowns')}</span><small><b>${fmt(state.meta.crowns)}</b></small></div>`;
  patch($('res'), h);
  const bar = $('res'); bar.classList.toggle('more', bar.scrollWidth > bar.clientWidth + 1 && bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 1);
  patch($('clickval'), '+' + fmt(clickValue()));
  $('clicker').hidden = !canCollect(); // a flourish for the first minutes: from the Manor on the strip belongs to the inspector
  patch($('subtitle'), esc(hallName(hallLevel()) + ' of ' + Math.floor(run.pop) + ' souls'));
}

function tileLabel(key, t, tr) {
  if (t) return tileKind(t).name(t) + ', level ' + tileLevel(t);
  return TERRAIN[tr].name + (tr === 'plain' && ui.sel.build ? ', build ' + BUILDINGS[ui.sel.build].name + ' here' : '');
}
function renderMap() {
  const run = state.run, half = mapRadius(), n = half * 2 + 1, m = $('map');
  m.style.setProperty('--n', n); $('mapwrap').style.setProperty('--n', n); // the frame's size depends on it too
  let h = '';
  for (let y = MAP_MID - half; y <= MAP_MID + half; y++) for (let x = MAP_MID - half; x <= MAP_MID + half; x++) {
    const k = x + ',' + y, t = run.tiles[k], tr = run.terrain[x][y];
    let cls = 'tile ' + tr, inner = TERRAIN[tr].icon;
    if (t) {
      cls += ' built' + (t.kind === 'hall' ? ' hall' : '');
      inner = tileKind(t).icon(t) + (tileLevel(t) > 1 ? `<span class="lv">${tileLevel(t)}</span>` : '');
      if (calc.tiles[k] && calc.tiles[k].adj > 0) inner += `<span class="bn">${pct(calc.tiles[k].adj)}</span>`;
    } else if (tr === 'plain' && ui.sel.build) {
      cls += ' can';
      const a = adjBonus(ui.sel.build, x, y), gv = givesTo(ui.sel.build, x, y), fedBy = !!TRADES[ui.sel.build] && neighbors(x, y).some(([p, q]) => { const n = run.tiles[p + ',' + q]; return n && n.kind === 'building' && n.id === 'tavern'; });
      if (a > 0) inner = `<span class="pv">${pct(a)}</span>`; else if (gv) inner = `<span class="pv">▲${gv}</span>`; if (fedBy) inner += `<span class="fd">▼${sprite('food', 'needs less food: a Tavern is beside it')}</span>`;
      if (gv && BUILDINGS[ui.sel.build].water && byWater(x, y)) inner += `<span class="fd">${sprite('water', 'by water: a bigger boost')}</span>`; // a Sawmill by water gives more
    }
    if (ui.sel.tile === k) cls += ' sel';
    if (ui.popKey === k) cls += ' pop';
    h += `<button class="${cls}" data-act="tile" data-id="${k}" aria-label="${esc(tileLabel(k, t, tr))}">${inner}</button>`;
  }
  patch(m, h); ui.popKey = null;
  const sc = $('mapscroll');
  // Only a map too big for its frame becomes a scroll container. The room is the frame's shorter inner side:
  // on desktop the frame is square; on phones CSS sizes the grid to the shorter side, down to 40px tiles.
  const cs = getComputedStyle(sc), room = Math.min(sc.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight), sc.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom));
  const pans = n * 40 + (n - 1) * 3 + 4 > room + 1;
  sc.classList.toggle('pans', pans);
  // Recentre on the hall only when the map changes size or first becomes pannable, never on a plain re-render
  // or resize (mobile browsers fire resize whenever the address bar shows or hides).
  if (n !== ui.mapN || (pans && !ui.mapPans)) { ui.mapN = n; sc.scrollLeft = (sc.scrollWidth - sc.clientWidth) / 2; sc.scrollTop = (sc.scrollHeight - sc.clientHeight) / 2; }
  ui.mapPans = pans;
  $('maphint').hidden = !pans;
}

function buildingStats(id) {
  const d = BUILDINGS[id]; let h = '';
  if (d.house) h += `<p class="stat">${sprite('cottage')} Houses <b>${d.house}</b> villagers per level</p>`;
  if (d.out) h += `<p class="stat">Produces ` + Object.keys(d.out).map(r => `<b>${d.out[r]} ${RESOURCES[r].icon}/s</b>`).join(' ') + (d.linear ? ' per level' : '') + (d.work ? ` · needs ${d.work} ${sprite('pop', 'villagers')}` : '') + '</p>';
  if (d.glob) h += `<p class="stat">All production <b>${pct(d.glob)}</b> · needs ${d.work} ${sprite('pop', 'villagers')}</p>`;
  const adj = d.adj || {};
  for (const a in adj.terrain || {}) h += `<p class="stat"><b>${pct(adj.terrain[a])}</b> per adjacent ${TERRAIN[a].name} ${TERRAIN[a].icon}</p>`;
  for (const a in adj.building || {}) h += `<p class="stat"><b>${pct(adj.building[a])}</b> per adjacent ${BUILDINGS[a].name} ${BUILDINGS[a].icon} (per level${BUILDINGS[a].water ? `; ${pct(adj.building[a] * (1 + BUILDINGS[a].water))} if it touches water` : ''})</p>`;
  if (id === 'tavern') h += `<p class="stat">Adjacent ${BUILD_ORDER.filter(o => TRADES[o]).map(o => plural(o) + ' ' + BUILDINGS[o].icon).join(', ')} need <b>${tavernCut(1)}</b> less food (more with its level)</p>`;
  else for (const o of BUILD_ORDER) if (boosts(o, id)) h += `<p class="stat">Boosts adjacent ${plural(o)} ${BUILDINGS[o].icon} by <b>${pct(BUILDINGS[o].adj.building[id])}</b> per level${d.water ? `, <b>${pct(BUILDINGS[o].adj.building[id] * (1 + d.water))}</b> if it touches water` : ''}</p>`;
  if (TRADES[id]) h += `<p class="stat">Eats spare food: <b>${fmt(TRADES[id].food * (d.out ? d.out.gold : 1) * Math.pow(TRADE_NEED_GROWTH, kindLevel(id) - 1) * calc.mult)} ${RESOURCES.food.icon}/s</b> at full staff${id === 'smith' ? ' and iron' : ''}</p>`;
  if (id === 'lumber') h += `<p class="stat">Eats spare food: <b>${fmt(WOOD_FOOD * d.out.wood * Math.pow(TRADE_NEED_GROWTH, kindLevel(id) - 1) * calc.mult)} ${RESOURCES.food.icon}/s</b> at full staff; fed, it makes up to <b>×${1 + WOOD_FED}</b> wood</p>`;
  return h;
}
// Shown before buying housing the farms cannot feed: villagers only move in while there is food for them.
function housingWarning(extra) {
  const rate = foodRateAt(calc.cap + extra);
  return rate < 0 ? `<p class="warn small">${sprite('warn')} Not enough food to fill it<span class="wide">: at full housing food would be ${fmtRate(rate)}. Villagers only move in while they can be fed</span>.</p>` : '';
}
function renderInspector() {
  const sel = ui.sel; let h;
  if (sel.build) {
    const d = BUILDINGS[sel.build];
    // The lead line is all a phone shows while placing (the bottom bar already has the cost); the rest is desktop detail.
    // A Sawmill's lead line is where its best plot is and what it would add there; its description moves below.
    h = sel.build === 'sawmill' ? `<p class="lead"><b>${d.icon} ${d.name}</b> — ${sawmillPick()}</p><div class="more"><p>${d.desc}</p>${buildingStats(sel.build)}`
      : `<p class="lead"><b>${d.icon} ${d.name}</b> — ${d.desc}</p><div class="more">${buildingStats(sel.build)}`;
    h += `<p class="muted">Tap an open plot to build. Badges on the map show the bonus each plot would give. Tap the building again (or press Esc) to cancel.</p></div>`;
  } else if (sel.tile && tileAt(sel.tile)) {
    const k = sel.tile, t = tileAt(k), kind = tileKind(t);
    if (t.kind === 'hall') {
      const open = nextHallOpen(), c = upgradeCost(t), ok = open && canAfford(c), end = open ? null : hallEndLines();
      const next = BUILD_ORDER.filter(b => BUILDINGS[b].hall === t.level + 1).map(b => BUILDINGS[b].icon + ' ' + BUILDINGS[b].name);
      // With no next hall there is no upgrade button: the lines come first. Phones (which hide the heading, as for
      // buildings: the bar names the hall) show only the short version, whole, in the strip under the map.
      h = `<h3 class="kindhead">${kind.icon(t)} ${kind.name(t)}</h3>${end ? `<div class="hallend wide"><p><b>${end.head}</b></p><p>${end.left}</p>${end.opens ? `<p>${end.opens}</p>` : ''}</div><div class="hallend narrow">${end.short.map((l, i) => `<p>${i ? l : `<b>${l}</b>`}</p>`).join('')}</div>` : ''}
        <div${end ? ' class="wide"' : ''}><p>The heart of your realm. Its household forages a little food, and each level adds ${pct(HALL_BONUS)} to all production.</p>
        <p class="stat">Realm bonus: <b>×${calc.mult.toFixed(2)}</b></p>
        <p class="stat">Food upkeep: <b>${foodPerPop(state.run.pop).toFixed(2)} ${RESOURCES.food.icon}/s</b> per villager. Bigger towns eat more per head.</p></div>
        ${open && c.iron ? `<p class="stat">Iron income: <b>${fmtRate(calc.base.iron)}</b>${calc.ironUsed > 0 ? `<span class="wide"> after forges (they use ${fmtRate(calc.ironUsed).slice(1)}, never the stock)</span>` : ''}</p>` : ''}
        ${next.length ? `<p class="stat">Next level unlocks: <b>${next.join(', ')}</b></p>` : ''}
        ${t.level === PRESTIGE_HALL - 1 ? `<p class="stat">A Castle lets you found a new kingdom for ${sprite('crown')} Crowns.</p>` : ''}
        ${open ? `<div class="row"><button class="btn${ok ? '' : ' cant'}" data-act="up" data-id="${k}">Raise ${aHall(t.level + 1)} ${costHTML(c)}</button></div>` : ''}`;
    } else {
      const d = BUILDINGS[t.id], info = calc.tiles[k] || { adj: 0, mult: 0, levelMult: 1 };
      // With the "Spare food goes first to" setting (ff), phones drop the description and put the fed line and the setting first, so the strip shows them whole.
      const ff = TRADES[t.id] || t.id === 'lumber' ? feedFirstHTML() : '';
      h = `<h3 class="kindhead">${d.icon} ${d.name} <span class="muted">· ${kindLine(t.id)}</span></h3><p class="job${ff ? ' ff' : ''}">${d.desc}</p><div class="bstats${ff ? ' ff' : ''}">`; // phones: the bar above the button names the kind
      if (d.house) h += `<p class="stat">${sprite('cottage')} Houses <b>${fmt(kind.housing(t))}</b></p>`;
      if (d.out) h += '<p class="stat">Making ' + Object.keys(d.out).map(r => `<b>${fmtRate(d.out[r] * info.mult)} ${RESOURCES[r].icon}</b>`).join(' ') + '</p>';
      if (d.glob) h += `<p class="stat">All production <b>${pct(d.glob * kindLevel(t.id) * calc.staff)}</b></p>`;
      if (TRADES[t.id]) h += `<p class="stat why">Fed: <b>${pctOf(info.supply)}</b>${info.tavern ? ` · <span class="nw">${pctOf(info.tavern)} less food (Tavern)</span>` : ''}<span class="wide"> · ${tradeLine()}. ${tradeNote()}</span></p>`;
      if (t.id === 'lumber') h += `<p class="stat why"><span class="wide">Fed: <b>${pctOf(info.supply)}</b> · ${campLine()}. Fully fed they make ×${1 + WOOD_FED} wood.${anyTrade() ? ' ' + tradeLine() + '.' : ''}${campNote() ? ' ' + campNote() : ''}</span><span class="narrow">${campWhy()}</span></p>`;
      h += ff;
      if (t.id === 'smith') h += `<p class="stat"><span class="nw">Running at <b>${pctOf(info.run)}</b></span><span class="wide"> · ${forgeLine()}.${calc.smithRun < 0.995 ? ' More Mines would run them harder.' : ''}</span></p>`;
      if (t.id === 'tavern') h += `<p class="stat">${tavernLine(k)}</p>`;
      if (t.id === 'guild') h += `<p class="stat">${guildLine(k)}</p>`;
      if (t.id === 'sawmill') h += sawmillLines(k).map(l => `<p class="stat">${l}</p>`).join('');
      // A Lumber Camp names the Sawmill's share of its bonus, as a trade names its Tavern's.
      const saw = t.id === 'lumber' ? adjFrom('lumber', ...xy(k), 'sawmill') : 0;
      if (d.adj) h += `<p class="stat">Adjacency<span class="wide"> bonus</span>: <b>${pct(info.adj)}</b>${saw > 0 ? ` <span class="nw">(Sawmill ${pct(saw)})</span>` : ''}</p>`;
      if (d.work) h += `<p class="stat">Workers: ${kind.jobs(t)} ${sprite('pop', 'villagers')}${calc.staff < 1 ? ` <span class="warn">(${Math.round(calc.staff * 100)}% staffed<span class="wide"> — build cottages</span>)</span>` : ''}</p>`;
      h += `</div><p class="muted kindnote">One upgrade raises every ${d.name} you have, and new ones are built at the same level.</p>`;
      h += `<div class="row">${kindUpgradeButton(t.id, 'btn upkind')}
        <button class="btn alt" data-act="demolish" data-id="${k}">Demolish <span class="cost">refunds</span> ${costHTML(demolishRefund(t), true)}</button></div>`;
      if (d.house) h += housingWarning(kindUpgradeEffect(t.id).housing);
    }
  } else if (sel.tile) {
    const [x, y] = xy(sel.tile), tr = state.run.terrain[x][y];
    if (tr === 'plain') h = '<h3>Open plot</h3><p>Good, level ground. Pick something from the Build list to raise here.</p>';
    else {
      const fans = BUILD_ORDER.filter(b => BUILDINGS[b].adj && BUILDINGS[b].adj.terrain && BUILDINGS[b].adj.terrain[tr]).map(b => BUILDINGS[b].icon + ' ' + plural(b));
      const c = clearCost();
      h = `<h3>${TERRAIN[tr].icon} ${TERRAIN[tr].name}</h3><p>Nothing can be built here, but ${fans.join(' and ')} beside it work 50% harder.${tr === 'water' ? ` A Sawmill beside it boosts its Lumber Camps half as much again.` : ''}</p>
        <p class="muted">Short of room? Clearing it makes an open plot, but the neighbours lose its bonus. Each clearing costs more than the last.</p>
        <div class="row"><button class="btn${canAfford(c) ? '' : ' cant'}" data-act="clear" data-id="${sel.tile}">Clear land ${costHTML(c)}</button></div>`;
    }
  } else {
    // Phones show the current decree here instead of the welcome line (CSS), since the Decrees tab is a tap away.
    const d = currentDecree(), prog = d && d.progress ? d.progress() : null;
    h = (d ? `<p class="goal">${sprite('decrees')} <b>${d.title}</b>${decreeDone(d.id) ? ' — <b>done!</b> Claim it in Decrees.' : ' — ' + d.desc}${prog && !decreeDone(d.id) ? ` <span class="muted">(${fmt(prog[0])} / ${fmt(prog[1])})</span>` : ''}</p>` : '')
      + '<p class="lead welcome"><b>Welcome, my liege.</b> Pick a building, then tap a plot: neighbours and terrain give bonuses.</p><p class="muted more">Tap a building to upgrade it: one upgrade raises every building of that kind. The Decrees tab says what to do next.</p>';
  }
  patch($('inspector'), h);
}

// One line on whether abdicating now is worth it.
function offerNote(n) {
  const gain = Math.round((crownMult(state.meta.crowns + n) / crownMult(state.meta.crowns) - 1) * 100);
  if (n < CROWN_MIN) return `Not yet: abdication opens at ${CROWN_MIN} Crowns on offer (at ${fmt(goldForCrowns(CROWN_MIN - repLevel('monument'), state.meta.crowns))} gold this reign).`;
  if (n < CROWN_GOAL) return `Small offer (+${gain}% production). Waiting for ${CROWN_GOAL} or more pays better.`;
  return `Good offer (+${gain}% production): a fine time to start over.`;
}

// The trader's visit, at the top of the Research tab: the charters on offer (buy one), Send away, and when the next comes.
function traderHTML() {
  const tr = state.run.trader, next = traderNext(), more = traderWaiting() - (tr.offers.length ? 1 : 0);
  if (!tr.started) return `<p class="muted trader">${sprite('research')} A travelling trader sells charters, research that multiplies whole trades, once you raise ${aHall(TRADER_HALL)}. The trader comes every ${TRADER_HOURS} hours with ${TRADER_OFFERS} to choose from.</p><hr>`;
  const when = next === null ? '' : `Next visit in about <b>${fmtDuration(next)}</b>.`;
  const queue = more > 0 ? `${more} more visit${more > 1 ? 's' : ''} waiting after this one. ` : '';
  if (!tr.offers.length) return `<div class="trader"><h3>${sprite('research')} The travelling trader</h3><p class="muted">${CHARTERS.every(r => hasResearch(r.id)) ? 'You hold every charter the trader sells.' : tr.queued ? 'The trader has nothing your town can use yet: build what a charter multiplies.' : 'The trader has gone.'} ${when}</p></div><hr>`;
  let h = `<div class="trader"><h3>${sprite('research')} The travelling trader is here</h3><p class="muted">Buy one charter; the rest go back in the pack, and the trader waits for as long as you like. ${queue}${next === null ? 'No more visits come until you buy or send the trader away.' : when}</p>`;
  for (const id of tr.offers) { const r = RESEARCH.find(x => x.id === id);
    h += `<button class="card${canAfford(r.cost) ? '' : ' cant'}" data-act="charter" data-id="${r.id}">
      <div class="ic">${sprite('research')}</div><div class="bd"><div class="nm">${r.name}</div><div class="muted">${r.desc}</div>${costHTML(r.cost)}${addsHTML(researchAdds(r))}</div></button>`; }
  return h + `<div class="row"><button class="btn alt" data-act="dismissTrader">Send the trader away</button></div></div><hr>`;
}
const TABS = { build: 'Build', research: 'Research', decrees: 'Decrees', realm: 'Realm' };
const tabLabel = t => sprite(t) + ' ' + TABS[t];
function renderTabs() {
  const dots = { decrees: decreeDone(), research: traderOffers().length > 0 || RESEARCH.some(r => !isCharter(r) && !hasResearch(r.id) && r.hall <= hallLevel() && canAfford(r.cost)),
    realm: canPrestige() && pendingCrowns() >= CROWN_GOAL };
  patch($('tabs'), Object.keys(TABS).map(t =>
    `<button class="${t === ui.tab ? 'on' : ''}" data-act="tab" data-id="${t}">${tabLabel(t)}${dots[t] ? '<i class="dot"></i>' : ''}</button>`).join(''));
  $('side').classList.toggle('open', ui.sheet); // only styled on phones, where the panel is a sheet
}
function renderPanel() {
  const run = state.run, meta = state.meta, hall = hallLevel();
  let h = `<div class="sheethead"><span>${tabLabel(ui.tab)}</span><button data-act="closeSheet" aria-label="Close">✕</button></div>`; // phones only
  if (ui.tab === 'build') {
    // A new player is sent to the Cottage first: the next hall leads the tab only once the first decrees are done.
    const hallFirst = hall > 1 || meta.crowns > 0 || !!meta.decreesDone.learned;
    if (hallFirst) h += hallHint();
    // Until the first kind upgrade: where upgrades are (they are not in this list).
    if (!meta.stats.upgrades && BUILD_ORDER.some(id => count(id) > 0)) h += '<p class="muted uptip">To upgrade, tap one of your buildings on the map. One upgrade raises every building of that kind.</p>';
    for (const id of BUILD_ORDER) {
      const d = BUILDINGS[id];
      if (d.hall > hall) { if (d.hall === hall + 1) h += `<div class="card locked"><div class="ic">${sprite('lock')}</div><div class="bd">${d.name} — requires ${aHall(d.hall)}</div></div>`; continue; }
      const c = buildCost(id), L = kindLevel(id);
      h += `<button class="card${ui.sel.build === id ? ' on' : ''}${canAfford(c) ? '' : ' cant'}" data-act="pick" data-id="${id}">
        <div class="ic">${d.icon}</div><div class="bd"><div class="nm">${d.name} <span>×${count(id)}${L > 1 ? ' · level ' + L : ''}</span></div><div class="muted">${d.desc}</div>${L > 1 ? `<div class="muted lvnote">New ones are built at level ${L}.</div>` : ''}${costHTML(c)}${(id === 'farm' || id === 'mill') && fedLinked(id) ? feedAddsHTML(id) : addsHTML(buildAdds(id))}${tradeWarning(id)}${hallDelay(c, buildAdds(id), d.work * L)}${d.house ? housingWarning(Math.floor(d.house * levelMultAt(id, L) * repBonus('housing'))) : ''}</div></button>`;
    }
    if (!hallFirst) h += '<hr>' + hallHint();
    if (run.exp < EXPAND_COST.length) { const c = EXPAND_COST[run.exp], n = MAP_RADIUS[run.exp + 1] * 2 + 1, land = landAhead(), last = run.exp === EXPAND_COST.length - 1;
      const TN = { forest: 'forest', hill: 'hills', water: 'water' }, tri = land.triples.map(t => TN[t]), list = tri.length > 1 ? tri.slice(0, -1).join(', ') + ' and ' + tri[tri.length - 1] : tri[0];
      const holds = `${land.plots} open plot${land.plots === 1 ? '' : 's'}${tri.length ? ', with triple sites for ' + list : ''}.`;
      h += `<hr><button class="card${canAfford(c) ? '' : ' cant'}" data-act="expand"><div class="ic">${sprite('map')}</div><div class="bd"><div class="nm">${last ? 'Claim the Frontier' : 'Expand borders'}</div><div class="muted">${last ? 'The last ring of land around your map' : 'Claim the surrounding land'} (${n}×${n}): ${holds}</div>${costHTML(c)}</div></button>`; }
    else h += '<hr><p class="muted">Your borders are as wide as they go. Tap forest, hills or water to clear it for more room.</p>';
  } else if (ui.tab === 'research') {
    const avail = RESEARCH.filter(r => !isCharter(r) && !hasResearch(r.id) && r.hall <= hall), owned = RESEARCH.filter(r => hasResearch(r.id));
    h += traderHTML();
    for (const r of avail) h += `<button class="card${canAfford(r.cost) ? '' : ' cant'}" data-act="research" data-id="${r.id}">
      <div class="ic">${sprite('research')}</div><div class="bd"><div class="nm">${r.name}</div><div class="muted">${r.desc}</div>${costHTML(r.cost)}${addsHTML(researchAdds(r))}</div></button>`;
    if (!avail.length && !traderOffers().length) h += '<p class="muted">Your scholars have nothing new to offer for now.</p>';
    const reps = REPEATABLES.filter(r => r.hall <= hall);
    if (reps.length) h += '<hr><h3>Repeatable upgrades</h3><p class="muted">Each level costs more than the last. Levels reset when you found a new kingdom.</p>';
    for (const r of reps) { const c = repCost(r);
      h += `<button class="card${canAfford(c) ? '' : ' cant'}" data-act="rep" data-id="${r.id}">
      <div class="ic">${sprite('repeat')}</div><div class="bd"><div class="nm">${r.name} <span>level ${repLevel(r.id)}</span></div><div class="muted">${r.desc}</div>${costHTML(c)}${r.id === 'housing' ? housingWarning(Math.floor(calc.rawCap * (repBonus('housing') + r.per)) - calc.cap) : ''}</div></button>`; }
    if (owned.length) h += '<hr><p class="muted">Known: ' + owned.map(r => r.name).join(', ') + '</p>';
  } else if (ui.tab === 'decrees') {
    const open = openDecrees(), cur = currentDecree();
    if (open.length) h += `<p class="muted">${open.length > 1 ? 'Work on whichever you like: none of them expires, and claiming one brings the next.' : 'The last of them.'}</p>`;
    for (const d of open) {
      const done = decreeDone(d.id), on = cur && d.id === cur.id;
      h += `<div class="decree${on ? ' on' : ''}"><h3>${d.title}${on && open.length > 1 ? ' <span class="muted">· pursuing</span>' : ''}</h3><p>${d.desc}</p>`;
      if (d.progress) { const [a, b] = d.progress(); h += `<div class="bar"><i style="width:${Math.max(0, Math.min(100, a / b * 100)) || 0}%"></i></div><p class="muted">${fmt(a)} / ${fmt(b)}</p>`; }
      h += `<p>Reward: ${costHTML(d.reward, true)}</p>
        <div class="row"><button class="btn ${done ? 'glow' : 'cant'}" data-act="claim" data-id="${d.id}">${done ? 'Claim reward' : 'In progress…'}</button>${on || done || open.length < 2 ? '' : `<button class="btn alt" data-act="pursue" data-id="${d.id}">Pursue this</button>`}</div></div>`;
    }
    if (!open.length) h += '<h3>All decrees fulfilled</h3><p>The bards will sing of your reign. Now see how far the numbers go.</p>';
    h += `<hr><p class="muted">Decrees fulfilled: ${decreesFulfilled()} / ${DECREES.length}</p>`;
  } else {
    const n = pendingCrowns(), ok = canPrestige();
    h += `<h3>${sprite('crown')} Dynasty</h3><p>Once you hold a Castle you may abdicate and found a new kingdom. You start over, but earn Crowns that boost all production by ${Math.round(CROWN_BONUS * 100)}% each, forever.</p>
      <p class="muted">Crowns on offer come from the gold earned this reign, and each further one takes more gold. Abdication opens at ${CROWN_MIN} on offer, about when a first Palace stands; ${CROWN_GOAL} or more pays best. Once you hold more than ${CROWN_DEAR_FROM} Crowns, each new one takes far more gold to earn, so later reigns have to grow further. A new kingdom also begins with a few extra supplies, enough to skip the first steps.</p>
      <p class="stat">Crowns held: <b>${fmt(meta.crowns)}</b> (production ×${crownMult(meta.crowns).toFixed(2)}) · on abdication: <b>+${fmt(n)}</b>${n ? ` (production ×${crownMult(meta.crowns + n).toFixed(2)})` : ''}</p>
      ${(u => u ? `<p class="stat">Next hall: ${aHall(u.level)}, for reigns begun with <b>${u.need}</b> or more Crowns.</p>` : '')(hallUnlockAhead())}
      <p class="stat">Gold this reign: <b>${fmt(run.gold)}</b> · next Crown at <b>${fmt(goldForCrowns(n - repLevel('monument') + 1, meta.crowns))}</b></p>
      ${ok ? `<p class="stat ready">${abdicateLine().replace(' See the Realm tab.', '')}</p>` : ''}<p class="stat">${offerNote(n)}</p>
      <div class="row"><button class="btn${ok ? '' : ' cant'}" data-act="prestige">${hall < PRESTIGE_HALL ? 'Requires a Castle' : n < CROWN_MIN ? `Needs ${CROWN_MIN} Crowns on offer` : `Found a new kingdom (+${fmt(n)} ${sprite('crown', 'Crowns')})`}</button></div>
      <hr><h3>Chronicle</h3>
      <p class="stat">Gold earned, all time: <b>${fmt(meta.stats.totalGold)}</b></p>
      <p class="stat">Buildings raised: <b>${fmt(meta.stats.built)}</b> · Taxes collected by hand: <b>${fmt(meta.stats.clicks)}</b></p>
      <p class="stat">Kingdoms founded: <b>${fmt(meta.stats.prestiges + 1)}</b></p>
      <hr><div class="row"><button class="btn alt" data-act="save">Save now</button><button class="btn alt" data-act="export">Export</button>
      <button class="btn alt" data-act="import">Import</button><button class="btn" data-act="wipe">Hard reset</button></div>
      <p class="muted">The game saves itself in this browser every 10 seconds and keeps working while you are away. Browsers can clear that storage, so export a copy now and then.</p>`;
  }
  patch($('panel'), h);
  if (ui.panelTab !== ui.tab) { ui.panelTab = ui.tab; $('panel').scrollTop = 0; } // a newly opened tab starts at its top
}
// Bottom bar on narrow screens (hidden by CSS on desktop): pick a building without scrolling away from the map.
function renderBuildBar() {
  let h = '';
  const k = ui.sel.tile, t = k && tileAt(k), tr = k && !t ? state.run.terrain[xy(k)[0]][xy(k)[1]] : null;
  const close = '<button class="bb act close" data-act="deselect" aria-label="Close"><span class="ic">✕</span><small>Close</small></button>';
  // The bar's buttons change meaning by position when it switches mode; the click handler uses this to
  // drop the second tap of a double tap (Close must not fall through to the Farm button that replaces it).
  ui.barMode = t ? 'tile' : tr && tr !== 'plain' ? 'terrain' : 'build';
  if (t) { // a selected building: its actions sit in the bar, in reach without scrolling
    const kind = tileKind(t);
    if (t.kind === 'hall' && nextHallOpen()) { const c = upgradeCost(t), ok = canAfford(c);
      h = `<button class="bb act wide${ok ? '' : ' cant'}" data-act="up" data-id="${k}"><b>Raise ${aHall(t.level + 1)}</b>${costHTML(c)}</button>`; }
    else if (t.kind === 'hall') h = hallBarNote(); // no next hall: a note where the button would be
    else h = kindUpgradeButton(t.id, 'bb act wide', true);
    if (kind.removable) h += `<button class="bb act" data-act="demolish" data-id="${k}"><span class="ic">${sprite('demolish')}</span><small>Demolish</small></button>`;
    patch($('bbrow'), h + close);
    patch($('bbinfo'), t.kind === 'hall' ? `<b>${kind.icon(t)} ${kind.name(t)}</b> level ${t.level}` : `<b>${kind.icon(t)} ${kind.name(t)}</b> ${kindLine(t.id)}`);
    return;
  }
  if (tr && tr !== 'plain') {
    const c = clearCost();
    patch($('bbrow'), `<button class="bb act wide${canAfford(c) ? '' : ' cant'}" data-act="clear" data-id="${k}"><b>Clear land</b>${costHTML(c)}</button>` + close);
    patch($('bbinfo'), `<b>${TERRAIN[tr].icon} ${TERRAIN[tr].name}</b> <span class="hint">nothing can be built here</span>`);
    return;
  }
  for (const id of BUILD_ORDER) {
    const d = BUILDINGS[id]; if (d.hall > hallLevel()) continue;
    h += `<button class="bb${ui.sel.build === id ? ' on' : ''}${canAfford(buildCost(id)) ? '' : ' cant'}" data-act="pick" data-id="${id}" title="${d.name}"><span class="ic">${d.icon}${kindLevel(id) > 1 ? `<i class="lv">${kindLevel(id)}</i>` : ''}</span><small>${d.name}</small></button>`;
  }
  patch($('bbrow'), h);
  patch($('bbinfo'), ui.sel.build ? `<b>${BUILDINGS[ui.sel.build].icon} ${BUILDINGS[ui.sel.build].name}</b>${kindLevel(ui.sel.build) > 1 ? ' level ' + kindLevel(ui.sel.build) : ''} ${costHTML(buildCost(ui.sel.build))}<span class="hint">tap a plot</span>`
    : '<span class="hint">Tap a building, then an open plot on the map</span>');
}
function renderCity() {
  calc = compute();
  renderResources(); renderMap(); renderInspector(); renderTabs(); renderPanel(); renderBuildBar();
}

// ───────────────────────── Feedback: toasts, floating text, dialog ─────────────────────────
function toast(msg, icon) {
  const el = document.createElement('div'); el.className = 'toast'; el.textContent = msg;
  if (icon) el.insertAdjacentHTML('afterbegin', sprite(icon) + ' ');
  const box = $('toasts'); while (box.children.length >= 4) box.firstChild.remove();
  box.appendChild(el); setTimeout(() => el.remove(), 4000);
}
const say = result => { if (result && result.msg) toast(result.msg, result.icon); return result; };
function floatText(x, y, text) {
  const el = document.createElement('div'); el.className = 'fx'; el.textContent = text;
  el.style.left = x + 'px'; el.style.top = y + 'px'; document.body.appendChild(el); setTimeout(() => el.remove(), 900);
}

// One dialog at a time. Focus moves into it and returns to where it was; Esc or a tap on the backdrop cancels
// (unless `locked`). All dialog HTML is built from constants and numbers, never from raw save text.
const dialog = { yes: null, locked: false, returnFocus: null };
function openModal(html, opts) {
  opts = opts || {};
  if ($('modal').hidden) dialog.returnFocus = document.activeElement;
  dialog.yes = opts.yes || null; dialog.locked = !!opts.locked;
  $('modalbox').innerHTML = html; $('modal').hidden = false;
  const first = $('modalbox').querySelector('[data-focus]') || $('modalbox').querySelector('button, textarea');
  if (first) first.focus({ preventScroll: true }); // a long note opens at its top, not scrolled to the button
  $('modalbox').scrollTop = 0;
}
function closeModal() {
  if ($('modal').hidden) return;
  $('modal').hidden = true; dialog.yes = null; dialog.locked = false;
  const back = dialog.returnFocus; dialog.returnFocus = null;
  if (back && document.contains(back) && back.focus) back.focus();
}
function confirmBox(title, body, yes, label) {
  openModal(`<h2 id="modaltitle">${title}</h2><p>${body}</p><div class="row"><button class="btn" data-act="yes">${label || 'Yes'}</button><button class="btn alt" data-act="close" data-focus>Cancel</button></div>`, { yes });
}
function copyText(text, field) {
  const fallback = () => { let ok = false; try { field.focus(); field.select(); ok = document.execCommand('copy'); } catch (e) { /* not supported */ }
    toast(ok ? 'Save copied.' : 'Could not copy automatically: the text is selected, copy it by hand.'); };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => toast('Save copied.'), fallback);
  else fallback();
}
const MODAL_ACTIONS = {
  yes() { const f = dialog.yes; closeModal(); if (f) f(); },
  close() { closeModal(); },
  copy() { const f = $('exp'); copyText(f.value, f); },
  doimport() {
    try {
      const notes = adoptSave(JSON.parse(decodeSave($('imp').value)), Date.now());
      lastTick = Date.now(); ui.sel = {}; ui.mapN = 0;
      closeModal(); save(); toast('Kingdom restored.');
      if (notes.length) openModal(`<h2 id="modaltitle">Kingdom restored</h2>${notesHTML(notes)}<div class="row"><button class="btn" data-act="close">Continue</button></div>`);
    } catch (e) { toast('That save could not be read.'); }
  },
  takeover() { location.reload(); },
};

// ───────────────────────── Persistence ─────────────────────────
// Returns true if the game was written. Failures are reported (once per streak, or always when asked by hand).
function save(manual) {
  if (ui.paused) return false;
  state.last = lastTick; // the moment the simulation has reached, so time not yet simulated is credited on the next load
  try {
    localStorage.setItem(SAVE_KEY, serialize());
    ui.saveFailed = false; return true;
  } catch (e) {
    if (manual || !ui.saveFailed) toast('Saving failed: this browser is not storing data. Use Realm → Export to keep a copy.', 'warn');
    ui.saveFailed = true; return false;
  }
}
// Ask the browser not to evict our storage (Safari clears script-written storage after a week unused).
function requestPersistence() {
  if (ui.askedPersist) return; ui.askedPersist = true;
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) { /* unsupported */ }
}
const fmtDuration = sec => { const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60); return (h ? h + 'h ' : '') + m + 'm'; };
// Hours to one decimal for the welcome-back line ("8 h", "18.5 h"); under an hour in minutes.
const fmtHours = sec => sec < 3600 ? Math.round(sec / 60) + ' min' : (Math.round(sec / 360) / 10) + ' h';
// Notes from loading a save (what changed since it was made), one paragraph each, for the welcome-back dialog.
const notesHTML = notes => notes.map(n => `<p class="loadnote">${esc(n)}</p>`).join('');
// Every stretch of missed time goes through here: page load, or the loop noticing the tab was asleep.
// `notes` (page load only) are shown in the same dialog, which then opens even after a short absence.
function catchUp(sec, notes) {
  const r = creditAway(sec), away = r.away > OFFLINE_REPORT_SECONDS; notes = notes || [];
  if (!away && !notes.length) return;
  const gains = Object.keys(r.gains).map(k => `<p class="stat">${sprite(k)} ${RESOURCES[k].name}: <b>+${fmt(r.gains[k])}</b></p>`).join('');
  openModal(`<h2 id="modaltitle">Welcome back</h2>${away ? `<p class="awayline">Away ${fmtHours(r.away)}.${r.capped ? ` Up to ${r.capHours} h counts${r.capHours < 24 ? ' (24 h with Stewardship)' : ''}.` : ''}${r.rested >= 60 ? ` ${sprite('rest')} Rested: counted as <b>${fmtHours(r.credited + r.rested)}</b>.` : ''}</p>` : ''}
    ${notesHTML(notes)}
    ${away && abdicateLine() ? `<p class="stat">${abdicateLine()}</p>` : ''}
    ${away && traderOffers().length ? `<p class="stat">${sprite('research')} The travelling trader is waiting with charters${traderWaiting() > 1 ? ` (${traderWaiting()} visits)` : ''}. See the Research tab.</p>` : ''}
    ${away && nextHallOpen() ? `<p class="stat">${hallWait() === 0 ? `${hallTier(hallLevel() + 1).icon} You can now raise ${aHall(hallLevel() + 1).replace(/ (.*)/, ' <b>$1</b>')}.` : isFinite(hallWait()) ? `${hallTier(hallLevel() + 1).icon} ${hallName(hallLevel() + 1)} in about <b>${fmtDuration(hallWait())}</b> at this rate.` : ''}</p>` : ''}
    ${away ? gains || '<p class="muted">Sadly the stores did not grow. Check on your food supply.</p>' : ''}<div class="row"><button class="btn" data-act="close">Continue</button></div>`);
}
function loadGame() {
  const now = Date.now(); let raw = null, notes = [], lost = false;
  try { raw = localStorage.getItem(SAVE_KEY); } catch (e) { /* storage unavailable */ }
  if (raw) {
    try { notes = adoptSave(JSON.parse(raw), now); render(); } // a save that cannot be computed or drawn counts as unreadable
    catch (e) {
      try { localStorage.setItem(BACKUP_KEY, raw); } catch (e2) { /* storage unavailable */ }
      startNewGame(now); notes = []; lost = true;
    }
  } else startNewGame(now);
  render();
  lastTick = now;
  catchUp((now - state.last) / 1000, notes);
  if (notes.length) save(); // the save now carries the current version, so its notes are not shown again
  if (lost) toast('Your saved kingdom could not be read, so a new one was started. A copy of the old data was kept in this browser.');
}
// Two tabs would overwrite each other's saves. The newest tab owns the save; older ones pause until told to take over.
function claimTab() {
  try { localStorage.setItem(TAB_KEY, TAB_ID); } catch (e) { /* storage unavailable */ }
  window.addEventListener('storage', e => {
    if (e.key !== TAB_KEY || !e.newValue || e.newValue === TAB_ID || ui.paused) return;
    ui.paused = true;
    openModal(`<h2 id="modaltitle">Open in another tab</h2><p>Hearthold was opened in another tab or window. This one is paused so the two do not overwrite each other's saves.</p>
      <div class="row"><button class="btn" data-act="takeover">Play here instead</button></div>`, { locked: true });
  });
}

// ───────────────────────── Input ─────────────────────────
const calmMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
// Phones: put the map back in view by closing the sheet. Desktop: scroll to it if a long panel pushed it away.
function showMap() { ui.sheet = false; $('mapwrap').scrollIntoView({ block: 'nearest', behavior: calmMotion && calmMotion.matches ? 'auto' : 'smooth' }); }
// The inspector lives beside the tabs on desktop and under the map on phones (see the max-width block in style.css).
const phoneLayout = window.matchMedia ? window.matchMedia('(max-width: 800px), (max-height: 500px)') : { matches: false };
function placeInspector() {
  const host = phoneLayout.matches ? $('strip') : $('side'), el = $('inspector');
  if (el.parentNode !== host) host.insertBefore(el, host.firstChild);
}
// Actions for the city screen, keyed by data-act. Each gets (data-id, event, element).
const CITY_ACTIONS = {
  tile(k) {
    const [x, y] = xy(k), sel = ui.sel; ui.sheet = false;
    if (!tileAt(k) && state.run.terrain[x][y] === 'plain' && sel.build) { if (say(build(k, sel.build)).ok) ui.popKey = k; }
    else ui.sel = sel.tile === k ? {} : { tile: k };
  },
  pick(id) {
    ui.sel = ui.sel.build === id ? {} : { build: id };
    if (ui.sel.build) showMap(); // bring the map back if a card was picked further down the page
  },
  // On phones a tab opens its panel as a sheet; tapping the open tab again closes it.
  tab(id) { if (!TABS[id]) return; ui.sheet = !(ui.sheet && ui.tab === id); ui.tab = id; },
  closeSheet() { ui.sheet = false; },
  deselect() { ui.sel = {}; },
  up(k) { if (say(upgrade(k)).ok) ui.popKey = k; },
  upkind(id) { say(upgradeKind(id)); },
  demolish(k) {
    const t = tileAt(k); if (!t || !tileKind(t).removable) return;
    const go = () => { if (demolish(k).ok) { ui.sel = {}; render(); } };
    const L = kindLevel(t.id), d = BUILDINGS[t.id];
    if (L > 1) confirmBox('Demolish this building?', `This ${d.name} will be gone. You get back ${costHTML(demolishRefund(t), true)}, which is ${Math.round(REFUND_SHARE * 100)}% of what it would cost to build this one again. Your other ${plural(t.id)} stay at level ${L}, and so will new ones.`, go, 'Demolish');
    else go();
  },
  research(id) { say(buyResearch(id)); },
  charter(id) { say(buyResearch(id)); },
  dismissTrader() { say(dismissTrader()); },
  feedFirst(who) { say(setFeedFirst(who)); },
  rep(id) { buyRepeatable(id); },
  expand() { const r = expand(); say(r); if (r.ok) ui.sheet = false; }, // close the sheet on a phone so the new land shows
  clear(k) { say(clearLand(k)); },
  claim(id) { say(claimDecree(id || undefined)); },
  pursue(id) { pursueDecree(id); },
  hall() { ui.sel = { tile: HALL_KEY }; ui.sheet = false; },
  prestige() {
    if (!canPrestige()) return;
    const n = pendingCrowns();
    confirmBox('Found a new kingdom?', `You abdicate and start over on fresh land. Buildings, resources and research are lost, but you keep
      <b>${fmt(n)} ${sprite('crown')} Crown${n > 1 ? 's' : ''}</b>, each worth ${pct(CROWN_BONUS)} to all production forever (×${crownMult(state.meta.crowns).toFixed(2)} → ×${crownMult(state.meta.crowns + n).toFixed(2)}).
      The new kingdom starts with ${costHTML(HEAD_START, true)} extra.
      ${n < CROWN_GOAL ? `<br><br><b>This is a small offer.</b> Reigns that wait for ${CROWN_GOAL} Crowns or more pay better.` : ''}`, () => {
      if (!say(prestige()).ok) return;
      ui.sel = {}; ui.mapN = 0; save(); render();
    });
  },
  collect(id, e, el) {
    const g = collectTaxes().gold, r = el.getBoundingClientRect();
    floatText((e.clientX || r.left + r.width / 2) - 10 + (Math.random() * 30 - 15), (e.clientY || r.top) - 20, '+' + fmt(g));
  },
  save() { if (save(true)) toast('Saved.'); },
  export() {
    openModal(`<h2 id="modaltitle">Export save</h2><p class="muted">Keep this text somewhere safe. Paste it into Import to restore your kingdom.</p>
      <textarea id="exp" readonly aria-label="Exported save">${esc(encodeSave(serialize()))}</textarea>
      <div class="row"><button class="btn" data-act="copy" data-focus>Copy</button><button class="btn alt" data-act="close">Done</button></div>`);
  },
  import() {
    openModal(`<h2 id="modaltitle">Import save</h2><p class="muted">Paste an exported save. This replaces your current kingdom.</p>
      <textarea id="imp" aria-label="Save to import" data-focus></textarea>
      <div class="row"><button class="btn" data-act="doimport">Import</button><button class="btn alt" data-act="close">Cancel</button></div>`);
  },
  wipe() {
    confirmBox('Burn it all down?', 'This erases everything, Crowns included. There is no undo.', () => {
      startNewGame(Date.now()); ui.sel = {}; ui.mapN = 0; save(); render();
    }, 'Erase everything');
  },
};

// Screens: each owns a container, a render function and its own action table. Only the city exists today;
// another mode adds an entry here and a <section class="screen"> in index.html.
const SCREENS = {
  city: { render: renderCity, actions: CITY_ACTIONS },
};
function render() { SCREENS[ui.screen].render(); }
function showScreen(name) {
  if (!SCREENS[name]) return;
  ui.screen = name;
  for (const el of document.querySelectorAll('.screen')) el.hidden = el.dataset.screen !== name;
  render();
}

function bindInput() {
  $('app').addEventListener('click', e => {
    requestPersistence();
    const el = e.target.closest('[data-act]');
    if (!el || ui.paused || el.classList.contains('locked')) return;
    if (el.closest('#buildbar')) {
      const now = performance.now();
      const near = Math.hypot(e.clientX - ui.barTapX, e.clientY - ui.barTapY) < 40;
      if (now - ui.barTapAt < BAR_SETTLE_MS && ui.barTapMode !== ui.barMode && near) return; // the bar changed under a double tap
      ui.barTapAt = now; ui.barTapMode = ui.barMode; ui.barTapX = e.clientX; ui.barTapY = e.clientY;
    }
    const fn = SCREENS[ui.screen].actions[el.dataset.act];
    if (!hasOwn(SCREENS[ui.screen].actions, el.dataset.act)) return;
    fn(el.dataset.id, e, el); render();
  });
  $('modal').addEventListener('click', e => {
    if (e.target === $('modal')) { if (!dialog.locked) closeModal(); return; } // tap on the backdrop
    const el = e.target.closest('[data-act]');
    if (el && hasOwn(MODAL_ACTIONS, el.dataset.act)) { MODAL_ACTIONS[el.dataset.act](); if (!ui.paused) render(); }
  });
  document.addEventListener('keydown', e => {
    // A held key must not act as an auto-clicker.
    if (e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target.closest && e.target.closest('button')) { e.preventDefault(); return; }
    if (e.key === 'Escape') {
      if (!$('modal').hidden) { if (!dialog.locked) closeModal(); }
      else if (ui.sheet && phoneLayout.matches) { ui.sheet = false; render(); }
      else if (ui.sel.build || ui.sel.tile) { ui.sel = {}; render(); }
    } else if (e.key === 'Tab' && !$('modal').hidden) { // keep focus inside the dialog
      const f = [...$('modalbox').querySelectorAll('button, textarea')]; if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (!$('modalbox').contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });
  $('res').addEventListener('scroll', renderResources, { passive: true });
  window.addEventListener('beforeunload', () => save());
  document.addEventListener('visibilitychange', () => { if (document.hidden) save(); else { simTick(); if (!ui.paused) render(); } });
  const moved = () => { placeInspector(); if (!ui.paused) render(); };
  if (phoneLayout.addEventListener) phoneLayout.addEventListener('change', moved); else if (phoneLayout.addListener) phoneLayout.addListener(moved);
  window.addEventListener('resize', () => { if (!ui.paused) render(); }); // re-checks whether the map needs to pan; keeps its position
}

// ───────────────────────── Timers ─────────────────────────
// Three independent timers: the simulation step, drawing, and autosave.
// A hidden tab does not step at all: browsers wake its timers about once a minute, which would turn one long
// absence into many small uncapped gaps. The whole hidden span arrives as a single gap when the tab is shown.
function simTick() {
  if (document.hidden) return;
  const now = Date.now(), dt = Math.max(0, (now - lastTick) / 1000); lastTick = now;
  if (ui.paused) return;
  if (dt > OFFLINE_REPORT_SECONDS) { catchUp(dt); render(); } // the tab was asleep: same capped path as a page load
  else { advance(dt); traderTick(dt); } // the trader's timer runs on real time, open or closed
  if (state.run.starving && !ui.warnedStarve) { toast('Your villagers are starving! Work slows to half — build more farms.', 'food'); ui.warnedStarve = true; }
  if (!state.run.starving) ui.warnedStarve = false;
}
let drawCount = 0;
function drawTick() {
  if (ui.paused || document.hidden) return;
  if (++drawCount % 4 === 0) render(); else renderResources();
}

placeInspector();
bindInput();
claimTab();
loadGame();
showScreen('city');
setInterval(simTick, 100);
setInterval(drawTick, 250);
setInterval(() => save(), 10000);
