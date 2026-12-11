'use strict';
// Browser checks (layout at phone and desktop sizes, input, saves). Needs Playwright with Chromium:
//   node tests/ui.test.js            (set SHOTS=<dir> to also write screenshots there)
// Every page starts from a fixed map seed with smooth scrolling off, so runs are repeatable.
const path = require('path'), { pathToFileURL } = require('url');
const { chromium, devices } = require('playwright');
const URL = pathToFileURL(path.join(__dirname, '..', 'index.html')).href, OUT = process.env.SHOTS;
const shot = (page, name) => OUT ? page.screenshot({ path: path.join(OUT, name) }) : null;
// A known starting position: same terrain every run.
const fresh = page => page.evaluate(() => { startNewGame(Date.now()); state.run = newRun(12345); calc = compute(); ui.sel = {}; ui.tab = 'build'; ui.mapN = 0; closeModal(); render(); scrollTo(0, 0); });
const settle = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
async function drag(cdp, x, y, dx, dy) { // a real touch drag, as a finger would do it
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * i / 10, y: y + dy * i / 10 }] });
  for (let i = 0; i < 4; i++) { await new Promise(r => setTimeout(r, 40)); await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y: y + dy }] }); } // rest before lifting: no fling
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const watch = (page, errs) => { page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); }); page.on('pageerror', e => errs.push(String(e))); page.on('dialog', d => { errs.push('dialog: ' + d.message()); d.dismiss(); }); };
(async () => {
  const br = await chromium.launch();
  const ctx = await br.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, reducedMotion: 'reduce' });
  const page = await ctx.newPage(); const errs = []; watch(page, errs);
  await page.goto(URL); await page.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile')); await fresh(page);
  const resInfo = () => page.evaluate(() => { const r = document.getElementById('res'), cs = [...r.children].map(c => Math.round(c.getBoundingClientRect().top));
    return { h: r.getBoundingClientRect().height, rows: new Set(cs).size, n: cs.length, sw: r.scrollWidth, cw: r.clientWidth }; });
  let ri = await resInfo(); ok(ri.rows === 1 && ri.h <= 48, 'fresh: resource bar single row, h=' + ri.h.toFixed(1) + ' chips=' + ri.n);
  await shot(page, 'shot-390-fresh.png');

  // --- early game: pick from bottom bar, place on map, page does not scroll
  const bar = await page.evaluate(() => { const b = document.getElementById('buildbar').getBoundingClientRect(), t = document.getElementById('tabs').getBoundingClientRect();
    return { top: b.top, bottom: b.bottom, tabsTop: t.top, tabsBottom: t.bottom, disp: getComputedStyle(document.getElementById('buildbar')).display, docH: document.documentElement.scrollHeight }; });
  ok(bar.disp !== 'none' && Math.abs(bar.tabsBottom - 844) < 1 && Math.abs(bar.bottom - bar.tabsTop) < 1 && bar.docH <= 845, 'build bar sits on the tab row at the bottom and the page does not scroll (bar top=' + Math.round(bar.top) + ', doc height ' + bar.docH + ')');
  await page.tap('#bbrow .bb[data-id="cottage"]'); await settle(page);
  let st = await page.evaluate(() => { const m = document.getElementById('mapwrap').getBoundingClientRect(), b = document.getElementById('buildbar').getBoundingClientRect();
    return { y: scrollY, mt: m.top, mb: m.bottom, bt: b.top, sel: ui.sel.build, can: document.querySelectorAll('.tile.can').length }; });
  ok(st.sel === 'cottage' && st.y === 0 && st.mt >= 0 && st.mb <= st.bt, 'after picking in bar: map fully visible above bar ' + JSON.stringify(st));
  await page.tap('.tile.can'); await settle(page);
  ok(await page.evaluate(() => count('cottage')) === 1, 'tapping a plot places the cottage');

  // --- DOM patching keeps elements (focus / press survive re-render)
  const kept = await page.evaluate(() => { const b = document.querySelector('#bbrow .bb[data-id="farm"]'); b.focus(); state.run.res.gold += 1000; render(); render();
    return document.activeElement === b && document.querySelector('#bbrow .bb[data-id="farm"]') === b; });
  ok(kept, 're-render keeps the same button element and its focus');

  // --- picking a card in the Build sheet closes the sheet and leaves the map in view
  await page.evaluate(() => { ui.sel = {}; render(); });
  await page.tap('#tabs [data-id="build"]'); await settle(page);
  const sheetUp = await page.evaluate(() => { const c = document.querySelector('#panel .card[data-id="lumber"]').getBoundingClientRect(), t = document.getElementById('tabs').getBoundingClientRect(); return { open: ui.sheet, cardTop: Math.round(c.top), cardBottom: Math.round(c.bottom), tabsTop: Math.round(t.top), y: scrollY }; });
  ok(sheetUp.open && sheetUp.cardTop > 0 && sheetUp.cardBottom <= sheetUp.tabsTop && sheetUp.y === 0, 'the Build tab opens a sheet with its cards on screen ' + JSON.stringify(sheetUp));
  await page.tap('#panel .card[data-id="lumber"]'); await settle(page);
  st = await page.evaluate(() => { const m = document.getElementById('mapwrap').getBoundingClientRect(), b = document.getElementById('buildbar').getBoundingClientRect(), r = document.getElementById('res').getBoundingClientRect();
    return { y: scrollY, sel: ui.sel.build, sheet: ui.sheet, panel: getComputedStyle(document.getElementById('panel')).display, mt: Math.round(m.top), mb: Math.round(m.bottom), bt: Math.round(b.top), rb: Math.round(r.bottom) }; });
  ok(st.sel === 'lumber' && !st.sheet && st.panel === 'none' && st.y === 0 && st.mt >= st.rb - 1 && st.mb <= st.bt + 1, 'picking a card closes the sheet: map visible between res bar and build bar ' + JSON.stringify(st));

  // --- late game state: 11x11 map, all resources, crowns
  await page.evaluate(() => { const run = state.run; run.exp = 3; run.tiles[HALL_KEY].level = 5; state.meta.crowns = 12;
    run.res = { gold: 123456789, food: 2345678, wood: 98765432, stone: 7654321, iron: 345678 }; run.pop = 1234;
    for (let i = 1; i < 10; i++) for (let j = 1; j < 4; j++) if (run.terrain[i][j] === 'plain') run.tiles[i + ',' + j] = { kind: 'building', id: ['cottage', 'smith', 'lumber', 'quarry', 'mine', 'farm'][(i + j - 2) % 6] };
    for (const id of ['cottage', 'smith', 'lumber', 'quarry', 'mine', 'farm']) run.levels[id] = 12;
    ui.sel = {}; render(); scrollTo(0, 0); });
  await settle(page);
  ri = await resInfo(); ok(ri.rows === 1 && ri.h <= 48 && ri.n === 7 && ri.sw <= ri.cw, 'late: all 7 chips (5 resources, population, Crowns) fit one row without scrolling, h=' + ri.h.toFixed(1) + ' scrollW/clientW=' + ri.sw + '/' + ri.cw);
  await page.evaluate(() => { Object.assign(state.run.res, { gold: 1.2e13, wood: 9.9e12 }); render(); }); // level-12 kinds are dear: enough to build and upgrade them below
  ok(await page.evaluate(() => !document.getElementById('merchant') && !document.querySelector('#res .merchant, #res .buff') && typeof merchantVisit === 'undefined' && !('merchant' in ui)), 'there is no merchant or festival any more: no marker, no chips, no code');
  const mp = await page.evaluate(() => { const t = document.querySelector('.tile').getBoundingClientRect(), sc = document.getElementById('mapscroll');
    return { n: document.querySelectorAll('.tile').length, w: t.width, h: t.height, sw: sc.scrollWidth, cw: sc.clientWidth, sh: sc.scrollHeight, ch: sc.clientHeight, sl: sc.scrollLeft, st: sc.scrollTop, hint: !document.getElementById('maphint').hidden, docW: document.documentElement.scrollWidth }; });
  ok(mp.n === 121 && mp.w >= 40 && mp.h >= 40, '11x11 tiles are ' + mp.w.toFixed(1) + 'x' + mp.h.toFixed(1) + 'px');
  ok(mp.sw > mp.cw && Math.abs(mp.sl - (mp.sw - mp.cw) / 2) <= 1 && Math.abs(mp.st - (mp.sh - mp.ch) / 2) <= 1 && mp.hint, 'map pans inside its frame, centred on hall ' + JSON.stringify(mp));
  ok(mp.docW <= 390, 'no horizontal page overflow (doc width ' + mp.docW + ')');
  const badge = await page.evaluate(() => { let worst = 0, n = 0; for (const b of document.querySelectorAll('.tile .bn')) { n++; const r = b.getBoundingClientRect(), t = b.parentElement.getBoundingClientRect(); worst = Math.max(worst, r.right - t.right, t.left - r.left); } return { n, worst }; });
  await page.evaluate(() => { const k = Object.keys(state.run.tiles).find(k => state.run.tiles[k].id === 'farm'); calc.tiles[k].adj = 2.7; });
  ok(badge.worst <= 0, 'bonus badges stay inside their tile (' + badge.n + ' badges, overflow ' + badge.worst.toFixed(1) + 'px)');
  const wide = await page.evaluate(() => { const b = document.querySelector('.tile .bn') || document.querySelector('.tile').appendChild(Object.assign(document.createElement('span'), { className: 'bn' })); b.textContent = '+270%'; const r = b.getBoundingClientRect(), t = b.parentElement.getBoundingClientRect(); const o = r.right - t.right; lastHTML.delete(document.getElementById('map')); render(); return o; });
  ok(wide <= 0, 'a "+270%" badge fits a 40px tile (overflow ' + wide.toFixed(1) + 'px)');
  await page.tap('#bbrow .bb[data-id="farm"]'); await settle(page);
  st = await page.evaluate(() => { const m = document.getElementById('mapwrap').getBoundingClientRect(), b = document.getElementById('buildbar').getBoundingClientRect(); return { y: scrollY, mt: m.top, mb: m.bottom, bt: b.top }; });
  ok(st.y === 0 && st.mt >= 0 && st.mb <= st.bt, 'late: map fully visible with build selected ' + JSON.stringify(st));
  const pt = await page.evaluate(() => { const s = document.getElementById('mapscroll').getBoundingClientRect();
    for (const t of document.querySelectorAll('.tile.can')) { const r = t.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (r.left >= s.left && r.right <= s.right && r.top >= s.top && r.bottom <= s.bottom) return { x, y }; } });
  const f0 = await page.evaluate(() => count('farm'));
  await page.touchscreen.tap(pt.x, pt.y); await settle(page);
  ok(await page.evaluate(() => count('farm')) === f0 + 1, 'late: tapping a 40px+ tile places the farm');
  await page.evaluate(() => { document.getElementById('mapscroll').scrollLeft = 0; render(); });
  ok(await page.evaluate(() => document.getElementById('mapscroll').scrollLeft) === 0, 'map pan position survives re-render');
  await page.evaluate(() => { const sc = document.getElementById('mapscroll'); sc.scrollLeft = (sc.scrollWidth - sc.clientWidth) / 2; });
  await shot(page, 'shot-390-late.png');

  // --- tapping: a flat flourish, nothing to do with income; key repeat ignored
  const tap = await page.evaluate(() => ({ v: clickValue(), base: calc.base.gold, shown: document.getElementById('clickval').textContent }));
  ok(tap.v === 1 && tap.shown === '+1', 'a tap pays ' + tap.v + ' gold even at a Palace with 12 Crowns, whatever the town earns (' + Math.round(tap.base) + '/s)');
  // --- upgrades by kind: no Routine card; the tile panel upgrades every building of a kind
  const kind = await page.evaluate(() => { const run = state.run, T = el => el ? el.textContent.replace(/\s+/g, ' ').trim() : null, keys = id => Object.keys(run.tiles).filter(k => run.tiles[k].id === id);
    const said = el => { if (!el) return null; const c = el.cloneNode(true); c.querySelectorAll('svg[aria-label]').forEach(v => v.replaceWith('[' + v.getAttribute('aria-label') + ']')); return c.textContent.replace(/\s+/g, ' ').trim(); };
    ui.tab = 'build'; ui.sel = {}; render();
    const out = { routineCode: typeof routineUpgrades + typeof routineReserve + typeof ROUTINE_SECONDS, routineCard: !!document.querySelector('[data-act="routine"]'), routineText: /routine/i.test(document.body.innerText) };
    const farm = keys('farm')[0]; ui.sel = { tile: farm }; render();
    out.head = T(document.querySelector('#inspector h3')); out.btn = said(document.querySelector('#inspector [data-act="upkind"]')); out.farms = keys('farm').length;
    out.badge = T(document.querySelector(`.tile[data-id="${farm}"] .lv`)); out.label = document.querySelector(`.tile[data-id="${farm}"]`).getAttribute('aria-label');
    const food0 = calc.base.food, lv0 = keys('farm').map(k => calc.tiles[k].levelMult);
    document.getElementById('toasts').innerHTML = ''; document.querySelector('#inspector [data-act="upkind"]').click(); calc = compute();
    out.after = { level: kindLevel('farm'), mults: keys('farm').map(k => calc.tiles[k].levelMult), before: lv0, food: calc.base.food > food0, btn: said(document.querySelector('#inspector [data-act="upkind"]')), head: T(document.querySelector('#inspector h3')), toast: T(document.getElementById('toasts')),
      badges: keys('farm').map(k => T(document.querySelector(`.tile[data-id="${k}"] .lv`))) };
    ui.sel = { tile: keys('quarry')[0] }; render(); out.quarry = said(document.querySelector('#inspector [data-act="upkind"]'));
    ui.sel = { tile: keys('cottage')[0] }; render(); out.cottage = said(document.querySelector('#inspector [data-act="upkind"]'));
    const keep = Object.assign({}, run.res); for (const r in run.res) run.res[r] = 0; ui.sel = { tile: farm }; render();
    const b = document.querySelector('#inspector [data-act="upkind"]'); out.cant = b.classList.contains('cant'); b.click(); out.stillLevel = kindLevel('farm'); run.res = keep;
    ui.tab = 'build'; ui.sel = {}; render(); out.card = T(document.querySelector('#panel .card[data-id="farm"]')); out.price = fmt(buildCost('farm').gold);
    return out; });
  ok(kind.routineCode === 'undefinedundefinedundefined' && !kind.routineCard && !kind.routineText, 'there is no Routine upgrades button, text or code ' + JSON.stringify([kind.routineCode, kind.routineCard, kind.routineText]));
  ok(kind.head === `Farm · level 12 · ${kind.farms} standing` && /^Upgrade all Farms to level 13/.test(kind.btn) && /\[Gold\]/.test(kind.btn) && /\+[\d.]+\S*\/s \[Food\]/.test(kind.btn) && /needs \d+ more \[villagers\]/.test(kind.btn) && kind.badge === '12' && kind.label === 'Farm, level 12',
    'a Farm\'s panel shows the kind\'s level and count and one "Upgrade all Farms" button with its price and flat food gain; the map badge shows the kind level ' + JSON.stringify([kind.head, kind.btn, kind.badge, kind.label]));
  ok(kind.after.level === 13 && kind.after.mults.every(m => m === 13) && kind.after.before.every(m => m === 12) && kind.after.food && /level 14/.test(kind.after.btn) && /level 13/.test(kind.after.head) && /Every Farm is now level 13/.test(kind.after.toast) && kind.after.badges.every(b => b === '13'),
    'tapping it raises every Farm at once, and the panel, badges and toast follow ' + JSON.stringify(kind.after));
  ok(/^Upgrade all Quarries to level 13/.test(kind.quarry) && /output ×3/.test(kind.quarry) && /^Upgrade all Cottages to level 13/.test(kind.cottage) && /\+[\d.KM]+ housing/.test(kind.cottage),
    'effects in plain words: output ×3 for a Quarry, housing for Cottages ' + JSON.stringify([kind.quarry, kind.cottage]));
  ok(kind.cant && kind.stillLevel === 13, 'unaffordable: the button is greyed and does nothing');
  ok(/×\d+ · level 13/.test(kind.card) && /New ones are built at level 13/.test(kind.card) && kind.card.includes(kind.price), 'the Farm card in Build shows the next copy\'s price at level 13 and that new ones arrive at that level ' + JSON.stringify(kind.card));
  const hallText = await page.evaluate(() => { ui.sel = { tile: HALL_KEY }; render(); const t = document.getElementById('inspector').textContent; ui.sel = {}; render(); return t; });
  ok(!/tax collection richer/.test(hallText) && /to all production/.test(hallText), 'the hall no longer claims to make tax collection richer');
  // --- the end of a reign: past the Palace the halls open with Crowns held, and none goes past the Imperial Palace
  const hallStates = {};
  for (const [w, h] of [[390, 844], [360, 640]]) {
    await page.setViewportSize({ width: w, height: h }); await settle(page);
    for (const [name, lv, crowns, offer] of [['locked', 5, 12, 15], ['reach', 5, 12, 18], ['unlocked', 5, 30, 18], ['capped', 7, 80, 18], ['locked6', 6, 40, 18], ['longest', 6, 74, 123]]) {
      const s = await page.evaluate(([lv, crowns, offer]) => { const run = state.run, T = e => e ? e.textContent.replace(/\s+/g, ' ').trim() : null;
        run.tiles[HALL_KEY].level = lv; state.meta.crowns = crowns; run.gold = goldForCrowns(offer, crowns) * 1.001; run.repeatables = {}; closeModal();
        ui.tab = 'build'; ui.sheet = false; ui.sel = { tile: HALL_KEY }; render();
        const note = document.querySelector('#bbrow .note'), all = [];
        const ins = document.getElementById('inspector'), ir = ins.getBoundingClientRect(), shortP = [...ins.querySelectorAll('.hallend.narrow p')];
        const out = { lines: [...document.querySelectorAll('#inspector .hallend.wide p')].map(T), short: shortP.map(T),
          stripWhole: ins.scrollHeight <= ins.clientHeight + 1 && ins.scrollTop === 0 && shortP.every(p => { const r = p.getBoundingClientRect(); return p.scrollWidth <= p.clientWidth && r.height > 0 && r.top >= ir.top && r.bottom <= ir.bottom - 2 && r.right <= ir.right; }), insUp: !!document.querySelector('#inspector [data-act="up"]'), barUp: !!document.querySelector('#bbrow [data-act="up"]'),
          raise: T(document.querySelector('#bbrow [data-act="up"] b')), deskRaise: T(document.querySelector('#inspector [data-act="up"]')), note: note ? [...note.children].map(T) : null,
          noteFits: !note || ([...note.children].every(c => c.scrollWidth <= c.clientWidth + 1 && c.getBoundingClientRect().right <= note.getBoundingClientRect().right + 1) && note.getBoundingClientRect().right <= innerWidth),
          docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight, vw: innerWidth, vh: innerHeight, strip: (ins.innerText || '').trim().split('\n').map(x => x.trim()).filter(Boolean) };
        all.push(document.body.innerText);
        ui.sel = {}; ui.sheet = true; render(); out.hint = T(document.querySelector('#panel .card.hallhint .nm')); out.hintText = T(document.querySelector('#panel .card.hallhint')); all.push(document.body.innerText);
        ui.tab = 'realm'; render(); out.realm = [...document.querySelectorAll('#panel .stat')].map(T).filter(x => /Next hall/.test(x)); out.realmMuted = [...document.querySelectorAll('#panel p.muted')].map(T).join(' '); all.push(document.body.innerText);
        ui.sheet = false; render(); state.run.away = 0; catchUp(4 * 3600); out.welcome = T(document.getElementById('modalbox')); all.push(document.body.innerText); closeModal();
        out.plusN = all.join('\n').match(/(Hall|Manor|Keep|Castle|Palace) \+\d+/g); out.inf = /∞|Infinity|NaN|undefined/.test(all.join('\n'));
        out.toast = upgrade(HALL_KEY).msg; state.run.tiles[HALL_KEY].level = lv; render();
        return out; }, [lv, crowns, offer]);
      hallStates[name + w] = s;
      if ((w === 390 && (name === 'locked' || name === 'unlocked')) || (w === 360 && (name === 'locked' || name === 'reach'))) { await page.evaluate(() => { ui.sel = { tile: HALL_KEY }; ui.sheet = false; render(); }); await settle(page); await shot(page, `shot-${w}-hall-${name}.png`); }
    }
  }
  await page.setViewportSize({ width: 390, height: 844 }); await page.evaluate(() => { state.run.tiles[HALL_KEY].level = 5; state.meta.crowns = 12; state.run.gold = 0; ui.sel = {}; ui.tab = 'build'; render(); }); await settle(page);
  { const L = hallStates.locked390, U = hallStates.unlocked390, C = hallStates.capped390, L6 = hallStates.locked6390;
    const R = hallStates.reach390, LG = hallStates.longest360;
    ok(L.lines.join('|') === 'The Palace is the height of this reign.|Left to do: build Monuments (Research tab) and abdicate from the Realm tab (15 Crowns on offer).|A Royal Palace opens at 30 Crowns held (12/30).' && !L.insUp && !L.barUp
      && L.note.join('|') === 'Royal Palace at 30 Crowns held (12/30)',
      'Palace, next hall locked: no upgrade button; the panel says it is the height of this reign, what is left to do and when a grander hall opens; the phone bar shows the unlock ' + JSON.stringify([L.lines, L.note]));
    ok(R.lines[2] === 'A Royal Palace opens at 30 Crowns held (12/30). Abdicating now takes you to 30.' && R.short[2] === 'Abdicating now takes you to 30 Crowns held.' && R.note.join() === 'Royal Palace at 30 Crowns held (12/30)'
      && LG.short[2] === 'Abdicating now takes you to 197 Crowns held.' && !L.short[2] && !hallStates.locked6390.short[2],
      'when Crowns held plus Crowns on offer would open it, the unlock line says where abdicating now takes you (and only then) ' + JSON.stringify([R.lines[2], R.short, LG.short]));
    const strips = { locked: 'The height of this reign.|Build Monuments, then abdicate (15 Crowns on offer).', reach: 'The height of this reign.|Build Monuments, then abdicate (18 Crowns on offer).|Abdicating now takes you to 30 Crowns held.',
      capped: 'The grandest hall there is.|Build Monuments, then abdicate (18 Crowns on offer).', longest: 'The height of this reign.|Build Monuments, then abdicate (123 Crowns on offer).|Abdicating now takes you to 197 Crowns held.' };
    ok(Object.keys(strips).every(n => hallStates[n + '360'].strip.join('|') === strips[n] && hallStates[n + '390'].strip.join('|') === strips[n] && hallStates[n + '360'].short.join('|') === strips[n]),
      'phone strip at the end of a reign: only the short lines, at most three, the Crowns on offer once ' + JSON.stringify(Object.keys(strips).map(n => hallStates[n + '360'].strip)));
    ok(Object.entries(hallStates).filter(([k]) => !/unlocked/.test(k)).every(([, s]) => !s.note.join(' ').includes('height of this reign') && (s.strip.join(' ').match(/height of this reign|grandest hall/g) || []).length === 1),
      'phone, hall selected: "The height of this reign" (or "grandest hall") shows once, in the strip; the bar keeps the unlock ' + JSON.stringify(Object.entries(hallStates).map(([k, s]) => [k, s.note])));
    ok(['locked', 'reach', 'capped', 'locked6', 'longest'].every(n => hallStates[n + '360'].stripWhole && hallStates[n + '390'].stripWhole), '390x844 and 360x640: the short hall lines show whole in the strip, unclipped, with nothing to scroll ' + JSON.stringify(Object.entries(hallStates).map(([k, s]) => [k, s.stripWhole])));
    ok(L.hint === 'The Palace is the height of this reign.' && /A Royal Palace opens at 30 Crowns held \(12\/30\)/.test(L.hintText) && (L.hintText.match(/Crowns on offer/g) || []).length === 1 && (R.hintText.match(/Crowns on offer/g) || []).length === 1 && !/Royal Palace/.test(L.welcome) && L.toast === 'A Royal Palace needs 30 Crowns held. You hold 12.',
      'locked: the Build tab card says the same (the Crowns on offer once, in the abdicate line), the welcome back has no next-hall wait, and an upgrade is refused plainly ' + JSON.stringify([L.hintText, R.hintText, L.welcome, L.toast]));
    ok(L.realm.join('|') === 'Next hall: a Royal Palace, for reigns begun with 30 or more Crowns.' && /Once you hold more than 30 Crowns, each new one takes far more gold to earn/.test(L.realmMuted) && !/Past 30 Crowns held/.test(L.realmMuted),
      'Realm tab: the next hall and the dearer Crowns past 30 are worded apart ' + JSON.stringify([L.realm, L.realmMuted.slice(0, 400)]));
    ok(!U.lines.length && U.insUp && U.barUp && U.raise === 'Raise a Royal Palace' && /^Raise a Royal Palace/.test(U.deskRaise) && /Next: Royal Palace/.test(U.hint) && U.realm.join() === 'Next hall: an Imperial Palace, for reigns begun with 75 or more Crowns.' && U.toast === 'Your seat is now a Royal Palace!',
      'Palace with 30 Crowns held: the normal "Raise a Royal Palace" button, the next hall leads the Build tab, and the Realm tab names the hall still shut ' + JSON.stringify([U.raise, U.hint, U.realm]));
    ok(C.lines.join('|') === 'The Imperial Palace is the grandest hall there is.|Left to do: build Monuments (Research tab) and abdicate from the Realm tab (18 Crowns on offer).' && !C.insUp && !C.barUp && C.note.join('|') === 'Abdicate from the Realm tab' && !C.realm.length && C.toast === 'The Imperial Palace is the grandest hall there is.',
      'Imperial Palace (the last hall): the same without the unlock line, and no button ' + JSON.stringify([C.lines, C.note]));
    ok(L6.lines[2] === 'An Imperial Palace opens at 75 Crowns held (40/75).' && L6.note.join() === 'Imperial Palace at 75 Crowns held (40/75)' && L6.realm.join() === 'Next hall: an Imperial Palace, for reigns begun with 75 or more Crowns.' && !L6.barUp, 'Royal Palace with 40 Crowns held: the Imperial Palace opens at 75 ' + JSON.stringify([L6.lines[2], L6.note, L6.realm]));
    const states = Object.entries(hallStates);
    ok(states.every(([, s]) => !s.plusN && !s.inf), 'no "Palace +1" (or any "+N" hall), Infinity or NaN in the hall panel, bar, Build card, Realm tab or welcome back ' + JSON.stringify(states.filter(([, s]) => s.plusN || s.inf).map(([k, s]) => [k, s.plusN, s.inf])));
    ok(states.every(([, s]) => s.noteFits && s.docW <= s.vw && s.docH <= s.vh + 1), '390 and 360 wide: the hall bar fits its row, nothing overflows the screen ' + JSON.stringify(states.map(([k, s]) => [k, s.docW, s.vw, s.noteFits]))); }
  // --- the next hall's price and wait lead the Build tab; cards say what a purchase adds; decrees come three at a time
  const guide = await page.evaluate(() => { const keep = JSON.stringify(state), said = el => { const c = el.cloneNode(true); c.querySelectorAll('svg[aria-label]').forEach(v => v.replaceWith('[' + v.getAttribute('aria-label') + ']')); return c.textContent; };
    startNewGame(Date.now()); state.run.res = { gold: 500, food: 100, wood: 500, stone: 0, iron: 0 }; ui.tab = 'build'; ui.sel = {}; render();
    const firstCard = document.querySelector('#panel .card').dataset.id, noRoutine = !document.querySelector('#panel .card.routine'), hint = document.querySelector('#panel .card.hallhint'), isHint = !!(document.querySelector('#panel .card[data-id="quarry"]').compareDocumentPosition(hint) & 4), none = hint.textContent.replace(/\s+/g, ' ');
    for (const [k, id] of [['5,6', 'cottage'], ['7,6', 'quarry'], ['6,5', 'lumber']]) { state.run.terrain[+k[0]][+k[2]] = 'plain'; state.run.res = { gold: 500, food: 100, wood: 500, stone: 0, iron: 0 }; build(k, id); }
    state.run.pop = 5; calc = compute(); render();
    const hint2 = document.querySelector('#panel .card.hallhint').textContent.replace(/\s+/g, ' '), farm = said(document.querySelector('#panel .card[data-id="farm"] .adds')), cot = said(document.querySelector('#panel .card[data-id="cottage"] .adds'));
    document.querySelector('#panel .card.hallhint').click(); const sel = ui.sel.tile;
    ui.tab = 'research'; render(); const res = said(document.querySelector('#panel .card[data-id="axes"] .adds'));
    ui.tab = 'decrees'; ui.sel = {}; render(); const ds = [...document.querySelectorAll('#panel .decree')], titles = ds.map(d => d.querySelector('h3').textContent.trim());
    const claimable = ds.map(d => d.querySelector('[data-act="claim"]').classList.contains('glow')); const wood = state.run.res.wood;
    document.querySelector('#panel [data-act="pursue"][data-id="bread"]').click(); const pinned = state.meta.decree, goal = document.querySelector('#inspector .goal').textContent;
    document.querySelector('#panel .decree [data-act="claim"][data-id="timber"]').click(); const after = { done: Object.keys(state.meta.decreesDone), open: openDecrees().map(d => d.id), pinned: state.meta.decree };
    state.meta.decreesDone.learned = 1; ui.tab = 'build'; ui.sel = {}; render(); const later = document.querySelector('#panel .card').classList.contains('hallhint');
    const T = sel => { const e = document.querySelector(sel); return e ? e.textContent.replace(/\s+/g, ' ').trim() : null; };
    state.run.res = { gold: 1875, food: 500, wood: 750, stone: 150, iron: 0 }; calc = compute(); render();
    const near = { wait: hallWait(), cottage: [...document.querySelectorAll('#panel .card[data-id="cottage"] .delay, #panel .card[data-id="cottage"] .adds')].map(e => e.textContent).filter(x => /Manor/.test(x)).join('|'), lumber: T('#panel .card[data-id="lumber"] .delay'), lumberCloser: [...document.querySelectorAll('#panel .card[data-id="lumber"] .adds')].map(e => e.textContent).join('|'), quarry: [...document.querySelectorAll('#panel .card[data-id="quarry"] .adds, #panel .card[data-id="quarry"] .delay')].map(e => e.textContent).join('|'), rest0: T('#panel .card.hallhint') };
    state.run.away = 7 * 3600; render(); near.rest1 = T('#panel .card.hallhint');
    state.run.tiles[HALL_KEY].level = 4; state.run.gold = goldForCrowns(CROWN_GOAL, 0) * 1.01; render(); near.abd = T('#panel .card.hallhint'); ui.tab = 'realm'; render(); near.realm = T('#panel .stat.ready');
    state.run.tiles[HALL_KEY].level = 1; state.run.gold = 0; ui.tab = 'build'; render();
    const out = { near, isHint, firstCard, noRoutine, later, none, hint2, farm, cot, res, sel, titles, claimable, pinned, goal, after };
    adoptSave(JSON.parse(keep), Date.now()); ui.tab = 'build'; ui.sel = {}; render(); return out; });
  ok(guide.isHint && guide.firstCard === 'cottage' && guide.noRoutine && guide.later && /bring it closer/.test(guide.none) && /Next: Manor/.test(guide.none) && /2\.50K/.test(guide.none) && /Not all of this is being produced/.test(guide.none) && /At this rate: Manor in about \d/.test(guide.hint2) && guide.sel === '6,6',
    'a new game opens Build on the Cottage, with no Routine card and the next hall (price, and how long at this rate) below the buildings; once the first decrees are done the hall leads the tab; tapping it selects the hall ' + JSON.stringify([guide.none, guide.hint2]));
  ok(guide.near.wait > 60 && guide.near.wait < 12 * 3600 && /delays the Manor by about|brings the Manor about/.test(guide.near.cottage || '') && guide.near.lumber === null && !/Manor/.test(guide.near.lumberCloser + guide.near.quarry),
    'with the Manor within reach a Cottage card says what buying it does to the wait; workplaces the town could not staff make no such claim ' + JSON.stringify([guide.near.cottage, guide.near.lumber, guide.near.quarry]));
  ok(/Rest: time away counts extra once the town has worked undisturbed for 1h 0m more since your last purchase\./.test(guide.near.rest0) && /Rested: time away counts extra, because the town has worked undisturbed since your last purchase\./.test(guide.near.rest1), 'the next-hall card says where the rested bonus stands ' + JSON.stringify([guide.near.rest0, guide.near.rest1]));
  ok(/You can abdicate: 20 Crowns on offer/.test(guide.near.abd) && /You can abdicate: 20 Crowns on offer/.test(guide.near.realm || ''), 'when abdication is open the next-hall card and the Realm tab say so, with the Crowns on offer ' + JSON.stringify(guide.near.realm));
  ok(/adds \+\d[^[]*\[Food\]/.test(guide.farm || '') && /adds \+\d.*\[Gold\]/.test(guide.cot || '') && /adds \+\d.*\[Wood\]/.test(guide.res || ''), 'build and research cards say what the purchase adds per second ' + JSON.stringify([guide.farm, guide.cot, guide.res]));
  ok(guide.titles.length === 3 && /A Roof Overhead/.test(guide.titles[0]) && guide.claimable.join() === 'true,true,false' && guide.pinned === 'bread' && /Daily Bread/.test(guide.goal) && guide.after.done.join() === 'timber' && guide.after.open.join() === 'roof,bread,hamlet' && guide.after.pinned === 'bread',
    'three decrees are open at once; any can be claimed, one can be pursued, and claiming one brings the next ' + JSON.stringify(guide.after));
  // Collect Taxes is a start-of-game button: it is hidden from the Manor on, so the key-repeat check runs at a Village Hall
  const taxBtn = await page.evaluate(() => { const c = document.getElementById('clicker'), was = getComputedStyle(c).display, lv = state.run.tiles[HALL_KEY].level;
    state.run.tiles[HALL_KEY].level = 1; state.run.collected = 0; render(); return { was, now: getComputedStyle(c).display, lv }; });
  ok(taxBtn.was === 'none' && taxBtn.now !== 'none', 'Collect Taxes is hidden at a Palace and shown at a Village Hall ' + JSON.stringify(taxBtn));
  const c0 = await page.evaluate(() => state.meta.stats.clicks);
  await page.focus('#clicker'); await page.keyboard.down('Enter'); for (let i = 0; i < 10; i++) await page.keyboard.down('Enter'); await page.keyboard.up('Enter');
  ok(await page.evaluate(() => state.meta.stats.clicks) === c0 + 1, 'holding Enter collects once, not per key repeat');
  const capped = await page.evaluate(() => { state.run.collected = CLICK_LIMIT - 1; render(); const c = document.getElementById('clicker'), before = getComputedStyle(c).display; c.click(); render();
    return { before, after: getComputedStyle(c).display, collected: state.run.collected }; });
  ok(capped.before !== 'none' && capped.after === 'none' && capped.collected === 100, 'Collect Taxes goes once ' + 100 + ' gold has come in by hand this reign ' + JSON.stringify(capped));
  await page.evaluate(lv => { state.run.tiles[HALL_KEY].level = lv; render(); }, taxBtn.lv);

  // --- demolish: confirmation above level 1, refund is three quarters of another copy at the kind level
  const dk = await page.evaluate(() => Object.keys(state.run.tiles).find(k => state.run.tiles[k].id === 'smith'));
  const dinfo = await page.evaluate(k => { ui.sel = { tile: k }; render(); const t = state.run.tiles[k]; return { refund: demolishRefund(t), spent: spentOn(t), gold: state.run.res.gold }; }, dk);
  await page.evaluate(() => document.querySelector('#inspector [data-act="demolish"]').click());
  ok(await page.evaluate(k => !document.getElementById('modal').hidden && !!state.run.tiles[k] && document.activeElement.dataset.act === 'close' && /other Blacksmiths stay at level 12/.test(document.getElementById('modal').textContent) && /which is 75% of what it would cost to build this one again/.test(document.getElementById('modal').textContent), dk), 'demolishing a level 12 building asks first (focus on Cancel), says the refund is 75% of building this one again, and that the others keep their level');
  await page.keyboard.press('Escape');
  ok(await page.evaluate(k => document.getElementById('modal').hidden && !!state.run.tiles[k], dk), 'Esc cancels the dialog');
  await page.evaluate(() => document.querySelector('#inspector [data-act="demolish"]').click());
  await page.evaluate(() => document.getElementById('modal').click());
  ok(await page.evaluate(k => document.getElementById('modal').hidden && !!state.run.tiles[k], dk), 'tapping the backdrop cancels the dialog');
  await page.evaluate(() => document.querySelector('#inspector [data-act="demolish"]').click());
  await page.evaluate(() => document.querySelector('#modal [data-act="yes"]').click());
  const dafter = await page.evaluate(k => ({ gone: !state.run.tiles[k], gold: state.run.res.gold, again: buildCost('smith').gold, level: kindLevel('smith') }), dk);
  ok(dafter.gone && dinfo.refund.gold === Math.floor(dinfo.spent.gold * 0.75) && dinfo.refund.gold > 1e8 && dafter.gold - dinfo.gold >= dinfo.refund.gold * 0.999 && dafter.again === dinfo.spent.gold && dafter.level === 12, 'confirmed demolish refunds three quarters of what another one costs (' + dinfo.refund.gold + ' gold of ' + dinfo.spent.gold + '), and the kind stays at level 12');

  // --- clearing terrain
  const ck = await page.evaluate(() => { for (let x = 0; x < MAP_SIZE; x++) for (let y = 0; y < MAP_SIZE; y++) if (unlocked(x, y) && state.run.terrain[x][y] !== 'plain') return x + ',' + y; });
  await page.evaluate(k => { ui.sel = { tile: k }; render(); document.querySelector('#inspector [data-act="clear"]').click(); }, ck);
  ok(await page.evaluate(k => { const [x, y] = xy(k); return state.run.terrain[x][y] === 'plain' && state.run.cleared === 1 && clearCost().gold === 1000; }, ck), 'terrain can be cleared for gold; next clearing costs double');

  // --- research tab with repeatable upgrades
  await page.evaluate(() => { ui.tab = 'research'; ui.sheet = true; render(); });
  const lv0 = await page.evaluate(() => repLevel('prod'));
  await page.evaluate(() => document.querySelector('#panel .card[data-act="rep"][data-id="prod"]').click());
  ok(await page.evaluate(() => repLevel('prod')) === lv0 + 1, 'repeatable upgrade can be bought');
  await page.evaluate(() => [...document.querySelectorAll('#panel h3')].find(h => /Repeatable/.test(h.textContent)).scrollIntoView({ block: 'start' }));
  await settle(page); await shot(page, 'shot-390-research.png');

  // --- export / import round trip (UTF-8 safe), copy button present
  await page.evaluate(() => { ui.tab = 'realm'; render(); window.__json = serialize(); document.querySelector('#panel [data-act="export"]').click(); });
  const exp = await page.evaluate(() => ({ text: document.getElementById('exp').value, copy: !!document.querySelector('#modal [data-act="copy"]'), fs: getComputedStyle(document.getElementById('exp')).fontSize }));
  ok(exp.copy && exp.fs === '16px' && exp.text.length > 100, 'export dialog has a Copy button and a 16px field');
  const rt = await page.evaluate(text => { const before = window.__json; const utf = encodeSave(JSON.stringify({ note: 'żółć ✓ 👑' })); return { same: decodeSave(text) === before, utf: JSON.parse(decodeSave(utf)).note }; }, exp.text);
  ok(rt.same && rt.utf === 'żółć ✓ 👑', 'export encodes UTF-8 and decodes back exactly');
  await page.evaluate(() => document.querySelector('#modal [data-act="close"]').click());

  // --- abdication offers: none below the minimum, a warning below the goal, the Realm dot only at the goal
  const offer = async n => { await page.evaluate(n => { state.run.repeatables = {}; state.run.gold = goldForCrowns(n, state.meta.crowns) * 1.001; closeModal(); ui.tab = 'realm'; render(); }, n);
    const before = await page.evaluate(() => ({ n: pendingCrowns(), btn: document.querySelector('#panel [data-act="prestige"]').textContent.trim(), cant: document.querySelector('#panel [data-act="prestige"]').classList.contains('cant'),
      note: [...document.querySelectorAll('#panel .stat:not(.ready)')].map(p => p.textContent).find(x => /offer|Not yet/.test(x) && !/Crowns held/.test(x)) || '', dot: !!document.querySelector('#tabs [data-id="realm"] .dot') }));
    await page.evaluate(() => document.querySelector('#panel [data-act="prestige"]').click());
    const modal = await page.evaluate(() => { const m = document.getElementById('modal'), open = !!document.querySelector('#modal [data-act="yes"]'), text = open ? m.textContent : ''; closeModal(); return { open, text }; });
    return Object.assign(before, { modal: modal.open, warns: /small offer/i.test(modal.text) }); };
  const CROWN = await page.evaluate(() => ({ MIN: CROWN_MIN, GOAL: CROWN_GOAL }));
  const hallWas = await page.evaluate(() => { const l = hallLevel(); state.run.tiles[HALL_KEY].level = 4; return l; });
  const low = await offer(CROWN.MIN - 1), mid = await offer(CROWN.MIN), high = await offer(CROWN.GOAL);
  ok(low.n === CROWN.MIN - 1 && low.cant && /Needs \d+ Crowns/.test(low.btn) && /Not yet/.test(low.note) && !low.dot && !low.modal, 'below the minimum offer the Realm tab says so and abdication stays shut ' + JSON.stringify(low));
  ok(mid.n === CROWN.MIN && !mid.cant && /Small offer/.test(mid.note) && !mid.dot && mid.modal && mid.warns, 'a small offer can be taken but the tab and the dialog warn, and no dot shows ' + JSON.stringify(mid));
  ok(high.n === CROWN.GOAL && !high.cant && /Good offer/.test(high.note) && high.dot && high.modal && !high.warns, 'at the goal the Realm dot lights and the dialog has no warning ' + JSON.stringify(high));
  await page.evaluate(l => { state.run.tiles[HALL_KEY].level = l; render(); }, hallWas);
  // --- prestige round trip: meta kept, run replaced
  await page.evaluate(() => { state.meta.stats.totalGold = 5e7; state.run.gold = goldForCrowns(CROWN_GOAL, state.meta.crowns) * 1.01; state.run.repeatables.monument = 2; render(); });
  const pend = await page.evaluate(() => pendingCrowns());
  const headStart = await page.evaluate(() => { document.querySelector('#panel [data-act="prestige"]').click(); const m = /The new kingdom starts with[^.]*extra/.exec(document.getElementById('modal').textContent); document.querySelector('#modal [data-act="yes"]').click(); return m ? m[0] : ''; });
  const START_GOLD = await page.evaluate(() => START_RES.gold + HEAD_START.gold);
  const after = await page.evaluate(() => ({ c: state.meta.crowns, b: state.meta.bonusCrowns, p: pendingCrowns(), rep: state.run.repeatables, hall: hallLevel(), tiles: Object.keys(state.run.tiles).length, tg: state.meta.stats.totalGold, gold: state.run.res.gold }));
  ok(pend > 2 && after.c === 12 + pend && after.b === 2 && after.p === 0 && after.hall === 1 && after.tiles === 1 && after.tg >= 5e7 && after.tg < 5.1e7 && after.gold === START_GOLD && /extra/.test(headStart), 'prestige: the new kingdom starts with the flat head start (' + headStart.replace(/\s+/g, ' ').trim() + '); pending ' + pend + ' -> ' + JSON.stringify(after));

  // --- hostile import: markup in fields, out-of-range values (review M3)
  const evil = { v: 2, last: '<img src=x onerror=alert(1)>', meta: { crowns: '<img src=x onerror="window.__xss=1">', bonusCrowns: {}, decree: '<script>window.__xss=1</script>', stats: { totalGold: '"><svg onload=window.__xss=1>', clicks: null } },
    run: { seed: 'x', exp: 9, pop: '<b>', res: { gold: '<img src=x onerror=window.__xss=1>', food: -5, wood: 1e999, stone: NaN }, terrain: [['<img>']],
      tiles: { '5,5': { kind: 'hall', id: 'hall', level: 1e9 }, '4,5': { kind: 'building', id: '<img src=x onerror=window.__xss=1>', level: 2 }, '6,5': { kind: 'building', id: 'constructor', level: 2 }, '"><img src=x onerror=window.__xss=1>': { kind: 'building', id: 'farm', level: 1 }, '5,4': { kind: 'building', id: 'farm', level: '<i>' }, '0,0': { kind: 'building', id: 'farm', level: -3 } },
      research: { axes: 1, '<img onerror=window.__xss=1 src=x>': 1 }, repeatables: { prod: '<img>', food: 1e9 }, buffUntil: 1e99, clock: 5 } };
  await page.evaluate(e => { ui.tab = 'realm'; render(); document.querySelector('#panel [data-act="import"]').click(); document.getElementById('imp').value = encodeSave(JSON.stringify(e)); document.querySelector('#modal [data-act="doimport"]').click(); }, evil);
  const ev = await page.evaluate(() => { for (const t of ['build', 'research', 'decrees', 'realm']) { ui.tab = t; render(); } ui.sel = { tile: HALL_KEY }; render();
    return { xss: window.__xss, img: document.querySelectorAll('#app img, #app script, #toasts img').length + [...document.querySelectorAll('#app svg, #toasts svg')].filter(v => !(v.children.length === 1 && v.firstElementChild.localName === 'use' && /^#sp-\w+$/.test(v.firstElementChild.getAttribute('href')) && [...v.attributes].every(a => !/^on/i.test(a.name)))).length, exp: state.run.exp, crowns: state.meta.crowns, gold: state.run.res.gold, wood: state.run.res.wood, hall: hallLevel(), tiles: Object.keys(state.run.tiles).sort(), farm: state.run.tiles['6,5'], farmLv: kindLevel('farm'), decree: state.meta.decree, rep: state.run.repeatables, tilesShown: document.querySelectorAll('.tile').length, buff: state.run.buffUntil, ok: isFinite(calc.rates.gold) }; });
  ok(!ev.xss && ev.img === 0 && ev.exp === 3 && ev.crowns === 0 && ev.gold === 20 && ev.hall === 7 && ev.tiles.join(' ') === '1,1 6,5 6,6' && ev.farm.level === undefined && ev.farmLv === 1 && ev.decree === 'coffers' && ev.tilesShown === 121 && ev.buff === undefined && ev.ok && ev.rep.food === 500 && !ev.rep.prod,
    'hostile import is coerced/clamped, renders, runs no script ' + JSON.stringify(ev));
  await page.evaluate(() => { document.querySelector('#panel [data-act="import"]') || (ui.tab = 'realm', render()); document.querySelector('#panel [data-act="import"]').click(); document.getElementById('imp').value = 'not a save'; document.querySelector('#modal [data-act="doimport"]').click(); });
  ok(await page.evaluate(() => state.run.exp === 3 && !document.getElementById('modal').hidden), 'unreadable import is rejected and the current game is kept');
  await page.evaluate(() => closeModal());

  // --- H1: a long loop gap goes through the capped offline path
  await fresh(page);
  const gap = await page.evaluate(() => { const c0 = state.run.clock; lastTick = Date.now() - 20 * 3600 * 1000; simTick(); return { clock: state.run.clock - c0, modal: document.getElementById('modalbox').textContent }; });
  ok(Math.abs(gap.clock - 18.5 * 3600) < 1 && /Away 20 h\./.test(gap.modal) && /Up to 8 h counts \(24 h with Stewardship\)/.test(gap.modal) && /Rested: counted as 18\.5 h\./.test(gap.modal) && !/double|punish|lost/i.test(gap.modal), 'resuming after 20h credits the 8h cap, rested to 18.5h, and says so plainly (' + (gap.clock / 3600).toFixed(3) + 'h): ' + gap.modal.replace(/\s+/g, ' ').slice(0, 160));

  // --- R3: a hidden tab does not step; its timers waking every ~61s must not dodge the cap or stack dialogs
  await fresh(page);
  const hid = await page.evaluate(() => {
    let hidden = true, dialogs = 0; const realOpen = openModal; window.openModal = (...a) => { dialogs++; return realOpen(...a); };
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    const c0 = state.run.clock;
    for (let i = 0; i < 600; i++) { lastTick -= 61000; simTick(); }           // 10.17h of throttled wake-ups
    const whileHidden = { stepped: state.run.clock - c0, dialogs }; save();
    const savedLag = Date.now() - JSON.parse(localStorage.getItem(SAVE_KEY)).last;
    hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    const out = { whileHidden, savedLagH: savedLag / 3600000, credited: (state.run.clock - c0) / 3600, dialogs, modal: document.getElementById('modalbox').textContent };
    delete document.hidden; window.openModal = realOpen; return out; });
  ok(hid.whileHidden.stepped === 0 && hid.whileHidden.dialogs === 0, 'hidden tab: 600 timer wake-ups step nothing and open no dialog');
  ok(Math.abs(hid.savedLagH - 10.1667) < 0.01, 'a save made while hidden records the time the simulation reached (' + hid.savedLagH.toFixed(2) + 'h ago), not now');
  ok(Math.abs(hid.credited - 18.5) < 0.001 && hid.dialogs === 1 && /Away 10\.2 h\. Up to 8 h counts/.test(hid.modal) && /counted as 18\.5 h/.test(hid.modal), 'on return the whole 10.17h arrives as one capped gap (8h, rested to 18.5h): ' + hid.credited.toFixed(3) + 'h credited, ' + hid.dialogs + ' dialog');
  await page.evaluate(() => closeModal());

  // --- old (v1) save tolerated and migrated; short gap credited (L1)
  await page.evaluate(() => { const old = { seed: 12345, res: { gold: 5e6, food: 100000, wood: 1000, stone: 1000, iron: 1000 }, pop: 400, exp: 2,
      tiles: { '5,5': { b: 'hall', l: 4 }, '5,4': { b: 'cottage', l: 8 }, '4,5': { b: 'farm', l: 6 }, '6,5': { b: 'smith', l: 3 }, '5,6': { b: 'nonsense', l: 2 } },
      research: { axes: 1, tithes: 1 }, starving: false, buffUntil: Date.now() + 1e6, quest: 19, crowns: 19, runGold: 3e6, last: Date.now() - 30000,
      stats: { clicks: 10, totalGold: 1.02e7, merchants: 2, prestiges: 1, built: 40, started: Date.now() - 1e7 } };
    ui.paused = true; localStorage.setItem(SAVE_KEY, JSON.stringify(old)); });
  await page.reload(); await page.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile'));
  const mig = await page.evaluate(() => ({ v: state.v, decree: state.meta.decree, crowns: state.meta.crowns, bonus: state.meta.bonusCrowns, pend: pendingCrowns(), cap: calc.cap, tiles: Object.keys(state.run.tiles).length, pop: state.run.pop, clock: Math.round(state.run.clock), fest: state.run.buffUntil !== undefined, terrain: (() => { const g = frontierRing(embedInner(genTerrainLegacy(12345)), 12345); for (let x = 0; x < 13; x++) for (let y = 0; y < 13; y++) if (!state.run.tiles[x + ',' + y] && g[x][y] !== state.run.terrain[x][y]) return false; return true; })(), modal: !document.getElementById('modal').hidden, notes: document.getElementById('modalbox').textContent }));
  ok(mig.v === 9 && mig.decree === 'coffers' && mig.crowns === 19 && mig.bonus === 0 && mig.pend >= 0 && mig.tiles === 4 && mig.terrain && !mig.fest && mig.modal && /1 building in this save was not recognised/.test(mig.notes) && /predates the rebalance/.test(mig.notes) && /The trades now eat/.test(mig.notes), 'v1 save migrated, and what changed is said in the welcome-back dialog ' + JSON.stringify(mig));
  ok(mig.clock >= 29 && mig.clock <= 33 && !/Away/.test(mig.notes), 'a 30s reload gap is credited without an away summary (' + mig.clock + 's)');
  await page.evaluate(() => closeModal());
  const stored = await page.evaluate(() => { save(); const s = JSON.parse(localStorage.getItem(SAVE_KEY)); return { v: s.v, grid: Array.isArray(s.run.terrain) && s.run.terrain.length === 13, decree: s.meta.decree, keys: Object.keys(s).sort().join() }; });
  ok(stored.v === 9 && stored.grid && stored.decree === 'coffers' && stored.keys === 'last,meta,run,v', 'new saves carry a version, the terrain grid and the decree id ' + JSON.stringify(stored));
  ok(errs.length === 0, 'mobile: no console errors ' + JSON.stringify(errs));

  // --- corrupt / hostile stored saves fall back to a fresh game and keep a copy
  for (const [name, raw] of [['truncated JSON', '{"tiles":5,"res":'], ['wrong shape', '{"v":2,"meta":5,"run":[]}'], ['newer version', '{"v":99,"meta":{},"run":{}}'], ['legacy exp:9', JSON.stringify({ seed: 1, exp: 9, res: {}, tiles: {} })]]) {
    await page.evaluate(raw => { ui.paused = true; localStorage.setItem(SAVE_KEY, raw); }, raw);
    await page.reload(); await page.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile'));
    const r = await page.evaluate(() => ({ hall: hallLevel(), tiles: document.querySelectorAll('.tile').length, backup: localStorage.getItem(BACKUP_KEY), exp: state.run.exp }));
    ok(r.hall === 1 && r.tiles >= 25 && errs.length === 0 && (name === 'legacy exp:9' ? r.exp === 3 && r.tiles === 121 : r.backup === raw), name + ': game still playable ' + JSON.stringify({ tiles: r.tiles, exp: r.exp, backedUp: r.backup === raw }));
  }
  // --- failed writes are reported, "Saved." only on success
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('quota'); }; ui.tab = 'realm'; render(); document.getElementById('toasts').innerHTML = ''; document.querySelector('#panel [data-act="save"]').click(); });
  const tt = await page.evaluate(() => document.getElementById('toasts').textContent);
  ok(/Saving failed/.test(tt) && !/Saved/.test(tt), 'failed save is reported and not announced as saved');

  // --- two tabs: the older one pauses
  const ctx2 = await br.newContext({ viewport: { width: 390, height: 844 } });
  const a = await ctx2.newPage(), b = await ctx2.newPage(); const e3 = []; watch(a, e3); watch(b, e3);
  await a.goto(URL); await a.waitForFunction(() => typeof state === 'object'); await b.goto(URL); await a.waitForFunction(() => ui.paused);
  const two = { a: await a.evaluate(() => ({ paused: ui.paused, modal: document.getElementById('modalbox').textContent })), b: await b.evaluate(() => ui.paused) };
  ok(two.a.paused && !two.b && /another tab/.test(two.a.modal) && e3.length === 0, 'opening a second tab pauses the first: ' + JSON.stringify(two.a.paused));
  await a.keyboard.press('Escape'); ok(await a.evaluate(() => !document.getElementById('modal').hidden), 'the paused-tab dialog cannot be dismissed');
  await ctx2.close(); await ctx.close();

  // --- a real phone viewport: iPhone 13 shows 390x664 once Safari's bars are counted (review R1, R2)
  const ph = await br.newContext({ ...devices['iPhone 13'], reducedMotion: 'reduce' }); const p3 = await ph.newPage(); const e4 = []; watch(p3, e4);
  await p3.goto(URL); await p3.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile')); await fresh(p3);
  const cdp = await ph.newCDPSession(p3);
  const vp = await p3.evaluate(() => ({ w: innerWidth, h: innerHeight })); ok(vp.w === 390 && vp.h === 664, 'phone viewport is ' + vp.w + 'x' + vp.h);
  // The phone shell: nothing scrolls the page, and the map, Collect Taxes, the bar and the tab row are all on screen.
  const reach = sel => p3.evaluate(sel => { const b = document.querySelector(sel); if (!b) return null; const r = b.getBoundingClientRect(), top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height), inView: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth, hit: !!top && b.contains(top), text: b.textContent.trim().replace(/\s+/g, ' ') }; }, sel);
  const still = () => p3.evaluate(() => { scrollTo(0, 500); const y = scrollY; scrollTo(0, 0); return { docH: document.documentElement.scrollHeight, bodyH: document.body.scrollHeight, vh: innerHeight, y, w: document.documentElement.scrollWidth }; });
  const noScroll = d => d.docH <= d.vh + 1 && d.bodyH <= d.vh + 1 && d.y === 0 && d.w <= 390;
  let doc = await still();
  ok(noScroll(doc), 'on load the document cannot scroll ' + JSON.stringify(doc));
  const onLoad = { map: await reach('#mapscroll'), tax: await reach('#clicker'), bar: await reach('#bbrow .bb[data-id="cottage"]'), tabs: {} };
  for (const t of ['build', 'research', 'decrees', 'realm']) onLoad.tabs[t] = await reach('#tabs [data-id="' + t + '"]');
  ok(onLoad.map.inView && onLoad.map.w === onLoad.map.h && onLoad.tax.inView && onLoad.tax.hit && onLoad.tax.h >= 44 && onLoad.bar.inView && onLoad.bar.hit, 'on load the whole square map, Collect Taxes and the build list are on screen ' + JSON.stringify({ map: onLoad.map, tax: onLoad.tax, bar: onLoad.bar }));
  ok(Object.values(onLoad.tabs).every(t => t && t.inView && t.hit && t.h >= 44) && onLoad.tabs.realm.bottom === 664, 'the four tabs form a row along the bottom, each at least 44px tall ' + JSON.stringify(onLoad.tabs.realm));
  ok(await p3.evaluate(() => getComputedStyle(document.getElementById('panel')).display === 'none' && document.getElementById('inspector').parentNode.id === 'strip'), 'the panel starts closed and the inspector sits under the map');
  const goal = await p3.evaluate(() => { const g = document.querySelector('#inspector .goal'), w = document.querySelector('#inspector .welcome'); return { text: g && g.textContent, shown: g && getComputedStyle(g).display !== 'none', welcome: getComputedStyle(w).display }; });
  ok(goal.shown && /A Roof Overhead/.test(goal.text) && goal.welcome === 'none', 'with nothing selected the inspector shows the current decree: "' + goal.text + '"');
  await shot(p3, 'shot-390x664-fresh-closed.png');
  const c1 = await p3.evaluate(() => state.meta.stats.clicks); await p3.tap('#clicker'); await settle(p3);
  ok(await p3.evaluate(() => state.meta.stats.clicks) === c1 + 1, 'Collect Taxes works with one tap from the map');
  // every tab: one tap opens its sheet over the map, content on screen, the page still does not scroll
  const wanted = { build: '.card[data-id="cottage"]', research: '.card[data-act="research"]', decrees: '[data-act="claim"]', realm: '[data-act="prestige"]' };
  for (const t of ['build', 'research', 'decrees', 'realm']) {
    await p3.tap('#tabs [data-id="' + t + '"]'); await settle(p3);
    const sh = await p3.evaluate(sel => { const p = document.getElementById('panel'), r = p.getBoundingClientRect(), tabs = document.getElementById('tabs').getBoundingClientRect(), res = document.getElementById('res').getBoundingClientRect(), el = p.querySelector(sel);
      el.scrollIntoView({ block: 'nearest' }); const e = el.getBoundingClientRect(), hit = document.elementFromPoint(e.left + e.width / 2, e.top + e.height / 2);
      return { open: ui.sheet, on: document.querySelector('#tabs .on').dataset.id, top: Math.round(r.top), bottom: Math.round(r.bottom), tabsTop: Math.round(tabs.top), resBottom: Math.round(res.bottom), head: p.querySelector('.sheethead').textContent.trim(), scrolls: p.scrollHeight > p.clientHeight, panelY: p.scrollTop,
        elTop: Math.round(e.top), elBottom: Math.round(e.bottom), hit: !!hit && el.contains(hit), mapShowing: Math.round(r.top - document.getElementById('mapscroll').getBoundingClientRect().top) }; }, '#panel ' + wanted[t]);
    doc = await still();
    ok(sh.open && sh.on === t && sh.bottom === sh.tabsTop && sh.top >= sh.resBottom + 80 && sh.mapShowing >= 80 && sh.elTop >= sh.top && sh.elBottom <= sh.bottom && sh.hit && noScroll(doc), t + ' tab: the sheet opens above the tab row, its main control is reachable inside it, part of the map stays in view, the page does not scroll ' + JSON.stringify(sh));
    if (t === 'realm') { ok(sh.scrolls, 'the Realm panel is longer than the sheet and scrolls inside it'); await shot(p3, 'shot-390x664-fresh-sheet.png'); }
  }
  await p3.tap('#tabs [data-id="realm"]'); await settle(p3);
  ok(await p3.evaluate(() => !ui.sheet && getComputedStyle(document.getElementById('panel')).display === 'none'), 'tapping the open tab again closes the sheet');
  await p3.tap('#tabs [data-id="research"]'); await settle(p3); await p3.tap('#panel [data-act="closeSheet"]'); await settle(p3);
  ok(await p3.evaluate(() => !ui.sheet), 'the sheet has its own close button');
  await p3.tap('#tabs [data-id="decrees"]'); await settle(p3); await p3.keyboard.press('Escape'); await settle(p3);
  ok(await p3.evaluate(() => !ui.sheet), 'Esc closes the sheet');
  await p3.tap('#tabs [data-id="decrees"]'); await settle(p3);
  const seen = await p3.evaluate(() => { const top = document.getElementById('panel').getBoundingClientRect().top; return [...document.querySelectorAll('.tile')].map(t => t.getBoundingClientRect()).filter(r => r.bottom <= top - 4).map(r => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 }))[0]; });
  await p3.touchscreen.tap(seen.x, seen.y); await settle(p3);
  ok(await p3.evaluate(() => !ui.sheet && !!ui.sel.tile), 'tapping a tile above the sheet selects it and closes the sheet');
  await p3.evaluate(() => { ui.sel = {}; render(); ui.barTapAt = -Infinity; });
  await p3.tap('#bbrow .bb[data-id="farm"]'); await settle(p3);
  const picked = await p3.evaluate(() => { const i = document.getElementById('inspector').getBoundingClientRect(), c = document.getElementById('clicker').getBoundingClientRect(), b = document.getElementById('buildbar').getBoundingClientRect();
    return { lead: document.querySelector('#inspector .lead').textContent, bottom: Math.round(i.bottom), clickerBottom: Math.round(c.bottom), bar: Math.round(b.top), info: document.getElementById('bbinfo').textContent }; });
  ok(/Farm/.test(picked.lead) && /Farm/.test(picked.info) && picked.bottom <= picked.bar && picked.clickerBottom <= picked.bar, 'with a building picked the inspector describes it, wholly above the bar, as is Collect Taxes ' + JSON.stringify(picked));
  await p3.evaluate(() => { ui.sel = {}; render(); ui.barTapAt = -Infinity; }); // forget the Farm tap: the next bar tap is not a double tap
  // R1: tile actions are reachable without scrolling
  await p3.evaluate(() => { state.run.res = { gold: 5000, food: 500, wood: 5000, stone: 5000, iron: 0 }; render(); });
  await p3.tap('.tile.hall'); await settle(p3);
  let up = await reach('#buildbar [data-act="up"]');
  ok(up && up.inView && up.hit && up.h >= 44 && /Raise a Manor/.test(up.text) && await p3.evaluate(() => scrollY) === 0, 'tap the hall: "Raise a Manor" is on screen in the bottom bar, unobscured, no scrolling ' + JSON.stringify(up));
  await p3.tap('#buildbar [data-act="up"]'); await settle(p3);
  ok(await p3.evaluate(() => hallLevel()) === 2, 'tapping it upgrades the hall');
  await p3.tap('#buildbar [data-act="deselect"]'); await settle(p3);
  ok(await p3.evaluate(() => !ui.sel.tile && !!document.querySelector('#bbrow .bb[data-act="pick"]')), 'Close returns the bar to the build list');
  await p3.evaluate(() => { const run = state.run; run.exp = 3; run.tiles[HALL_KEY].level = 5; run.res = { gold: 1e9, food: 1e6, wood: 1e9, stone: 1e9, iron: 1e9 }; run.tiles['7,6'] = { kind: 'building', id: 'smith' }; run.levels.smith = 4; run.terrain[7][6] = 'plain'; ui.mapN = 0; render(); });
  await settle(p3); await p3.tap('.tile[data-id="7,6"]'); await settle(p3);
  up = await reach('#buildbar [data-act="upkind"]'); const dem = await reach('#buildbar [data-act="demolish"]');
  const info = await p3.evaluate(() => document.getElementById('bbinfo').textContent.replace(/\s+/g, ' ').trim());
  ok(up && up.inView && up.hit && /^Upgrade all to level 5/.test(up.text) && /(output ×3|gold [+-][\d.]+\/s) · food ×2/.test(up.text) && /Blacksmith level 4 · 1 standing/.test(info) && dem && dem.inView && dem.hit && await p3.evaluate(() => scrollY) === 0, 'tap a Blacksmith on the 11x11 map: Upgrade all and Demolish are on screen in the bar ' + JSON.stringify({ up, dem, info }));
  await p3.tap('#buildbar [data-act="upkind"]'); await settle(p3);
  ok(await p3.evaluate(() => kindLevel('smith')) === 5, 'tapping it in the bar upgrades the Blacksmiths');
  await p3.evaluate(() => { state.run.tiles['7,7'] = { kind: 'building', id: 'cottage' }; state.run.levels.cottage = 2; state.run.terrain[7][7] = 'plain'; ui.sel = { tile: '7,7' }; render(); });
  up = await reach('#buildbar [data-act="upkind"]');
  const fits = await p3.evaluate(() => { const b = document.querySelector('#bbrow [data-act="upkind"]'), r = b.getBoundingClientRect(); return { right: r.right <= innerWidth, kids: [...b.children].every(c => c.getBoundingClientRect().right <= r.right + 1 && c.getBoundingClientRect().bottom <= r.bottom + 1) }; });
  ok(up && up.inView && /^Upgrade all to level 3/.test(up.text) && /\+5 housing/.test(up.text) && fits.right && fits.kids, 'a Cottage upgrade says what the level adds, inside its button: "' + (up && up.text) + '" ' + JSON.stringify(fits));
  await shot(p3, 'shot-390x664-tile.png');
  // a double tap on Close must not fall through to the build button that takes its place
  const dbl = await p3.evaluate(() => { ui.sel = { tile: '7,7' }; render();
    const c = document.querySelector('#buildbar [data-act="deselect"]'), r = c.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    c.click(); const under = document.elementFromPoint(x, y).closest('[data-act]'); under.click();
    return { x, y, act: under.dataset.act, id: under.dataset.id, tile: ui.sel.tile, build: ui.sel.build }; });
  ok(dbl.act === 'pick' && !dbl.tile && !dbl.build, 'second tap of a double tap on Close lands on "' + dbl.id + '" and is ignored');
  await p3.waitForTimeout(400); await p3.touchscreen.tap(dbl.x, dbl.y); await settle(p3);
  ok(await p3.evaluate(() => ui.sel.build) === dbl.id, 'the same button works once the bar has settled');
  await p3.evaluate(() => { ui.sel = {}; render(); });
  // M1: with the next hall within reach, the phone's Upgrade button says what the purchase does to the wait
  await fresh(p3);
  const barHint = await p3.evaluate(() => { const run = state.run; run.tiles[HALL_KEY].level = 2;
    for (const [k, id, lv] of [['5,6', 'cottage', 4], ['7,6', 'cottage', 4], ['6,5', 'lumber', 2], ['6,7', 'farm', 4], ['5,5', 'quarry', 2], ['7,7', 'market', 1]]) { run.terrain[+k[0]][+k[2]] = 'plain'; run.tiles[k] = { kind: 'building', id }; run.levels[id] = lv; }
    run.pop = 30; run.res.food = 1e5; calc = compute(); const c = upgradeCost(run.tiles[HALL_KEY]);
    for (const r in c) run.res[r] = c[r] - calc.base[r] * 3600; run.res.gold = c.gold - calc.base.gold * 1800; calc = compute();
    ui.sel = { tile: '6,7' }; ui.sheet = false; render();
    const b = document.querySelector('#buildbar .bb.act.wide'), h = b && b.querySelector('.delay, .adds'), r = h && h.getBoundingClientRect(), br = b && b.getBoundingClientRect(), bar = document.getElementById('buildbar').getBoundingClientRect();
    return { staff: calc.staff, wait: hallWait(), text: h && h.textContent, shown: !!h && r.height > 8 && r.width > 40 && r.top >= br.top - 1 && r.bottom <= bar.bottom + 1 && r.right <= innerWidth && getComputedStyle(h).display !== 'none', inRow: getComputedStyle(document.querySelector('#inspector .row') || document.body).display, docH: document.documentElement.scrollHeight, vh: innerHeight }; });
  ok(barHint.staff >= 1 && barHint.wait > 60 && barHint.wait < 12 * 3600 && /(delays the Keep by about|brings the Keep about)/.test(barHint.text || '') && barHint.shown && barHint.docH <= barHint.vh + 1,
    '390x664, Keep within reach: the bar\'s Upgrade button carries the hint and it is on screen ' + JSON.stringify(barHint));
  await p3.evaluate(() => { state.run.pop = 5; calc = compute(); render(); });
  ok(await p3.evaluate(() => calc.staff < 1 && !document.querySelector('#buildbar .bb.act.wide .delay, #buildbar .bb.act.wide .adds')), 'no such estimate while the town is short of hands');
  // The longest Upgrade button: three materials in the cost, a line on what the level does and one on the Palace's wait
  // (a Blacksmith or a Guildhall at a Castle). Every line shows whole, at full height, inside the button and above the tabs.
  for (const id of ['smith', 'guild']) {
    await fresh(p3);
    const longest = await p3.evaluate(id => { const run = state.run; run.exp = 1; run.tiles[HALL_KEY].level = 4;
      const put = [['5,5', 'cottage'], ['5,6', 'cottage'], ['5,7', 'cottage'], ['7,5', 'cottage'], ['6,5', 'farm'], ['7,7', 'mine'], ['7,6', id], ['6,7', 'market']];
      for (const [k, b] of put) { const [x, y] = k.split(',').map(Number); run.terrain[x][y] = 'plain'; run.tiles[k] = { kind: 'building', id: b }; }
      Object.assign(run.levels, { cottage: 12, farm: 8, mine: 1, smith: 1, guild: 1, market: 1 }); calc = compute(); run.pop = calc.cap; run.res.food = 1e7; calc = compute();
      const c = upgradeCost(run.tiles[HALL_KEY]), kc = kindUpgradeCost(id);
      for (const r in c) run.res[r] = Math.max(0, c[r] - calc.base[r] * 3 * 3600); for (const r in kc) run.res[r] = Math.max(run.res[r], kc[r] * 1.01);
      ui.sel = { tile: '7,6' }; ui.sheet = false; render();
      const b = document.querySelector('#buildbar [data-act="upkind"]'), br = b.getBoundingClientRect(), tabs = document.getElementById('tabs').getBoundingClientRect();
      const lines = [...b.children].map(e => { const r = e.getBoundingClientRect(); return { text: e.textContent.trim(), whole: r.top >= br.top - 0.5 && r.bottom <= br.bottom + 0.5 && (getComputedStyle(e).overflow === 'visible' || e.scrollHeight <= e.clientHeight + 1) && r.height >= parseFloat(getComputedStyle(e).fontSize) }; });
      return { mats: Object.keys(kc).length, hint: !!b.querySelector('.delay, .adds'), lines, inView: br.top >= 0 && br.bottom <= tabs.top + 1, docH: document.documentElement.scrollHeight, vh: innerHeight }; }, id);
    ok(longest.mats === 3 && longest.hint && longest.lines.length === 4 && longest.lines.every(l => l.whole) && longest.inView && longest.docH <= longest.vh + 1,
      `390x664, ${id === 'smith' ? 'a Blacksmith' : 'a Guildhall'} at a Castle: the bar's Upgrade button shows its title, three-material cost, effect and Palace line whole ` + JSON.stringify(longest));
  }
  // R2, adapted to the shell: a drag never scrolls the page; the map pans only when it is bigger than its frame
  for (const [exp, n] of [[0, 5], [1, 7]]) {
    await fresh(p3); await p3.evaluate(exp => { state.run.exp = exp; ui.mapN = 0; render(); }, exp); await settle(p3);
    const m = await p3.evaluate(() => { const sc = document.getElementById('mapscroll'), r = sc.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * 0.7, pans: sc.classList.contains('pans'), tiles: document.querySelectorAll('.tile').length, fits: sc.scrollWidth <= sc.clientWidth + 1 && sc.scrollHeight <= sc.clientHeight + 1 }; });
    await drag(cdp, m.x, m.y, 0, -250); await p3.waitForTimeout(200);
    const after = await p3.evaluate(() => ({ y: scrollY, top: document.getElementById('mapscroll').scrollTop, sel: Object.keys(ui.sel).length }));
    ok(!m.pans && m.fits && m.tiles === n * n && after.y === 0 && after.top === 0 && after.sel === 0, n + 'x' + n + ' map fits its frame: a 250px upward drag on it moves nothing and selects nothing ' + JSON.stringify(after));
  }
  await fresh(p3); await p3.evaluate(() => { state.run.exp = 3; state.run.tiles[HALL_KEY].level = 5; state.meta.crowns = 20; state.run.res = { gold: 1e8, food: 1e6, wood: 1e7, stone: 1e6, iron: 1e5 }; ui.mapN = 0; render(); }); await settle(p3);
  doc = await still();
  const lateLoad = { tax: await reach('#clicker'), realm: await reach('#tabs [data-id="realm"]'), bar: await reach('#bbrow .bb[data-id="cottage"]') };
  const lateStrip = await p3.evaluate(() => { const s = document.getElementById('strip').getBoundingClientRect(), i = document.getElementById('inspector').getBoundingClientRect(); return { tax: getComputedStyle(document.getElementById('clicker')).display, strip: Math.round(s.width), inspector: Math.round(i.width) }; });
  ok(noScroll(doc) && lateLoad.realm.inView && lateLoad.realm.hit && lateLoad.bar.inView, 'late game (11x11, Palace): the page still cannot scroll and the bar and the tabs are on screen ' + JSON.stringify(doc));
  ok(lateStrip.tax === 'none' && !lateLoad.tax.hit && lateStrip.inspector >= lateStrip.strip - 2, 'from the Manor on Collect Taxes is gone and the inspector has the whole strip under the map ' + JSON.stringify(lateStrip));
  await shot(p3, 'shot-390x664-late-closed.png');
  await p3.tap('#tabs [data-id="research"]'); await settle(p3);
  const lateSheet = await p3.evaluate(() => { const p = document.getElementById('panel'); p.scrollTop = p.scrollHeight; const last = p.querySelector('.card[data-act="rep"][data-id="monument"]').getBoundingClientRect(), r = p.getBoundingClientRect();
    return { scrollable: p.scrollHeight > p.clientHeight + 100, scrolled: p.scrollTop > 100, lastIn: last.top >= r.top && last.bottom <= r.bottom, y: scrollY }; });
  ok(lateSheet.scrollable && lateSheet.scrolled && lateSheet.lastIn && lateSheet.y === 0, 'late Research: the long list scrolls inside the sheet down to the last repeatable upgrade ' + JSON.stringify(lateSheet));
  await p3.evaluate(() => { document.getElementById('panel').scrollTop = 0; }); await shot(p3, 'shot-390x664-late-sheet.png');
  await p3.evaluate(() => { ui.sel = {}; ui.sheet = false; render(); }); await settle(p3);
  const big = await p3.evaluate(() => { const sc = document.getElementById('mapscroll'), r = sc.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, pans: sc.classList.contains('pans'), left: sc.scrollLeft }; });
  await drag(cdp, big.x, big.y, -60, 0); await p3.waitForFunction(() => { const sc = document.getElementById('mapscroll'), v = sc.scrollLeft; return new Promise(r => setTimeout(() => r(sc.scrollLeft === v), 150)); });
  const panned = await p3.evaluate(() => ({ left: document.getElementById('mapscroll').scrollLeft, y: scrollY }));
  ok(big.pans && panned.left > big.left + 30 && panned.y === 0, '11x11 map: a sideways drag pans the map (' + big.left + ' -> ' + panned.left + ') and not the page');
  await p3.evaluate(() => { const sc = document.getElementById('mapscroll'); sc.scrollTop = sc.scrollHeight; }); await settle(p3);
  await drag(cdp, big.x, big.y, 0, -250); await p3.waitForTimeout(250);
  const chained = await p3.evaluate(() => scrollY);
  ok(chained === 0, '11x11 map at its bottom edge: an upward drag does not move the page (' + chained + 'px)');
  // a very short screen (keyboard up, split view): the map frame gets shorter and pans; everything else stays put
  await fresh(p3); await p3.setViewportSize({ width: 390, height: 480 }); await settle(p3);
  const short = await p3.evaluate(() => { const sc = document.getElementById('mapscroll'), c = document.getElementById('clicker').getBoundingClientRect(), t = document.getElementById('tabs').getBoundingClientRect();
    return { docH: document.documentElement.scrollHeight, vh: innerHeight, frameW: sc.clientWidth, frameH: sc.clientHeight, pans: sc.classList.contains('pans'), canPan: sc.scrollHeight > sc.clientHeight, tile: Math.round(document.querySelector('.tile').getBoundingClientRect().height), taxIn: c.top >= 0 && c.bottom <= innerHeight, tabsBottom: Math.round(t.bottom) }; });
  ok(short.docH <= short.vh + 1 && short.frameH < short.frameW && short.frameH >= 120 && short.pans && short.canPan && short.tile >= 40 && short.taxIn && short.tabsBottom === 480, 'at 390x480 the map frame shrinks and pans, tiles keep their size, Collect Taxes and the tabs stay on screen ' + JSON.stringify(short));
  // U1: the grid is sized to the frame's shorter side, so a small map is whole on short and sideways phones too
  const mapFit = () => p3.evaluate(() => { const sc = document.getElementById('mapscroll'), f = sc.getBoundingClientRect(), g = document.getElementById('map').getBoundingClientRect(), ts = [...document.querySelectorAll('.tile')].map(t => t.getBoundingClientRect());
    const R = id => { const r = document.getElementById(id).getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), h: Math.round(r.height) }; };
    const goal = document.querySelector('#inspector .goal'), gr = goal && goal.getBoundingClientRect(), lh = goal && parseFloat(getComputedStyle(goal).lineHeight), ins = document.getElementById('inspector');
    return { docH: document.documentElement.scrollHeight, docW: document.documentElement.scrollWidth, vw: innerWidth, vh: innerHeight, pans: sc.classList.contains('pans'), frame: [Math.round(f.width), Math.round(f.height)], grid: [Math.round(g.width), Math.round(g.height)],
      tile: [Math.round(ts[0].width), Math.round(ts[0].height)], font: parseFloat(getComputedStyle(document.querySelector('.tile')).fontSize), inside: ts.every(r => r.left >= f.left - .5 && r.right <= f.right + .5 && r.top >= f.top - .5 && r.bottom <= f.bottom + .5),
      strip: R('strip'), tax: R('clicker'), bar: R('buildbar'), tabs: R('tabs'), map: R('mapscroll'),
      goalLines: goal ? +(gr.height / lh).toFixed(2) : null, goalCut: goal ? goal.scrollHeight > goal.clientHeight + 1 : null, goalInside: goal ? gr.bottom <= ins.getBoundingClientRect().bottom - 2 && ins.scrollHeight <= ins.clientHeight + 1 : null }; });
  const wholeLines = f => f.goalInside && Math.abs(f.goalLines - Math.round(f.goalLines)) < 0.05;
  const onScreen = f => f.docH <= f.vh + 1 && f.docW <= f.vw && f.tax.top >= 0 && f.tax.bottom <= f.vh && f.tax.right <= f.vw && f.tabs.bottom === f.vh && f.bar.bottom <= f.tabs.top + 1;
  for (const [w, h] of [[375, 553], [360, 560]]) {
    await p3.setViewportSize({ width: w, height: h }); await fresh(p3); await settle(p3);
    const f = await mapFit();
    ok(!f.pans && f.inside && f.grid[0] === f.grid[1] && f.tile[0] >= 40 && f.tile[0] === f.tile[1] && f.map.bottom <= f.strip.top && onScreen(f), w + 'x' + h + ', new game: the whole 5x5 map is in its frame without panning, square tiles, controls on screen ' + JSON.stringify({ frame: f.frame, grid: f.grid, tile: f.tile, strip: f.strip.h }));
    ok(wholeLines(f) && f.goalLines <= 2 && f.goalCut, w + 'x' + h + ': the decree line under the map is clamped to ' + f.goalLines + ' whole lines with an ellipsis, not cut mid-line');
  }
  { // 360px wide, mid-game: the longest upgrade button (three materials, effect, hall hint) stays inside the screen
    const w360 = await p3.evaluate(() => { const run = state.run; run.exp = 2; run.tiles[HALL_KEY].level = 4; run.res = { gold: 9e12, food: 1e6, wood: 9e12, stone: 9e12, iron: 9e12 }; run.pop = 200;
      run.terrain[5][6] = 'plain'; run.tiles['5,6'] = { kind: 'building', id: 'lumber' }; run.levels.lumber = 12; run.terrain[7][6] = 'plain'; run.tiles['7,6'] = { kind: 'building', id: 'mine' }; run.levels.mine = 9;
      ui.mapN = 0; ui.sheet = false; const out = [];
      for (const k of ['5,6', '7,6']) { ui.sel = { tile: k }; render(); const b = document.querySelector('#bbrow [data-act="upkind"]'), r = b.getBoundingClientRect(), info = document.getElementById('bbinfo').getBoundingClientRect();
        const lbl = b.querySelector('b'), bi = document.getElementById('bbinfo');
        out.push({ k, docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight, right: Math.round(r.right), kids: [...b.children].every(c => c.getBoundingClientRect().right <= r.right + 1), info: Math.round(info.right), text: b.textContent.replace(/\s+/g, ' ').slice(0, 60),
          label: lbl.textContent, labelWhole: lbl.scrollWidth <= lbl.clientWidth, title: bi.querySelector('b').textContent.trim(), infoWhole: bi.scrollWidth <= bi.clientWidth }); }
      ui.sel = {}; render(); return { vw: innerWidth, vh: innerHeight, out }; });
    ok(w360.out.every(o => o.docW <= w360.vw && o.docH <= w360.vh + 1 && o.right <= w360.vw && o.kids && o.info <= w360.vw), '360x560 mid-game: a selected building\'s upgrade button and info line fit the screen ' + JSON.stringify(w360));
    const lumber = w360.out[0];
    ok(lumber.label === 'Upgrade all to level 13' && lumber.labelWhole && /Lumber Camp/.test(lumber.title) && lumber.infoWhole, '360px, Lumber Camp at level 12: the bar label shows the whole target level and the kind is named once, above it, uncut ' + JSON.stringify(lumber));
  }
  { // a selected building on a phone: the bar names it once; the strip holds only its numbers and does not cut a line under the bar
    const insp = [];
    for (const [w, h] of [[390, 844], [360, 640]]) {
      await p3.setViewportSize({ width: w, height: h }); await settle(p3);
      insp.push(await p3.evaluate(([w, h]) => { const run = state.run, out = [];
        run.terrain[6][7] = 'plain'; run.tiles['6,7'] = { kind: 'building', id: 'quarry' }; run.levels.quarry = 2; run.terrain[5][5] = 'plain'; run.tiles['5,5'] = { kind: 'building', id: 'cottage' };
        for (const k of ['5,6', '7,6', '6,7', '5,5']) { ui.sel = { tile: k }; ui.sheet = false; render(); const ins = document.getElementById('inspector'), h3 = ins.querySelector('h3'), note = ins.querySelector('.kindnote');
          out.push({ k, id: run.tiles[k].id, name: BUILDINGS[run.tiles[k].id].name, h3: h3 ? getComputedStyle(h3).display : null, note: note ? getComputedStyle(note).display : null, fits: ins.scrollHeight <= ins.clientHeight + 1, sh: ins.scrollHeight, ch: ins.clientHeight,
            title: document.querySelector('#bbinfo b').textContent.trim(), text: ins.innerText.replace(/\s+/g, ' ') }); }
        ui.sel = {}; render(); return { size: w + 'x' + h, out }; }, [w, h]));
      await shot(p3, `shot-${w}x${h}-inspector.png`);
    }
    ok(insp.every(s => s.out.every(o => o.h3 === 'none' && o.note === 'none' && o.title.includes(o.name))), 'phone: a selected building is named once (in the bar), not again in the strip ' + JSON.stringify(insp.map(s => s.out.map(o => [o.id, o.h3, o.title]))));
    ok(insp.every(s => s.out.every(o => o.fits)), 'phone, 390x844 and 360x640: the strip shows a selected building\'s numbers whole, nothing hidden under the bar ' + JSON.stringify(insp.map(s => [s.size, s.out.map(o => [o.id, o.sh, o.ch, o.text])])));
    // build list: the kind level on the bar buttons and the cards, and a tip on where upgrades are until the first one
    const bl = await p3.evaluate(() => { state.meta.stats.upgrades = 0; ui.sel = {}; ui.sheet = false; render();
      const badge = id => { const e = document.querySelector(`#bbrow .bb[data-id="${id}"] .lv`); return e ? e.textContent : null; };
      const out = { quarryBadge: badge('quarry'), farmBadge: badge('farm') };
      ui.tab = 'build'; ui.sheet = true; render(); const card = document.querySelector('#panel .card[data-id="quarry"]'), note = card.querySelector('.lvnote'), tip = document.querySelector('#panel .uptip');
      Object.assign(out, { name: card.querySelector('.nm').textContent.replace(/\s+/g, ' ').trim(), note: note && note.getBoundingClientRect().height > 0 ? note.textContent : null, tip: tip ? tip.textContent : null });
      const run = state.run; for (const r in run.res) run.res[r] = 1e13; upgradeKind('quarry'); render(); out.tipAfter = !!document.querySelector('#panel .uptip'); ui.sheet = false; render(); return out; });
    ok(bl.quarryBadge === '2' && bl.farmBadge === null && /Quarry ×\d+ · level 2/.test(bl.name) && bl.note === 'New ones are built at level 2.', 'phone build list: the bar button and the card show a kind\'s level above 1, and the card says new ones come at that level ' + JSON.stringify(bl));
    ok(/tap one of your buildings on the map/.test(bl.tip || '') && !bl.tipAfter, 'until the first kind upgrade the Build list says upgrades are made by tapping a building; afterwards the tip is gone ' + JSON.stringify(bl));
  }
  await p3.setViewportSize({ width: 664, height: 340 }); await fresh(p3); await settle(p3);
  let land = await mapFit();
  ok(!land.pans && land.inside && land.grid[0] === land.grid[1] && land.tile[0] >= 40 && land.tile[0] === land.tile[1] && land.font < land.tile[0] * 0.7, '664x340 (phone on its side), new game: the whole map is in its frame, square tiles with icons that fit ' + JSON.stringify({ frame: land.frame, grid: land.grid, tile: land.tile, font: land.font }));
  ok(onScreen(land) && land.strip.left >= land.map.right && land.bar.left >= land.map.right && land.tabs.left >= land.map.right && wholeLines(land), '664x340: the strip, bar and tabs stack to the right of the map, nothing scrolls ' + JSON.stringify({ map: land.map, strip: land.strip, bar: land.bar, tabs: land.tabs }));
  await p3.tap('#tabs [data-id="realm"]'); await settle(p3);
  const landSheet = await p3.evaluate(() => { const p = document.getElementById('panel'), b = p.querySelector('[data-act="prestige"]'); b.scrollIntoView({ block: 'nearest' }); const r = p.getBoundingClientRect(), e = b.getBoundingClientRect(), hit = document.elementFromPoint(e.left + e.width / 2, e.top + e.height / 2);
    return { top: Math.round(r.top), left: Math.round(r.left), resBottom: Math.round(document.getElementById('res').getBoundingClientRect().bottom), mapRight: Math.round(document.getElementById('mapscroll').getBoundingClientRect().right), hit: !!hit && b.contains(hit), docH: document.documentElement.scrollHeight }; });
  ok(landSheet.top >= landSheet.resBottom && landSheet.left >= landSheet.mapRight && landSheet.hit && landSheet.docH <= 341, '664x340: a sheet opens beside the map, under the resource bar, with its button reachable ' + JSON.stringify(landSheet));
  await p3.evaluate(() => { ui.sheet = false; state.run.exp = 3; ui.mapN = 0; render(); }); await settle(p3);
  land = await mapFit();
  ok(land.pans && land.tile[0] === 40 && land.tile[1] === 40 && onScreen(land), '664x340, 11x11 map: tiles stay 40px square and the map pans ' + JSON.stringify({ frame: land.frame, grid: land.grid }));
  // the strip under the map has one height whatever is selected, so the map never jumps; a tall phone gives the rest to the map
  await p3.setViewportSize({ width: 390, height: 844 }); await fresh(p3); await settle(p3);
  const idle = await mapFit(); await p3.evaluate(() => { ui.barTapAt = -Infinity; }); await p3.tap('#bbrow .bb[data-id="farm"]'); await settle(p3);
  const pick = await mapFit(); await p3.tap('.tile.hall'); await settle(p3);
  const tsel = await mapFit();
  ok(idle.strip.h <= 100 && pick.strip.h === idle.strip.h && tsel.strip.h === idle.strip.h && pick.map.top === idle.map.top && tsel.map.top === idle.map.top && tsel.frame[0] === idle.frame[0] && !idle.pans && onScreen(tsel),
    '390x844: the strip is ' + idle.strip.h + 'px idle, with a building picked and with a tile selected, and the map does not move ' + JSON.stringify({ map: idle.map, strip: idle.strip }));
  await p3.evaluate(() => { ui.sel = {}; state.run.exp = 3; ui.mapN = 0; render(); }); await settle(p3);
  const tall = await mapFit();
  ok(tall.frame[1] >= 480 && tall.frame[1] > tall.frame[0] && tall.grid[1] <= tall.frame[1] && onScreen(tall), '390x844, 11x11 map: the frame is taller than wide (' + tall.frame.join('x') + ') and shows every row; only sideways panning is left');
  await p3.setViewportSize({ width: 390, height: 664 }); await settle(p3);
  await fresh(p3); await p3.evaluate(() => { state.run.exp = 3; ui.mapN = 0; render(); }); await settle(p3);
  // S1: a resize (address bar showing or hiding) must not recentre a panned map
  const keptPan = await p3.evaluate(() => { const sc = document.getElementById('mapscroll'); sc.scrollLeft = 0; sc.scrollTop = 0;
    window.dispatchEvent(new Event('resize')); render(); return { left: sc.scrollLeft, top: sc.scrollTop, pans: sc.classList.contains('pans') }; });
  ok(keptPan.pans && keptPan.left === 0 && keptPan.top === 0, "resize keeps the map where it was panned to " + JSON.stringify(keptPan));
  await p3.setViewportSize({ width: 390, height: 720 }); await settle(p3);
  const kept2 = await p3.evaluate(() => { const sc = document.getElementById('mapscroll'); return { left: sc.scrollLeft, top: sc.scrollTop }; });
  ok(kept2.left === 0 && kept2.top === 0, 'a real viewport height change (664 -> 720) keeps it too ' + JSON.stringify(kept2));
  await p3.setViewportSize({ width: 390, height: 664 });
  const grown = await p3.evaluate(() => { state.run.exp = 2; render(); const sc = document.getElementById('mapscroll'); return { left: sc.scrollLeft, max: sc.scrollWidth - sc.clientWidth }; });
  ok(grown.max > 0 && Math.abs(grown.left - grown.max / 2) <= 1, 'a change of map size still recentres on the hall ' + JSON.stringify(grown));
  ok(e4.length === 0, 'phone: no console errors ' + JSON.stringify(e4));
  await ph.close();

  // --- desktop
  const d = await br.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' }); const p2 = await d.newPage(); const e2 = []; watch(p2, e2);
  await p2.goto(URL); await p2.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile')); await fresh(p2);
  await p2.evaluate(() => { state.run.exp = 3; state.run.tiles[HALL_KEY].level = 5; state.run.res = { gold: 1e8, food: 1e6, wood: 1e7, stone: 1e6, iron: 1e5 }; render(); });
  const dd = await p2.evaluate(() => { const t = document.querySelector('.tile').getBoundingClientRect(), sc = document.getElementById('mapscroll');
    return { bar: getComputedStyle(document.getElementById('buildbar')).display, tw: t.width, scroll: sc.scrollWidth > sc.clientWidth || sc.scrollHeight > sc.clientHeight, hint: !document.getElementById('maphint').hidden, label: document.querySelector('.tile.hall').getAttribute('aria-label') }; });
  ok(dd.bar === 'none' && dd.tw > 45 && !dd.scroll && !dd.hint && dd.label === 'Palace, level 5', 'desktop: no build bar, full map fits without scrolling, tiles labelled ' + JSON.stringify(dd));
  await p2.hover('.tile'); await settle(p2);
  ok(!(await p2.evaluate(() => { const sc = document.getElementById('mapscroll'); return sc.scrollWidth > sc.clientWidth || sc.scrollHeight > sc.clientHeight; })), 'desktop: hovering a corner tile adds no scrollbars');
  const place = () => p2.evaluate(() => ({ host: document.getElementById('inspector').parentNode.id, panel: getComputedStyle(document.getElementById('panel')).display, head: getComputedStyle(document.querySelector('.sheethead')).display, header: getComputedStyle(document.querySelector('header')).display, on: !!document.querySelector('#tabs .on'), canScroll: document.documentElement.scrollHeight > innerHeight }));
  const wideL = await place(); await p2.setViewportSize({ width: 700, height: 900 }); await settle(p2); const narrowL = await place();
  await p2.setViewportSize({ width: 1280, height: 900 }); await settle(p2); const backL = await place();
  ok(wideL.host === 'side' && wideL.panel === 'block' && wideL.head === 'none' && wideL.header !== 'none' && wideL.on && narrowL.host === 'strip' && narrowL.panel === 'none' && !narrowL.canScroll && backL.host === 'side' && backL.panel === 'block',
    'desktop keeps the side panel open with the inspector above it; narrowing the window switches to the phone shell and back ' + JSON.stringify({ wideL, narrowL, backL }));
  ok(e2.length === 0, 'desktop: no console errors ' + JSON.stringify(e2));
  await shot(p2, 'shot-1280.png');

  // --- sprites: every icon is a drawing that exists, and no emoji is left anywhere on screen
  const art = await p2.evaluate(() => {
    const missing = [], emoji = /[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}️]/u, seen = new Set(), text = [];
    const need = [...Object.keys(RESOURCES), ...Object.keys(BUILDINGS), ...Object.keys(TERRAIN).filter(t => t !== 'plain'), ...HALL_TIERS.map((_, i) => 'hall' + (i + 1))];
    for (const id of need) if (!SPRITES[id]) missing.push(id);
    const tables = [RESOURCES, BUILDINGS, HALL_TIERS, TERRAIN].flatMap(t => Object.values(t)).filter(d => d.icon && !d.icon.startsWith('<svg')).map(d => d.name);
    const scan = () => { for (const u of document.querySelectorAll('use')) { const id = u.getAttribute('href'); seen.add(id); if (!document.querySelector(id)) missing.push(id); }
      const t = document.body.innerText; if (emoji.test(t)) text.push(t.match(emoji)[0]); };
    state.run.res = { gold: 1e9, food: 1e9, wood: 1e9, stone: 1e9, iron: 1e9 }; state.meta.crowns = 3; state.run.tiles[HALL_KEY].level = 5; state.run.exp = 3; ui.mapN = 0;
    let i = 0; for (const id of BUILD_ORDER) { state.run.levels[id] = 2; for (let x = 0; x < MAP_SIZE && i >= 0; x++) for (let y = 0; y < MAP_SIZE; y++) if (unlocked(x, y) && state.run.terrain[x][y] === 'plain' && !state.run.tiles[x + ',' + y]) { state.run.tiles[x + ',' + y] = { kind: 'building', id }; x = MAP_SIZE; break; } }
    calc = compute();
    for (const lv of [1, 2, 3, 4, 5, 6, 7]) { state.run.tiles[HALL_KEY].level = lv; state.meta.crowns = lv > 5 ? 80 : 3; calc = compute();
      for (const t of ['build', 'research', 'decrees', 'realm']) { ui.tab = t; ui.sel = {}; render(); scan(); }
      ui.sel = { tile: HALL_KEY }; render(); scan(); }
    const k = Object.keys(state.run.tiles).find(k => state.run.tiles[k].id === 'cottage'); ui.sel = { tile: k }; render(); scan();
    ui.sel = { build: 'farm' }; render(); scan();
    for (const r of [upgrade(HALL_KEY), claimDecree(), expand(), upgradeKind('farm')]) say(r); toast('x', 'warn'); scan();
    state.run.away = 0; catchUp(8 * 3600); scan(); const welcome = !document.getElementById('modal').hidden && !!document.querySelector('#modal use[href="#sp-rest"]'); closeModal(); render();
    const sp = document.querySelector('.tile.built > .sp').getBoundingClientRect(), tl = document.querySelector('.tile.built').getBoundingClientRect();
    return { missing, tables, text, welcome, kinds: seen.size, fit: sp.width > tl.width * 0.6 && sp.width <= tl.width && sp.height <= tl.height };
  });
  ok(!art.missing.length && !art.tables.length && !art.text.length && art.welcome && art.kinds >= 30 && art.fit, 'every resource, terrain, hall level and building has a sprite that resolves, tiles show them at size, and no emoji is on screen (welcome-back dialog included) ' + JSON.stringify(art));
  ok(e2.length === 0, 'sprites: no console errors ' + JSON.stringify(e2));

  // --- the trades: each building says its job; Market, Blacksmith and Guildhall panels say supply, run and what is boosted; it fits 360px
  for (const [w, h] of [[360, 740], [390, 844], [1280, 800]]) {
    const cx = await br.newContext({ viewport: { width: w, height: h }, hasTouch: w < 800, isMobile: w < 800, reducedMotion: 'reduce' }), pg = await cx.newPage(), e3 = []; watch(pg, e3);
    await pg.goto(URL); await pg.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile')); await fresh(pg);
    const got = await pg.evaluate(() => {
      const run = state.run; run.terrain = run.terrain.map(c => c.map(() => 'plain')); run.exp = 1; run.tiles[HALL_KEY].level = 4; run.res = { gold: 1e9, food: 1e7, wood: 1e9, stone: 1e9, iron: 1e6 };
      const put = (k, id) => { run.tiles[k] = { kind: 'building', id }; };
      put('5,5', 'market'); put('5,4', 'guild'); put('5,3', 'smith'); put('4,3', 'mine'); put('7,7', 'farm'); put('7,5', 'cottage'); put('4,5', 'cottage'); put('7,6', 'cottage'); put('6,3', 'tavern');
      calc = compute(); run.pop = calc.cap; ui.mapN = 0; calc = compute();
      const out = {}, docW = () => document.documentElement.scrollWidth;
      for (const id of ['market', 'smith', 'guild', 'farm', 'tavern']) { const k = Object.keys(run.tiles).find(k => run.tiles[k].id === id); ui.sel = { tile: k }; render();
        const ins = document.getElementById('inspector'), job = ins.querySelector('.job'), r = job && job.getBoundingClientRect(), ir = ins.getBoundingClientRect();
        out[id] = { text: ins.innerText.replace(/\s+/g, ' '), job: job ? job.textContent : '', jobFits: !!r && r.right <= ir.right + 1 && r.left >= ir.left - 1, docW: docW() }; }
      ui.sel = { tile: HALL_KEY }; render(); out.hall = document.getElementById('inspector').innerText.replace(/\s+/g, ' ');
      ui.sel = {}; ui.tab = 'build'; ui.sheet = true; render(); out.cards = ['farm', 'market', 'smith', 'guild', 'tavern'].map(id => document.querySelector(`#panel .card[data-id="${id}"] .muted`).textContent);
      out.cardsFit = [...document.querySelectorAll('#panel .card')].every(c => c.scrollWidth <= c.clientWidth + 1); out.docW = docW();
      out.tips = [...document.querySelectorAll('#res .chip')].map(c => c.title).filter(t => /Trades eat|Forges use/.test(t));
      return out; });
    const W = w;
    ok(/Turns spare food into gold/.test(got.market.job) && ['market', 'smith', 'guild'].every(id => /Fed: \d+%/.test(got[id].text)) && /Running at \d+%/.test(got.smith.text) && /Boosting 1 Market and 1 Blacksmith by \+100%/.test(got.guild.text) && /Feeds the town/.test(got.farm.job)
      && /Feeding <?b?>?1 Blacksmith/.test(got.tavern.text) && /33% less food/.test(got.tavern.text) && /33% less food \(Tavern\)/.test(got.smith.text) && !/Tavern\)/.test(got.market.text) && /Feeds the trades/.test(got.tavern.job),
      `${W}px: each building panel states its job; the trades how well they are fed, the Blacksmith its run, the Guildhall what it boosts, the Tavern what it feeds ` + JSON.stringify([got.market.text, got.smith.text, got.guild.text, got.tavern.text]));
    ok(['market', 'smith', 'guild', 'farm', 'tavern'].every(id => got[id].jobFits && got[id].docW <= W) && got.cardsFit && got.docW <= W, `${W}px: the job lines and build cards fit, no sideways scroll`);
    ok(got.tips.length === 2 && /Trades eat [\d.]+ of [\d.]+ spare food\/s \(\d+% fed\)/.test(got.tips[0]) && /Forges use [\d.]+ iron\/s \(running at \d+%\)/.test(got.tips[1]) && /Iron income: \+[\d.]+\/s/.test(got.hall),
      `${W}px: the food and iron chips say what the trades eat and the forges use; the hall panel gives the iron income when the next hall needs iron ` + JSON.stringify([got.tips, got.hall]));
    ok(/Eats food and boosts the Markets/.test(got.cards[3]) && /best rate/.test(got.cards[2]) && /need less food/.test(got.cards[4]), `${W}px: build cards state the job ` + JSON.stringify(got.cards));
    ok(e3.length === 0, `${W}px trades: no console errors ` + JSON.stringify(e3));
    await cx.close();
  }
  // --- the trades' Upgrade buttons at phone width: every line whole, nothing cut off with "…" (playtest);
  //     and a Guildhall upgrade says plainly it does nothing while no Guildhall touches a Market or Blacksmith
  for (const [w, h] of [[360, 740], [390, 844], [1280, 800]]) {
    const cx = await br.newContext({ viewport: { width: w, height: h }, hasTouch: w < 800, isMobile: w < 800, deviceScaleFactor: 2, reducedMotion: 'reduce' }), pg = await cx.newPage(), e4 = []; watch(pg, e4);
    await pg.goto(URL); await pg.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile')); await fresh(pg);
    const got = await pg.evaluate(() => {
      const run = state.run; run.terrain = run.terrain.map(c => c.map(() => 'plain')); run.exp = 1; run.tiles[HALL_KEY].level = 4; run.res = { gold: 1e9, food: 1e7, wood: 1e9, stone: 1e9, iron: 1e6 };
      const put = (k, id) => { run.tiles[k] = { kind: 'building', id }; };
      put('5,5', 'market'); put('5,4', 'guild'); put('5,3', 'smith'); put('4,3', 'mine'); put('7,7', 'farm'); put('7,5', 'cottage'); put('4,5', 'cottage'); put('7,6', 'cottage'); put('3,7', 'guild');
      calc = compute(); run.pop = calc.cap; ui.mapN = 0; calc = compute();
      const phone = innerWidth < 800, T = e => e ? e.textContent.replace(/\s+/g, ' ').trim() : '';
      // An element is cut off when it hides overflowing text (the "…" case), or sticks out of its button or the screen.
      const cut = root => [...root.querySelectorAll('*')].filter(e => { const cs = getComputedStyle(e), r = e.getBoundingClientRect(), b = root.getBoundingClientRect();
        return (cs.overflow !== 'visible' && e.scrollWidth > e.clientWidth + 1) || r.right > b.right + 0.5 || r.left < b.left - 0.5 || r.bottom > b.bottom + 0.5; }).map(T);
      const look = k => { ui.sel = { tile: k }; ui.sheet = false; render();
        const btn = document.querySelector((phone ? '#buildbar' : '#inspector') + ' [data-act="upkind"]'), job = document.querySelector('#inspector .job'), br = btn.getBoundingClientRect();
        return { eff: T(btn.querySelector('.eff')), cut: cut(btn), stat: T(document.querySelector('#inspector .bstats')), cant: btn.classList.contains('cant'),
          jobWhole: !phone || getComputedStyle(job).display === 'none' || job.scrollWidth <= job.clientWidth + 1, inView: br.right <= innerWidth && br.left >= 0 && (!phone || br.bottom <= document.getElementById('tabs').getBoundingClientRect().top + 1),
          docW: document.documentElement.scrollWidth }; };
      put('9,9', 'lumber'); calc = compute(); run.pop = calc.cap; calc = compute();
      const out = { market: look('5,5'), smith: look('5,3'), guild: look('5,4'), lone: look('3,7') };
      out.lumber = look('9,9').eff;
      delete run.tiles['5,4']; calc = compute(); out.idle = look('3,7');
      document.querySelector((phone ? '#buildbar' : '#inspector') + ' [data-act="upkind"]').click(); out.idle.bought = kindLevel('guild');
      return out; });
    const all = ['market', 'smith', 'guild', 'lone', 'idle'];
    ok(all.every(k => !got[k].cut.length && got[k].jobWhole && got[k].inView && got[k].docW <= w) && all.every(k => /needs \d+ more/.test(got[k].eff)),
      `${w}x${h}: the Market, Blacksmith and Guildhall Upgrade buttons and job lines show every line whole, no "…", the villagers needed included ` + JSON.stringify(all.map(k => [k, got[k].eff, got[k].cut])));
    ok(/^(output ×3|gold [+-][\d.]+\/s) · food ×2/.test(got.market.eff) && /^(output ×3|gold [+-][\d.]+\/s) · food ×2/.test(got.smith.eff) && /^(boost \+100% → \+141%|gold [+-][\d.]+\/s) · food ×2/.test(got.guild.eff) && /Boosting 1 Market and 1 Blacksmith/.test(got.guild.stat),
      `${w}x${h}: a Guildhall beside a trade advertises its boost ` + JSON.stringify([got.guild.eff, got.guild.stat]));
    ok(/^(output ×3|wood \+[\d.]+\/s) · food ×2( · needs \d+ more)?$/.test(got.lumber), `${w}x${h}: a Lumber Camp upgrade says output ×3, or the wood it really adds while the camps would stay short, and food ×2 ` + JSON.stringify(got.lumber));
    ok(/^(boost \+100% → \+141%|gold [+-][\d.]+\/s) · food ×2/.test(got.lone.eff) && /Boosting nothing: build Markets or Blacksmiths beside it/.test(got.lone.stat),
      `${w}x${h}: a Guildhall beside nothing, while another touches a Market: the upgrade keeps its boost figure, the panel says this one boosts nothing ` + JSON.stringify([got.lone.eff, got.lone.stat]));
    ok(/^no effect yet: no Guildhall is beside a Market or Blacksmith/.test(got.idle.eff) && !/boost/.test(got.idle.eff) && /Boosting nothing/.test(got.idle.stat) && !got.idle.cant && got.idle.bought === 2,
      `${w}x${h}: when no Guildhall touches a trade, the upgrade says it has no effect yet, and can still be bought ` + JSON.stringify(got.idle));
    if (w < 800) { // the guild screenshots for the playtest folder (SHOTS=<dir>)
      await pg.evaluate(() => { state.run.tiles['5,4'] = { kind: 'building', id: 'guild' }; state.run.levels.guild = 1; calc = compute(); ui.sel = { tile: '5,4' }; document.getElementById('toasts').innerHTML = ''; render(); }); await settle(pg); await shot(pg, `guild-${w}x${h}.png`);
      await pg.evaluate(() => { delete state.run.tiles['5,4']; calc = compute(); ui.sel = { tile: '3,7' }; render(); }); await settle(pg); await shot(pg, `guild-idle-${w}x${h}.png`);
      for (const [id, k] of [['market', '5,5'], ['smith', '5,3']]) { await pg.evaluate(k => { ui.sel = { tile: k }; render(); }, k); await settle(pg); await shot(pg, `${id}-${w}x${h}.png`); }
    }
    ok(e4.length === 0, `${w}x${h} trade buttons: no console errors ` + JSON.stringify(e4));
    await cx.close();
  }

  // --- the woodcutters: a Lumber Camp says how well it is fed and what it eats; once the town has a trade too, the camp and
  //     trade panels hold the setting "Spare food goes first to: Trades | Woodcutters"; a Farm's card counts the wood it brings
  for (const [w, h] of [[360, 640], [360, 740], [390, 844], [1280, 800]]) {
    const cx = await br.newContext({ viewport: { width: w, height: h }, hasTouch: w < 800, isMobile: w < 800, deviceScaleFactor: 2, reducedMotion: 'reduce' }), pg = await cx.newPage(), e8 = []; watch(pg, e8);
    await pg.goto(URL); await pg.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile')); await fresh(pg);
    const T = s => pg.evaluate(s => { const e = document.querySelector(s); return e ? e.innerText.replace(/\s+/g, ' ').trim() : null; }, s);
    // A camp and no trade: the Fed line, no setting; the food chip names the Woodcutters; a Farm's card adds wood.
    const lone = await pg.evaluate(() => { const run = state.run; run.terrain = run.terrain.map(c => c.map(() => 'plain')); run.exp = 1; run.tiles[HALL_KEY].level = 2; run.res = { gold: 1e9, food: 1e5, wood: 1e9, stone: 1e9, iron: 0 };
      const put = (k, id) => { run.tiles[k] = { kind: 'building', id }; }; put('5,7', 'lumber'); put('4,7', 'lumber'); put('7,7', 'farm'); put('7,5', 'cottage'); put('4,5', 'cottage');
      calc = compute(); run.pop = calc.cap; ui.mapN = 0; calc = compute(); ui.sel = { tile: '5,7' }; ui.sheet = false; render();
      const ins = document.getElementById('inspector'), out = { text: ins.innerText.replace(/\s+/g, ' '), control: !!ins.querySelector('.feedfirst'), fits: ins.scrollHeight <= ins.clientHeight + 1, docW: document.documentElement.scrollWidth,
        tip: [...document.querySelectorAll('#res .chip')].map(c => c.title).find(t => /^Food/.test(t)) };
      ui.sel = {}; ui.tab = 'build'; ui.sheet = true; render(); const card = document.querySelector('#panel .card[data-id="farm"] .adds'); out.farmAdds = card ? card.innerHTML : '';
      ui.sheet = false; render(); return out; });
    ok((w > 800 ? /Fed: \d+% · Woodcutters get [\d.]+ of the [\d.]+ food\/s they want\. Fully fed/ : /Fed \d+%: add Farms/).test(lone.text) && !/ \./.test(lone.text) && !lone.control && (w > 800 || lone.fits) && lone.docW <= w && /Woodcutters eat [\d.]+ of [\d.]+ spare food\/s \(\d+% fed\)/.test(lone.tip || '') && !/Trades/.test(lone.tip) && /^adds <b>\+[\d.]+\/s<\/b> [^;]*sp-food[^;]*; the Woodcutters make <b>\+[\d.]+\/s<\/b> [^;]*sp-wood/.test(lone.farmAdds.replace(/<span class="via">/, '')),
      `${w}x${h}, camps and no trade: the camp says Fed and what the camps get (on a phone, in one short line with what would feed them), no setting yet (nothing to choose), the food chip names the Woodcutters, a Farm's card adds food first, then the wood the camps make of it ` + JSON.stringify(lone));
    if (w > 800) ok(/Fully fed they make ×2 wood/.test(lone.text) && /Woodcutters take at most 75% of the spare food that comes to them: more Farms or a Mill would feed them/.test(lone.text), `${w}px: the camp panel says what feeding does and what would feed it ` + JSON.stringify(lone.text));
    // A Market as well: the setting shows on the camp and on the Market, tapping it switches who eats first.
    const look = () => pg.evaluate(() => { const ins = document.getElementById('inspector'), f = ins.querySelector('.feedfirst');
      if (!f) return { control: false };
      f.scrollIntoView({ block: 'nearest' }); const ir = ins.getBoundingClientRect(), btns = [...f.querySelectorAll('button')].map(b => { const r = b.getBoundingClientRect();
        return { label: b.textContent, on: b.classList.contains('on'), pressed: b.getAttribute('aria-pressed'), whole: b.scrollWidth <= b.clientWidth + 1 && r.left >= ir.left - 0.5 && r.right <= ir.right + 0.5 && r.top >= ir.top - 0.5 && r.bottom <= ir.bottom + 0.5, h: Math.round(r.height), right: r.right }; });
      const bar = document.getElementById('buildbar').getBoundingClientRect();
      return { control: true, text: f.innerText.replace(/\s+/g, ' '), btns, aboveBar: innerWidth > 800 || btns.every(b => b.right <= innerWidth) && f.getBoundingClientRect().bottom <= bar.top + 1, docW: document.documentElement.scrollWidth, all: ins.innerText.replace(/\s+/g, ' ') }; });
    await pg.evaluate(() => { state.run.tiles['5,5'] = { kind: 'building', id: 'market' }; calc = compute(); state.run.pop = calc.cap; calc = compute(); ui.sel = { tile: '5,7' }; render(); }); await settle(pg);
    // Before any scrolling: on a phone the fed line and the setting come first and show whole, with room below the buttons.
    const first = await pg.evaluate(() => { const ins = document.getElementById('inspector'), ir = ins.getBoundingClientRect(), why = ins.querySelector('.why'), bs = [...ins.querySelectorAll('.feedfirst button')].map(b => b.getBoundingClientRect());
      const up = document.querySelector((innerWidth < 800 ? '#buildbar' : '#inspector') + ' [data-act="upkind"] .eff');
      return { top: ins.scrollTop, why: why.innerText.replace(/\s+/g, ' ').trim(), room: Math.min(...bs.map(r => ir.bottom - 2 - r.bottom)), job: !!(ins.querySelector('.job') && ins.querySelector('.job').offsetHeight), up: up ? up.innerText.replace(/\s+/g, ' ') : null }; });
    ok((w > 800 || first.top === 0 && /^Fed 0%: the trades eat first$/.test(first.why) && first.room >= 2 && !first.job) && /food ×2/.test(first.up || '') && /wood \+[\d.]+/.test(first.up || '') && !/output ×3/.test(first.up),
      `${w}x${h}: a phone shows the reason and the setting whole without scrolling, the description dropped; the camp upgrade says food ×2 and the wood it really adds while the camps stay short ` + JSON.stringify(first));
    const camp = await look(); await shot(pg, `woodcutters-camp-${w}x${h}.png`);
    await pg.evaluate(() => { ui.sel = { tile: '5,5' }; render(); }); await settle(pg); const market = await look();
    await pg.evaluate(() => { ui.sel = { tile: '7,7' }; render(); }); const farm = await look();
    ok(camp.control && market.control && !farm.control && /Spare food goes first to: Trades Woodcutters/.test(camp.text) && camp.btns.map(b => b.label + (b.on ? '*' : '') + b.pressed).join() === 'Trades*true,Woodcuttersfalse' && camp.btns.every(b => b.whole) && camp.aboveBar && camp.docW <= w
      && market.btns.every(b => b.whole) && market.docW <= w && (w > 800 || camp.btns.every(b => b.h >= 30)),
      `${w}x${h}: with a camp and a trade, the camp and Market panels show the setting (trades first), whole and on screen, and a Farm's does not ` + JSON.stringify([camp, market.btns]));
    await pg.evaluate(() => { ui.sel = { tile: '5,7' }; render(); }); await settle(pg);
    await pg.evaluate(() => document.querySelector('#inspector .feedfirst [data-id="camps"]').scrollIntoView({ block: 'nearest' }));
    await pg[w < 800 ? 'tap' : 'click']('#inspector .feedfirst [data-id="camps"]'); await settle(pg);
    const flipped = await pg.evaluate(() => ({ who: state.meta.feedFirst, on: document.querySelector('#inspector .feedfirst .on').dataset.id, tip: [...document.querySelectorAll('#res .chip')].map(c => c.title).find(t => /^Food/.test(t)), toast: document.getElementById('toasts').textContent }));
    await shot(pg, `woodcutters-camps-first-${w}x${h}.png`);
    { const up = await pg.evaluate(() => { const g = compute().base.gold, a = afterKindUpgrade('lumber').base.gold, e = document.querySelector((innerWidth < 800 ? '#buildbar' : '#inspector') + ' [data-act="upkind"] .eff'); return { falls: a < g - 1e-9, text: e ? e.innerText.replace(/\s+/g, ' ') : '' }; });
      ok(!up.falls || /gold -[\d.]+/.test(up.text), `${w}x${h}: camps first, the camp upgrade says the gold it costs the trades ` + JSON.stringify(up)); }
    ok(flipped.who === 'camps' && flipped.on === 'camps' && /Woodcutters eat [\d.]+ of [\d.]+ spare food\/s \(\d+% fed\), then Trades [\d.]+ \(\d+% fed\)/.test(flipped.tip) && /first to the Woodcutters/.test(flipped.toast),
      `${w}x${h}: tapping Woodcutters feeds the camps first; the food chip names both, camps first ` + JSON.stringify(flipped));
    await pg.evaluate(() => { ui.sel = { tile: '5,5' }; render(); document.querySelector('#inspector .feedfirst [data-id="trades"]').click(); });
    const back = await pg.evaluate(() => ({ who: state.meta.feedFirst, tip: [...document.querySelectorAll('#res .chip')].map(c => c.title).find(t => /^Food/.test(t)) }));
    ok(back.who === 'trades' && /Trades eat [\d.]+ of [\d.]+ spare food\/s \(\d+% fed\), then Woodcutters [\d.]+ \(\d+% fed\)/.test(back.tip), `${w}x${h}: and back from the Market panel ` + JSON.stringify(back));
    ok(e8.length === 0, `${w}x${h} woodcutters: no console errors ` + JSON.stringify(e8));
    await cx.close();
  }
  // --- the Sawmill: placing one marks the plots that touch camps (and water), the strip and the build card say the wood it
  //     would add; its panel says what it boosts, by how much and whether by water; a camp's panel names the Sawmill's share
  for (const [w, h] of [[360, 640], [360, 740], [390, 844], [1280, 800]]) {
    const cx = await br.newContext({ viewport: { width: w, height: h }, hasTouch: w < 800, isMobile: w < 800, deviceScaleFactor: 2, reducedMotion: 'reduce' }), pg = await cx.newPage(), e10 = []; watch(pg, e10);
    await pg.goto(URL); await pg.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile')); await fresh(pg);
    const got = await pg.evaluate(() => {
      const run = state.run; run.terrain = run.terrain.map(c => c.map(() => 'plain')); run.exp = 1; run.tiles[HALL_KEY].level = 2; run.res = { gold: 1e7, food: 1e5, wood: 1e7, stone: 1e7, iron: 0 };
      run.terrain[3][7] = 'water'; run.terrain[3][8] = 'water';
      const put = (k, id) => { run.tiles[k] = { kind: 'building', id }; }; put('5,7', 'lumber'); put('4,8', 'lumber'); put('8,4', 'lumber'); put('7,7', 'farm'); put('7,5', 'cottage'); put('4,5', 'cottage');
      calc = compute(); run.pop = calc.cap; ui.mapN = 0; calc = compute();
      const T = e => e ? e.innerText.replace(/\s+/g, ' ').trim() : '', ins = document.getElementById('inspector'), phone = innerWidth < 800, out = {};
      // Placing: badges, and the strip (or the panel beside the map) leads with the best plot.
      ui.sel = { build: 'sawmill' }; ui.sheet = false; render();
      const tile = k => document.querySelector(`.tile[data-id="${k}"]`);
      out.badge = { wet: T(tile('4,7')), wetMark: !!tile('4,7').querySelector('.fd use[href="#sp-water"]'), dry: T(tile('5,8')), dryMark: !!tile('5,8').querySelector('.fd'), none: T(tile('9,9')) };
      const lead = ins.querySelector('.lead'), lr = lead.getBoundingClientRect(), ir = ins.getBoundingClientRect();
      out.lead = T(lead); out.leadWhole = lead.scrollHeight <= lead.clientHeight + 1 && lr.bottom <= ir.bottom + 1 && lr.right <= innerWidth;
      const best = sawmillBest(); out.best = { wood: best.adds.wood, camps: best.camps, water: best.water };
      // The build list: the card says what it adds; the phone bar holds every kind and scrolls sideways to the last.
      ui.sel = {}; ui.tab = 'build'; ui.sheet = true; render(); const card = document.querySelector('#panel .card[data-id="sawmill"]');
      out.card = T(card); out.cardAdds = card.querySelector('.adds') ? card.querySelector('.adds').innerHTML : ''; out.cardFits = card.scrollWidth <= card.clientWidth + 1;
      out.order = [...document.querySelectorAll('#panel .card[data-act="pick"]')].map(c => c.dataset.id);
      ui.sheet = false; render();
      if (phone) { const row = document.getElementById('bbrow'), btns = [...row.querySelectorAll('.bb[data-act="pick"]')];
        out.bar = { kinds: btns.map(b => b.dataset.id), scrolls: row.scrollWidth > row.clientWidth, docW: document.documentElement.scrollWidth };
        row.scrollLeft = row.scrollWidth; const lastR = btns[btns.length - 1].getBoundingClientRect(), rr = row.getBoundingClientRect(); out.bar.lastIn = lastR.right <= rr.right + 1 && lastR.left >= rr.left - 1; row.scrollLeft = 0;
        const sb = row.querySelector('.bb[data-id="sawmill"] small'); out.bar.label = sb.textContent; out.bar.labelWhole = sb.scrollWidth <= sb.clientWidth + 1; }
      // Built by water: its panel; then a dry one.
      build('4,7', 'sawmill'); calc = compute(); run.pop = calc.cap; calc = compute(); ui.sel = { tile: '4,7' }; render();
      out.wet = { text: T(ins), fits: !phone || ins.scrollHeight <= ins.clientHeight + 1, docW: document.documentElement.scrollWidth };
      const up = document.querySelector((phone ? '#buildbar' : '#inspector') + ' [data-act="upkind"]'); out.up = T(up.querySelector('.eff')); out.upInView = up.getBoundingClientRect().right <= innerWidth;
      ui.sel = { tile: '5,7' }; render(); out.camp = T(ins);
      run.terrain[3][7] = 'plain'; run.terrain[3][8] = 'plain'; calc = compute(); ui.sel = { tile: '4,7' }; render(); out.dry = T(ins);
      delete run.tiles['5,7']; delete run.tiles['4,8']; calc = compute(); render(); out.idle = T(ins); out.idleUp = T(document.querySelector((phone ? '#buildbar' : '#inspector') + ' [data-act="upkind"] .eff'));
      return out; });
    await shot(pg, `sawmill-idle-${w}x${h}.png`);
    const W = `${w}x${h}`;
    ok(/^▲2$/.test(got.badge.wet) && got.badge.wetMark && /^▲2$/.test(got.badge.dry) && !got.badge.dryMark && got.badge.none === '', `${W}: placing a Sawmill marks the plots that touch camps with how many, and the ones by water ` + JSON.stringify(got.badge));
    ok(got.best.camps === 2 && got.best.water && got.best.wood > 0 && new RegExp(`Sawmill — Best plot: \\+${got.best.wood.toFixed(1)}/s ?, beside 2 Lumber Camps, by water\\.`).test(got.lead) && got.leadWhole,
      `${W}: the strip leads with the best plot, the wood it adds there and why, whole ` + JSON.stringify([got.lead, got.leadWhole, got.best]));
    ok(/Makes nothing itself: every Lumber Camp beside it cuts 50% more wood, 75% by water/.test(got.card) && /^adds <b>\+[\d.]+\/s<\/b> .*sp-wood/.test(got.cardAdds) && /20\.0K/.test(got.card) && /8\.00K/.test(got.card) && got.cardFits
      && got.order.join() === 'cottage,lumber,farm,quarry,sawmill,market,mill,tavern', `${W}: the build card, after the Quarry, says its job, its gold and stone price and the wood it adds ` + JSON.stringify([got.card, got.cardAdds, got.order]));
    if (w < 800) ok(got.bar.kinds.join() === got.order.join() && got.bar.scrolls && got.bar.lastIn && got.bar.docW <= w && got.bar.label === 'Sawmill' && got.bar.labelWhole, `${W}: the phone's build bar holds every kind, scrolls sideways to the last, and the page does not ` + JSON.stringify(got.bar));
    ok(/Boosting 2 Lumber Camps: \+[\d.]+\/s/.test(got.wet.text) && (w < 800 ? /By water: \+75% to each camp/ : /By water: \+75% to each camp beside it/).test(got.wet.text) && got.wet.fits && got.wet.docW <= w, `${W}: a Sawmill by water says what it boosts and by how much (on a phone a word shorter, whole in the strip) ` + JSON.stringify(got.wet));
    ok(/No water beside it: \+50%/.test(got.dry) && (w < 800 || /to each camp beside it \(\+75% by water\)/.test(got.dry)), `${W}: a dry one says so ` + JSON.stringify(got.dry));
    ok(/^boost \+75% → \+106% · wood \+[\d.]+\/s/.test(got.up) && got.upInView, `${W}: its upgrade says the boost and the wood it adds ` + JSON.stringify(got.up));
    ok(/Adjacency( bonus)?: \+75% \(Sawmill \+75%\)/.test(got.camp), `${W}: the camp beside it names the Sawmill's share of its bonus ` + JSON.stringify(got.camp));
    ok(/Boosting nothing: build Lumber Camps beside it/.test(got.idle) && /^no effect yet: no Sawmill is beside a Lumber Camp/.test(got.idleUp), `${W}: a Sawmill beside no camp says so, and so does its upgrade ` + JSON.stringify([got.idle, got.idleUp]));
    ok(e10.length === 0, `${W} sawmill: no console errors ` + JSON.stringify(e10));
    await cx.close();
  }
  // --- a version-8 save with a Lumber Camp: the welcome back says once that the camps eat and where the setting is
  { const cx = await br.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, reducedMotion: 'reduce' }), pg = await cx.newPage(), e9 = []; watch(pg, e9);
    await pg.goto(URL); await pg.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile')); await fresh(pg);
    await pg.evaluate(() => { state.run.res = { gold: 1e5, food: 1e3, wood: 1e5, stone: 1e3, iron: 0 }; state.run.terrain[5][7] = 'plain'; build('5,7', 'lumber'); const s = JSON.parse(serialize()); s.v = 8; delete s.meta.feedFirst; s.last = Date.now() - 3 * 3600 * 1000;
      ui.paused = true; localStorage.setItem(SAVE_KEY, JSON.stringify(s)); });
    await pg.reload(); await pg.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile'));
    const got = await pg.evaluate(() => { const m = document.getElementById('modalbox'), r = m.getBoundingClientRect(); return { open: !document.getElementById('modal').hidden, text: m.innerText.replace(/\s+/g, ' '), fits: r.top >= 0 && r.bottom <= innerHeight, v: state.v, who: state.meta.feedFirst }; });
    await shot(pg, 'woodcutters-oldsave-360x740.png');
    ok(got.open && /Lumber Camps now eat too/.test(got.text) && /tap a Lumber Camp or a trade to feed the Woodcutters first/.test(got.text) && got.fits && got.v === 9 && got.who === 'trades', 'a version-8 save with a camp: the welcome back says the camps now eat and where the setting is, and feeds the trades first ' + JSON.stringify(got));
    ok(e9.length === 0, 'woodcutters old save: no console errors ' + JSON.stringify(e9));
    await cx.close(); }

  // --- a save from before the trades had jobs: the welcome back says once what changed; a fresh game never does
  { const cx = await br.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, reducedMotion: 'reduce' }), pg = await cx.newPage(), e5 = []; watch(pg, e5);
    await pg.goto(URL); await pg.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile'));
    const freshNote = await pg.evaluate(() => /The trades now eat/.test(document.body.innerText + document.getElementById('modalbox').textContent));
    await pg.evaluate(() => { const s = JSON.parse(serialize()); s.v = 4; s.last = Date.now() - 3 * 3600 * 1000; s.run.tiles[HALL_KEY].level = 4; s.run.exp = 1;
      for (const [k, id] of [['6,5', 'cottage'], ['5,6', 'farm'], ['7,6', 'guild'], ['6,7', 'market']]) { const [x, y] = k.split(',').map(Number); s.run.terrain[x][y] = 'plain'; s.run.tiles[k] = { kind: 'building', id }; }
      s.run.terrain = s.run.terrain.slice(1, 12).map(col => col.slice(1, 12)); const t = {}; for (const k in s.run.tiles) { const [x, y] = k.split(',').map(Number); t[(x - 1) + ',' + (y - 1)] = s.run.tiles[k]; } s.run.tiles = t; // as version 4 wrote it: 11×11
      ui.paused = true; localStorage.setItem(SAVE_KEY, JSON.stringify(s)); });
    const load = async () => { await pg.reload(); await pg.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile'));
      return pg.evaluate(() => { const m = document.getElementById('modalbox'), r = m.getBoundingClientRect(); return { open: !document.getElementById('modal').hidden, text: m.innerText.replace(/\s+/g, ' '), notes: m.querySelectorAll('.loadnote').length, toasts: document.getElementById('toasts').textContent, fits: r.top >= 0 && r.bottom <= innerHeight, v: state.v, stored: JSON.parse(localStorage.getItem(SAVE_KEY)).v }; }); };
    const first = await load(); await shot(pg, 'oldsave-welcome-360x740.png');
    ok(first.open && /^Welcome back Away 3 h\./.test(first.text) && first.notes === 2 && /travelling trader/.test(first.text) && /The trades now eat\. Markets, Blacksmiths and Guildhalls share the food your town does not eat/.test(first.text) && /trades beside a Tavern need less food/.test(first.text)
      && !/trades now eat/.test(first.toasts) && first.fits && first.v === 9 && first.stored === 9, 'first load of a version-4 save: the welcome back explains the new rules in one note (and the trader in another), and the save is rewritten as version 9 ' + JSON.stringify(first));
    await pg.evaluate(() => { const s = JSON.parse(localStorage.getItem(SAVE_KEY)); s.last = Date.now() - 3 * 3600 * 1000; localStorage.setItem(SAVE_KEY, JSON.stringify(s)); ui.paused = true; });
    const second = await load();
    ok(second.open && /Away 3 h/.test(second.text) && !second.notes && !/trades now eat/.test(second.text + second.toasts), 'the next load shows the usual welcome back without the note ' + JSON.stringify(second.text));
    ok(!freshNote, 'a fresh game never shows it');
    ok(e5.length === 0, 'old save note: no console errors ' + JSON.stringify(e5));
    await cx.close(); }

  // --- the charter trader: a card at the top of the Research tab, one purchase closes the visit, Send away, the tab's dot; it fits each width
  for (const [w, h] of [[360, 740], [390, 844], [1280, 800]]) {
    const cx = await br.newContext({ viewport: { width: w, height: h }, hasTouch: w < 800, isMobile: w < 800, reducedMotion: 'reduce' }), pg = await cx.newPage(), e6 = []; watch(pg, e6);
    await pg.goto(URL); await pg.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile')); await fresh(pg);
    const before = await pg.evaluate(() => { state.run.tiles[HALL_KEY].level = 2; ui.tab = 'research'; ui.sheet = true; render();
      return { text: document.getElementById('panel').innerText.replace(/\s+/g, ' '), cards: [...document.querySelectorAll('#panel [data-act="research"]')].map(b => b.dataset.id) }; });
    ok(/travelling trader sells charters/.test(before.text) && before.cards.every(id => ['axes', 'rotation', 'tithes', 'chisels', 'steward'].includes(id)), `${w}px: before the Keep the tab says where charters come from and sells only Village Hall research ` + JSON.stringify(before));
    const got = await pg.evaluate(() => {
      const run = state.run; run.terrain = run.terrain.map(c => c.map(() => 'plain')); run.res = { gold: 1e9, food: 1e7, wood: 1e9, stone: 1e9, iron: 1e6 };
      for (const [k, id] of [['5,5', 'cottage'], ['7,7', 'farm'], ['5,7', 'lumber'], ['7,5', 'quarry'], ['6,5', 'market']]) run.tiles[k] = { kind: 'building', id };
      upgrade(HALL_KEY); traderTick(12 * 3600); render();
      const cards = [...document.querySelectorAll('#panel [data-act="charter"]')], dot = !!document.querySelector('#tabs [data-id="research"] .dot');
      return { offers: traderOffers().slice(), cards: cards.map(b => b.dataset.id), dot, fits: cards.every(c => c.scrollWidth <= c.clientWidth + 1) && document.documentElement.scrollWidth <= innerWidth,
        text: document.querySelector('#panel .trader').innerText.replace(/\s+/g, ' ') }; });
    ok(got.cards.length === 3 && got.cards.join() === got.offers.join() && got.dot && got.fits && /1 more visit waiting/.test(got.text) && /Next visit in about/.test(got.text), `${w}px: the Keep brings the trader: three charter cards, the tab's dot, the queue and the next visit, and it fits ` + JSON.stringify(got));
    await pg.click(`#panel [data-act="charter"][data-id="${got.offers[0]}"]`);
    const after = await pg.evaluate(() => ({ owned: Object.keys(state.run.research), offers: traderOffers().slice(), cards: document.querySelectorAll('#panel [data-act="charter"]').length }));
    ok(after.owned.includes(got.offers[0]) && after.offers.length === 3 && !after.offers.includes(got.offers[0]) && after.cards === 3, `${w}px: buying one closes the visit and the waiting one opens ` + JSON.stringify(after));
    await pg.click('#panel [data-act="dismissTrader"]');
    const gone = await pg.evaluate(() => ({ offers: traderOffers().length, dot: !!document.querySelector('#tabs [data-id="research"] .dot'), text: document.querySelector('#panel .trader').innerText.replace(/\s+/g, ' ') }));
    ok(gone.offers === 0 && /The trader has gone\. Next visit in about/.test(gone.text), `${w}px: Send away empties the card and says when the trader is back ` + JSON.stringify(gone));
    ok(e6.length === 0, `${w}px trader: no console errors ` + JSON.stringify(e6));
    await cx.close(); }
  // --- the Frontier: the fourth expansion's card says what the land holds; the 13×13 map fits each width (phones pan it)
  for (const [w, h] of [[360, 740], [390, 844], [1280, 800]]) {
    const cx = await br.newContext({ viewport: { width: w, height: h }, hasTouch: w < 800, isMobile: w < 800, reducedMotion: 'reduce' }), pg = await cx.newPage(), e7 = []; watch(pg, e7);
    await pg.goto(URL); await pg.waitForFunction(() => typeof state === 'object' && document.querySelector('.tile')); await fresh(pg);
    const card = await pg.evaluate(() => { const run = state.run; run.exp = 3; run.tiles[HALL_KEY].level = 5; run.res = { gold: 1e8, food: 1e7, wood: 1e9, stone: 1e9, iron: 1e6 };
      ui.tab = 'build'; ui.sel = {}; ui.sheet = true; ui.mapN = 0; render(); const c = document.querySelector('#panel [data-act="expand"]');
      return { text: c ? c.innerText.replace(/\s+/g, ' ') : null, fits: !!c && c.scrollWidth <= c.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth, land: landAhead() }; });
    ok(card.text && /Claim the Frontier/.test(card.text) && /\(13×13\)/.test(card.text) && new RegExp(card.land.plots + ' open plots').test(card.text) && /triple sites? for/.test(card.text) && card.fits, `${w}px: the Frontier card says what the land holds, and fits ` + JSON.stringify(card));
    await pg.evaluate(() => document.querySelector('#panel [data-act="expand"]').click()); await pg.evaluate(() => { ui.sheet = false; render(); }); await settle(pg);
    const map = await pg.evaluate(() => { const t = document.querySelector('.tile').getBoundingClientRect(), sc = document.getElementById('mapscroll');
      return { exp: state.run.exp, n: document.querySelectorAll('.tile').length, corner: !!document.querySelector('.tile[data-id="0,0"]'), w: t.width, h: t.height, pans: sc.scrollWidth > sc.clientWidth + 1, page: document.documentElement.scrollWidth <= innerWidth,
        none: !document.querySelector('#panel [data-act="expand"]') }; });
    ok(map.exp === 4 && map.n === 169 && map.corner && map.w >= 40 && map.h >= 40 && map.page && (w > 800 || map.pans), `${w}px: claimed, the map is 13×13 with 40px+ tiles, no page scroll, and phones pan it ` + JSON.stringify(map));
    await shot(pg, `frontier-${w}x${h}.png`);
    ok(e7.length === 0, `${w}px Frontier: no console errors ` + JSON.stringify(e7));
    await cx.close(); }
  await br.close();
  console.log(fails ? fails + ' FAILED' : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})();
