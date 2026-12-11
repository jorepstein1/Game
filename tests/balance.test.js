'use strict';
// Slow balance check (about 12 minutes on four cores): plays the check-in bot and holds the game to its pacing
// design. The reference player checks in five times a day: an opening session of 25 minutes, then four 4-hour
// gaps and an 8-hour night, three minutes each time. Upgrades are by kind (one purchase raises every building of
// a kind), so a town at the Palace is a few dozen buildings bought a few at a time.
//   - first reign, five check-ins a day, six maps: hall times, Crown timing, the opening session, every kind built
//     and the size of the town when the Palace is raised (counted at that moment, before the rest of the check-in), nobody starving;
//   - a week abdicating at 20 Crowns at two, five and 49 check-ins a day and with the game never closed: what
//     checking in more often (or never leaving) is worth;
//   - two weeks at five check-ins a day abdicating at 20 Crowns: how long later reigns last (they may buy more per
//     check-in as Crowns raise income, but must not become very fast);
//   - a player who taps whenever the button shows, and one who buys at one check-in a day only and rests through the others;
//   - reigns started with 30 and with 75 Crowns held (the Royal and the Imperial Palace open): when that hall is
//     affordable against 20 Crowns on offer.
// PASS/FAIL lines are requirements. GAP lines are targets the game does not meet yet: they print the measured
// value and do not fail the run.
// No dependencies: node tests/balance.test.js
const assert = require('assert');
const { runAll, median } = require('./bot');
const sim0fmt = require('./harness').loadSim().fmt;
const MAPS = [11, 22, 33, 44, 55, 66];
const LATER_REIGN_HOURS = 24; // a later reign (or its last hall) in under a day would be too fast: Jordan, 24 Nov 2026 (target)
const LATER_REIGN_FLOOR = 16;  // under this a reign fails the run (the pacing doc's floor)
const jobs = [];
// Charters come from a trader with random offers, so reigns differ by design: the hall windows are checked on twelve maps.
const MAPS12 = MAPS.concat([77, 88, 99, 110, 121, 132]);
for (const seed of MAPS12) jobs.push({ kind: 'first', seed, opts: { hours: 72, checkins: 5 } });
for (const checkins of [2, 5, 49, 0]) for (const seed of MAPS) jobs.push({ kind: 'week', seed, checkins, opts: { hours: 168, checkins, policy: 'crowns:20', tick: checkins ? 0.5 : 5 } });
for (const seed of MAPS) jobs.push({ kind: 'fortnight', seed, opts: { hours: 336, checkins: 5, policy: 'crowns:20' } }); // later reigns: do they keep shrinking as Crowns pile up?
for (const seed of [11, 33]) jobs.push({ kind: 'onebuy', seed, opts: { hours: 168, checkins: 5, policy: 'crowns:20', buyEvery: 5 } });
for (const seed of MAPS) for (const taps of [0, 3]) jobs.push({ kind: 'taps', seed, taps, opts: { hours: 24, checkins: 5, taps } });
for (const seed of [11, 33]) jobs.push({ kind: 'simple', seed, opts: { hours: 72, checkins: 5, buyer: 'simple' } });
for (const seed of MAPS12) jobs.push({ kind: 'royal', seed, opts: { hours: 72, checkins: 5, crowns: 30 } });
for (const seed of MAPS12) jobs.push({ kind: 'imperial', seed, opts: { hours: 72, checkins: 5, crowns: 75 } });
// The woodcutters (Lumber Camps eat spare food): the first reign again with camps that want no food (the rules before
// they ate, to measure against) and with the spare food going first to the camps. The runs above keep the default, trades first.
for (const seed of MAPS) jobs.push({ kind: 'nocamps', seed, opts: { hours: 72, checkins: 5, patch: { WOOD_FOOD: 0 } } });
for (const seed of MAPS) jobs.push({ kind: 'campsfirst', seed, opts: { hours: 72, checkins: 5, feedFirst: 'camps' } });
// The Sawmill: the first reign again with no Sawmill to build (and no Sawdust decree), to measure the wood it adds against.
const NO_SAWMILL = 'BUILDINGS.sawmill.hall = 99; DECREES.splice(DECREES.findIndex(d => d.id === "sawdust"), 1)';
for (const seed of MAPS) jobs.push({ kind: 'nosaw', seed, opts: { hours: 72, checkins: 5, patch: { $tweak: NO_SAWMILL } } });
// The reference bot waits for a plot touching two camps, so its first Sawmill comes after the Castle and its Keep and
// Castle are the same towns with or without one. A player can build one from the Manor: this bot takes the first plot
// that touches a camp, and is what the Keep and Castle wood is measured on.
for (const seed of MAPS) jobs.push({ kind: 'eagersaw', seed, opts: { hours: 72, checkins: 5, sawFresh: 1 } });
const KINDS = require('./harness').loadSim().BUILD_ORDER.length;

runAll(jobs).then(out => {
  const rows = out.map((r, i) => Object.assign(r, jobs[i]));
  let failed = 0, gaps = 0;
  const check = (name, fn) => { try { fn(); console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + e.message); } };
  const gap = (name, fn) => { try { fn(); console.log('PASS ' + name); } catch (e) { gaps++; console.log('GAP  ' + name + '\n     ' + e.message); } };
  const within = (x, lo, hi, what) => assert.ok(x !== null && x >= lo && x <= hi, `${what}: ${x === null ? 'never' : +x.toFixed(1)} (wanted ${lo} to ${hi})`);
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
  const hrs = a => a.map(x => x === null ? '-' : x.toFixed(1)).join(', ');
  const q = (a, p) => { a = a.filter(x => x !== null && isFinite(x)).sort((x, y) => x - y); return a.length ? a[Math.floor(p * (a.length - 1))] : null; };

  // ── First reign, five check-ins a day ──
  const first12 = rows.filter(r => r.kind === 'first'), first = first12.filter(r => MAPS.includes(r.seed)); // hall windows on twelve maps, the rest on six
  console.log('     map   Manor   Keep  Castle  Palace  15 Crowns  20 Crowns  buildings at Palace raised  kinds  expansions (h)            opening');
  for (const r of first12) console.log(`     ${String(r.seed).padStart(3)}  ${(r.manorMin.toFixed(1) + 'm').padStart(6)} ${hrs([r.keep]).padStart(6)} ${hrs([r.castle]).padStart(7)} ${hrs([r.palace]).padStart(7)} ${hrs([r.crowns15]).padStart(10)} ${hrs([r.crowns20]).padStart(10)} ${String(r.buildingsAt.Palace || '-').padStart(27)} ${String(r.palaceKinds).padStart(6)}  ${hrs(r.expansions).padEnd(24)}  ${r.opening.bought} purchases`);
  // The Palace: the trader makes reigns differ, and a map a few hours of gold short at the last check-in of day 2 can only
  // raise it after the night. So the median map must be on the evening of day 2 and no map later than the morning of day 3.
  // (Was 34-42 h on every map: widened with the trader, approved by Jordan on 25 Nov 2026.)
  { const p = first12.map(r => r.palace), ok = p.filter(x => x !== null);
    console.log(`     Palace over twelve maps: median ${median(p) === null ? '-' : median(p).toFixed(1)}h, earliest ${ok.length ? Math.min(...ok).toFixed(1) : '-'}h, latest ${p.includes(null) ? 'not in 72h' : Math.max(...ok).toFixed(1) + 'h'}`);
    for (const r of first12) check(`map ${r.seed}, first reign, five check-ins a day: Keep at 3-5h, Castle at 10-14h, Palace at 32-49h`, () => { within(r.keep, 3, 5, 'Keep (h)'); within(r.castle, 10, 14, 'Castle (h)'); within(r.palace, 32, 49, 'Palace (h)'); });
    check('first reign, median of twelve maps: the Palace at 34-42h', () => within(median(p), 34, 42, 'median Palace (h), maps ' + hrs(p)));
    // 15 Crowns about when the Palace stands, in the same shape: the typical map within a check-in of it (counted in
    // check-ins, since the night makes one check-in 8 hours), and every map inside the Palace window. (Approved with it.)
    const at = (r, h) => h === null ? null : r.visits.filter(v => v.hour <= h + 0.01).length, apart = first12.map(r => at(r, r.crowns15) === null || at(r, r.palace) === null ? Infinity : Math.abs(at(r, r.crowns15) - at(r, r.palace)));
    check('first reign, median of twelve maps: 15 Crowns on offer at the Palace\'s check-in or one either side', () => assert.ok(median(apart) <= 1, 'check-ins apart per map: ' + first12.map((r, i) => r.seed + ': ' + apart[i]).join(', ')));
    for (const r of first12) check(`map ${r.seed}, first reign: 15 Crowns on offer within the Palace window (32-49h)`, () => within(r.crowns15, 32, 49, '15 Crowns (h)')); }
  for (const r of first) {
    const who = `map ${r.seed}, first reign, five check-ins a day`;
    check(`${who}: 20 Crowns on offer within 16 hours after the Palace`, () => within(r.crowns20, r.palace, r.palace + 16, '20 Crowns (h)'));
    check(`${who}: the opening session makes 10-20 purchases and raises the Manor at 15-25 minutes`, () => { within(r.opening.bought, 10, 20, 'opening purchases'); within(r.manorMin, 15, 25, 'Manor (minutes)'); });
    check(`${who}: all ${KINDS} kinds of building and 25-45 buildings (a sanity floor) stand when the Palace is raised`, () => { within(r.palaceKinds, KINDS, KINDS, 'kinds built'); within(r.buildingsAt.Palace || null, 25, 45, 'buildings standing'); });
    check(`${who}: nobody starves`, () => assert.ok(r.starvedHours <= 0.25 && r.lostPop < 1, `starving ${r.starvedHours.toFixed(1)}h, ${r.lostPop.toFixed(0)} villagers lost`));
  }
  check('first reign, median map: 20 Crowns about half a day after the Palace (6-16 hours)', () => within(median(first.map(r => r.crowns20 - r.palace)), 6, 16, 'hours from the Palace to 20 Crowns, maps ' + hrs(first.map(r => r.crowns20 - r.palace))));
  // Purchases per check-in: the first reign up to 60 hours, every map pooled (check-ins with an abdication left out).
  // Charters (research above the Village Hall) are not counted: they are bought from the trader, apart from the rest.
  const counted = v => v.bought - (v.charters || 0);
  const visits = first.flatMap(r => r.visits.filter(v => v.reign === 0 && !v.abdicated && v.hour <= 60.5)), bought = visits.map(counted);
  const nights = visits.filter(v => v.away === 8).map(counted), firstVisit = first.map(r => counted(r.visits[0])), chartersBought = visits.reduce((a, v) => a + (v.charters || 0), 0);
  const felt = first.flatMap(r => r.felt.filter(f => f.reign === 0 && f.t > 1800)), payback = q(felt.map(f => f.payback), 0.5);
  console.log(`     purchases per check-in, charters not counted (first reign to 60h, ${visits.length} check-ins, ${chartersBought} charters left out): median ${median(bought)}, most ${Math.max(...bought)}, none ${Math.round(100 * bought.filter(x => !x).length / bought.length)}%; first check-in ${firstVisit.join(', ')}; after a night median ${median(nights)}, most ${Math.max(...nights)}`);
  console.log(`     every build or kind upgrade after the opening: payback median ${payback.toFixed(1)}h (10th pct ${q(felt.map(f => f.payback), 0.1).toFixed(1)}h, 90th ${q(felt.map(f => f.payback), 0.9).toFixed(1)}h); kind upgrades ${Math.round(100 * felt.filter(f => f.k === 'up').length / felt.length)}% of them`);
  gap('target: a check-in is a few purchases (median at most 5, charters not counted)', () => within(median(bought), 0, 5, 'median purchases per check-in'));
  gap('target: no check-in has more than 6 purchases (charters not counted)', () => assert.ok(Math.max(...bought) <= 6, 'most ' + Math.max(...bought) + '; check-ins over 6: ' + bought.filter(x => x > 6).length + ' of ' + bought.length));
  gap('target: the first check-in after the opening has at most 5 purchases (charters not counted)', () => assert.ok(Math.max(...firstVisit) <= 5, 'per map: ' + firstVisit.join(', ')));
  gap('target: a check-in after the night has at most 6 purchases (charters not counted)', () => assert.ok(Math.max(...nights) <= 6, 'most ' + Math.max(...nights) + ' (per night: ' + nights.join(', ') + ')'));
  gap('target: a build or kind upgrade pays for itself in 6 hours or more (median)', () => assert.ok(payback >= 6, 'median payback ' + payback.toFixed(1) + 'h'));
  gap('target: 35-45 buildings stand when the Palace is raised, on every map (the design target; the requirement above is a floor of 25)', () => assert.ok(first.every(r => r.buildingsAt.Palace >= 35 && r.buildingsAt.Palace <= 45),
    'buildings standing when the Palace is raised, per map: ' + first.map(r => r.seed + ': ' + (r.buildingsAt.Palace || '-')).join(', ')));
  gap('target: the third expansion within a day of the Palace', () => { const late = first.map(r => r.expansions[2] === null ? Infinity : r.expansions[2] - r.palace);
    assert.ok(late.every(x => x <= 24), 'hours from the Palace to the third expansion, per map: ' + late.map(x => isFinite(x) ? x.toFixed(1) : 'not in 72h').join(', ')); });
  // The Frontier (the fourth expansion) is late land: a first reign reaches it only once 20 Crowns are on offer.
  check('the Frontier is out of reach before 20 Crowns are on offer in a first reign, on every map', () => { for (const r of first12) if (r.expansions[3] !== null) assert.ok(r.crowns20 !== null && r.expansions[3] >= r.crowns20,
    `map ${r.seed}: Frontier at ${r.expansions[3].toFixed(1)}h, 20 Crowns at ${r.crowns20 === null ? '-' : r.crowns20.toFixed(1) + 'h'}`); });
  console.log('     Frontier in the first reign (72h): ' + first12.map(r => r.seed + ': ' + (r.expansions[3] === null ? 'not bought' : r.expansions[3].toFixed(1) + 'h, ' + r.frontierCrowns + ' Crowns on offer')).join(', '));
  { const fn = rows.filter(r => r.kind === 'fortnight'); console.log('     Frontier in a fortnight at 20 Crowns (reign: hours into it): ' + fn.map(r => r.seed + ': ' + ((r.frontier || []).map(f => f.reign + 1 + ':' + f.hours).join(' ') || 'never')).join(', ')); }

  // ── The jobs of the buildings (see data.js, TRADES): gold by kind, food and iron at the Palace and at 20 Crowns ──
  const pc = x => x === null || x === undefined ? '-' : Math.round(100 * x) + '%', share = (e, k) => (e && e.shares[k]) || 0;
  const shares = e => e ? Object.entries(e.shares).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + ' ' + pc(v)).join(' ') : '-';
  const midFill = r => { const v = r.visits.filter(v => v.reign === 0 && v.trades > 0 && v.hour <= r.palace + 0.1); return v.length ? mean(v.map(v => v.fill)) : null; };
  console.log('     map  gold by kind at the Palace / at 20 Crowns on offer; trades fed (mean to the Palace); forge run at the Palace; food store / upkeep (s) at the Palace and 20 Crowns; iron made / used / stock at the Palace; trades each Guildhall touches');
  for (const r of first) { const e = r.econPalace || {}, f = r.econ20 || {};
    console.log(`     ${String(r.seed).padStart(3)}  ${shares(r.econPalace)} / ${shares(r.econ20)}; ${pc(midFill(r))}; ${pc(e.run)}; ${Math.round(e.store)} / ${Math.round(f.store)}; ${(e.ironMade || 0).toFixed(1)} / ${(e.ironUsed || 0).toFixed(1)} / ${Math.round(e.ironStock || 0)}; ${(f.guilds || e.guilds || []).join(', ') || '-'}`); }
  // A map short of food leans on its forges and one short of iron on its Markets, by design; neither trade may vanish.
  const roles = (e, lo, hi) => { assert.ok(e, 'not reached'); const top = Object.entries(e.shares).sort((a, b) => b[1] - a[1])[0];
    assert.ok(top[1] <= hi && share(e, 'market') >= lo && share(e, 'smith') >= lo, shares(e)); };
  // Both trades must stay viable (a requirement). Leaning into one is now the player's choice of charters from the trader,
  // so "no kind more than 65%" is a target. The economy at the Palace is taken at the end of the check-in that raised it.
  for (const r of first) for (const [when, e] of [['the Palace', r.econPalace], ['20 Crowns on offer', r.econ20]])
    check(`map ${r.seed}: at ${when} Markets and Blacksmiths each make at least 10% of the gold`, () => roles(e, 0.1, 1));
  gap('target: at the Palace and at 20 Crowns on offer, on every map, no kind makes more than 65% of the gold', () => {
    const bad = first.flatMap(r => [['Palace', r.econPalace], ['20 Crowns', r.econ20]].filter(([, e]) => { try { roles(e, 0, 0.65); return false; } catch (x) { return true; } }).map(([w, e]) => `${r.seed} at ${w}: ${shares(e)}`));
    assert.ok(!bad.length, bad.join('; ')); });
  gap('target: at the Palace and at 20 Crowns on offer, on every map, Markets and Blacksmiths each make at least 20% of the gold and no kind more than half', () => {
    const bad = first.flatMap(r => [['Palace', r.econPalace], ['20 Crowns', r.econ20]].filter(([, e]) => { try { roles(e, 0.2, 0.5); return false; } catch (x) { return true; } }).map(([w, e]) => `${r.seed} at ${w}: ${shares(e)}`));
    assert.ok(!bad.length, bad.join('; ')); });
  gap('target: the trades are 50-90% fed on average through the mid game, on every map', () => assert.ok(first.every(r => midFill(r) >= 0.5 && midFill(r) <= 0.9), first.map(r => r.seed + ': ' + pc(midFill(r))).join(', ')));
  gap('target: Farms, Mills or food research are bought for the gold they bring, on every map', () => assert.ok(first.every(r => r.foodBuys.gold > 0), first.map(r => `${r.seed}: ${r.foodBuys.gold} for gold, ${r.foodBuys.hunger} for hunger`).join('; ')));
  gap('target: the food store stops growing once the trades are short (no more at 20 Crowns than at the Palace, or under an hour of upkeep)', () => assert.ok(first.every(r => r.econ20 && r.econPalace && (r.econ20.store <= r.econPalace.store * 1.05 || r.econ20.store < 3600)),
    first.map(r => `${r.seed}: ${r.econPalace ? Math.round(r.econPalace.store) : '-'}s to ${r.econ20 ? Math.round(r.econ20.store) : '-'}s`).join(', ')));
  gap('target: the forges run below full for part of the reign, on every map', () => assert.ok(first.every(r => r.visits.some(v => v.reign === 0 && v.smiths > 0 && v.run < 0.999)), first.map(r => r.seed + ': ' + r.visits.filter(v => v.reign === 0 && v.smiths > 0 && v.run < 0.999).length + ' check-ins').join(', ')));
  gap('target: a hall that needs iron waits longest for iron at no more than one check-in', () => { const n = r => r.visits.filter(v => v.reign === 0 && v.waits && v.waits.iron > 0 && Object.values(v.waits).every(x => (x === null ? Infinity : x) <= (v.waits.iron === null ? Infinity : v.waits.iron))).length;
    assert.ok(first.every(r => n(r) <= 1), first.map(r => r.seed + ': ' + n(r)).join(', ')); });
  gap('target: on every map a Guildhall touches at least two trades', () => assert.ok(first.every(r => Math.max(0, ...((r.econ20 || r.econPalace || {}).guilds || [])) >= 2), first.map(r => r.seed + ': ' + ((r.econ20 || r.econPalace || {}).guilds || []).join(',')).join('; ')));
  gap('target: on every map a Tavern touches at least two trades', () => assert.ok(first.every(r => Math.max(0, ...((r.econ20 || r.econPalace || {}).taverns || [])) >= 2), first.map(r => r.seed + ': ' + ((r.econ20 || r.econPalace || {}).taverns || []).join(',')).join('; ')));
  gap('target: a second Guildhall is bought on some maps', () => assert.ok(first.some(r => ((r.econ20 || r.econPalace || {}).guilds || []).length >= 2), 'Guildhalls per map: ' + first.map(r => r.seed + ': ' + ((r.econ20 || r.econPalace || {}).guilds || []).length).join(', ')));

  // ── The woodcutters: Lumber Camps eat spare food, trades first by default (see data.js, WOOD_FOOD). All targets, none required ──
  { const set = k => first.map(r => k === 'first' ? r : rows.find(x => x.kind === k && x.seed === r.seed)), main = set('nocamps'), camps = set('campsfirst');
    const wood = (r, hall) => r && r.econAt && r.econAt[hall] ? r.econAt[hall].wood : null, ratio = (a, b, hall) => wood(a, hall) !== null && wood(b, hall) > 0 ? wood(a, hall) / wood(b, hall) : null;
    const campFed = r => { const v = r.visits.filter(v => v.reign === 0 && v.camps > 0 && v.campWanted > 0 && (r.palace === null || v.hour <= r.palace + 0.1)); return v.length ? mean(v.map(v => v.campSupply)) : null; };
    const want = r => { const e = r.econAt && r.econAt.Castle; return e && e.surplus > 0 ? e.campWanted / e.surplus : null; };
    const f1 = x => x === null ? '-' : x.toFixed(1), f2 = x => x === null ? '-' : x.toFixed(2);
    console.log('     map  wood/s at Keep / Castle / Palace: before camps ate | trades first | woodcutters first; Palace (h) the same three; camps fed (mean to the Palace) trades first / woodcutters first; spare food the camps want at the Castle');
    first.forEach((r, i) => console.log(`     ${String(r.seed).padStart(3)}  ${['Keep', 'Castle', 'Palace'].map(h => f1(wood(main[i], h))).join(' / ')} | ${['Keep', 'Castle', 'Palace'].map(h => f1(wood(r, h))).join(' / ')} | ${['Keep', 'Castle', 'Palace'].map(h => f1(wood(camps[i], h))).join(' / ')}; ${hrs([main[i].palace, r.palace, camps[i].palace])}; ${pc(campFed(r))} / ${pc(campFed(camps[i]))}; ${pc(want(r))}`));
    for (const hall of ['Keep', 'Castle', 'Palace']) {
      const t = first.map((r, i) => ratio(r, main[i], hall)), c = first.map((r, i) => ratio(camps[i], main[i], hall));
      console.log(`     wood at the ${hall} against before the camps ate, median of six maps: trades first ×${f2(median(t))} (${t.map(f2).join(', ')}), woodcutters first ×${f2(median(c))} (${c.map(f2).join(', ')})`);
      gap(`target: wood income at the ${hall} 1.5 to 2.5 times what it was before the camps ate (median of six maps, trades first)`, () => within(median(t), 1.5, 2.5, 'median ratio, maps ' + t.map(f2).join(', '))); }
    gap('target: at the Castle the camps want 25-40% of the spare food, so the setting is a real choice (median of six maps, trades first)', () => within(median(first.map(want)), 0.25, 0.4, 'median share, maps ' + first.map(r => pc(want(r))).join(', ')));
    { const a = first.map(campFed), b = camps.map(campFed);
      console.log(`     camps fed on average to the Palace: trades first ${pc(mean(a.filter(x => x !== null)))} (${a.map(pc).join(', ')}), woodcutters first ${pc(mean(b.filter(x => x !== null)))} (${b.map(pc).join(', ')})`);
      gap('target: woodcutters first feeds the camps better than trades first, on every map', () => assert.ok(a.every((x, i) => x !== null && b[i] !== null && b[i] > x), 'per map: ' + first.map((r, i) => `${r.seed}: ${pc(a[i])} to ${pc(b[i])}`).join(', '))); }
    console.log(`     gold/s at the Palace, before the camps ate / trades first / woodcutters first: ${first.map((r, i) => `${r.seed}: ${[main[i], r, camps[i]].map(x => x.econPalace ? sim0fmt(x.econPalace.gold) : '-').join(' / ')}`).join('; ')}`); }

  // ── The Sawmill: where the bot puts it, and the wood it adds against the same reign with no Sawmill. All targets, none required ──
  { const none = first.map(r => rows.find(x => x.kind === 'nosaw' && x.seed === r.seed)), wood = (r, hall) => r && r.econAt && r.econAt[hall] ? r.econAt[hall].wood : null;
    const saws = r => (r.econPalace && r.econPalace.saws) || [], f1 = x => x === null ? '-' : x.toFixed(1), f2 = x => x === null ? '-' : x.toFixed(2);
    console.log('     map  Sawmills at the Palace (Lumber Camps each touches, w = by water); first Sawmill (h); wood/s at Keep / Castle / Palace: no Sawmill | with; Palace (h) no Sawmill / with');
    first.forEach((r, i) => { const f = r.firsts.find(x => x.what === 'sawmill');
      console.log(`     ${String(r.seed).padStart(3)}  ${saws(r).map(s => s.camps + (s.water ? 'w' : '')).join(', ') || 'none'}; ${f ? f.t : '-'}; ${['Keep', 'Castle', 'Palace'].map(h => f1(wood(none[i], h))).join(' / ')} | ${['Keep', 'Castle', 'Palace'].map(h => f1(wood(r, h))).join(' / ')}; ${hrs([none[i].palace, r.palace]).replace(', ', ' / ')}`); });
    gap('target: every Sawmill standing at the Palace touches at least two Lumber Camps, on every map', () => assert.ok(first.every(r => saws(r).length && saws(r).every(s => s.camps >= 2)),
      first.map(r => `${r.seed}: ${saws(r).map(s => s.camps + (s.water ? 'w' : '')).join(',') || 'none'}`).join('; ')));
    for (const hall of ['Keep', 'Castle', 'Palace']) { const t = first.map((r, i) => wood(r, hall) !== null && wood(none[i], hall) > 0 ? wood(r, hall) / wood(none[i], hall) : null);
      console.log(`     wood at the ${hall} against no Sawmill, median of six maps: ×${f2(median(t))} (${t.map(f2).join(', ')})`);
      if (hall === 'Palace') gap(`target: wood income at the ${hall} higher with the Sawmill than without (median of six maps)`, () => assert.ok(median(t) > 1.05, 'median ratio ×' + f2(median(t)) + ', maps ' + t.map(f2).join(', '))); }
    // An early Sawmill (the first plot touching a camp): what it adds at the Keep and the Castle, where the reference bot has none yet.
    const eager = first.map(r => rows.find(x => x.kind === 'eagersaw' && x.seed === r.seed));
    console.log('     an early Sawmill: map  first Sawmill (h); Sawmills at the Palace; wood/s at Keep / Castle / Palace; Keep / Castle / Palace (h)');
    eager.forEach(r => { const f = r.firsts.find(x => x.what === 'sawmill');
      console.log(`     ${String(r.seed).padStart(3)}  ${f ? f.t : '-'}; ${saws(r).map(s => s.camps + (s.water ? 'w' : '')).join(', ') || 'none'}; ${['Keep', 'Castle', 'Palace'].map(h => f1(wood(r, h))).join(' / ')}; ${hrs([r.keep, r.castle, r.palace]).replace(/, /g, ' / ')}`); });
    for (const hall of ['Keep', 'Castle', 'Palace']) { const t = eager.map((r, i) => wood(r, hall) !== null && wood(none[i], hall) > 0 ? wood(r, hall) / wood(none[i], hall) : null);
      console.log(`     an early Sawmill: wood at the ${hall} against no Sawmill, median of six maps: ×${f2(median(t))} (${t.map(f2).join(', ')})`);
      if (hall === 'Castle') gap('target: with an early Sawmill, wood income at the Castle is higher than without one (median of six maps)', () => assert.ok(median(t) > 1.05, 'median ratio ×' + f2(median(t)) + ', maps ' + t.map(f2).join(', '))); } }

  // ── Later reigns: the halls past the Palace come about when 20 Crowns are on offer, so a reign that ends there raises them ──
  // A reign begun with 30 Crowns held opens the Royal Palace (level 6); one begun with 75 the Imperial Palace (level 7).
  for (const [kind, held, name, key] of [['royal', 30, 'Royal Palace', 'royalAffordable'], ['imperial', 75, 'Imperial Palace', 'imperialAffordable']]) {
    const rs = rows.filter(r => r.kind === kind), lead = r => r[key] === null || r.crowns20 === null ? null : r[key] - r.crowns20;
    const per = () => rs.map(r => `${r.seed}: ${lead(r) === null ? (r[key] === null ? 'not in 72h' : 'no 20 Crowns') : (lead(r) >= 0 ? '+' : '') + lead(r).toFixed(1)}`).join(', ');
    console.log(`     reign started with ${held} Crowns held, map: Palace / 20 Crowns on offer / ${name} affordable (h): ` + rs.map(r => `${r.seed}: ${hrs([r.palace, r.crowns20, r[key]]).replace(/, /g, ' / ')}`).join('; '));
    { const l = rs.map(lead).filter(x => x !== null); console.log(`     ${name}, twelve maps: hours from 20 Crowns on offer to affordable, median ${l.length ? (median(l) >= 0 ? '+' : '') + median(l).toFixed(1) : '-'}, earliest ${l.length ? Math.min(...l).toFixed(1) : '-'}, latest ${l.length ? '+' + Math.max(...l).toFixed(1) : '-'}`); }
    // No later than two check-ins after 20 Crowns: two daytime check-ins are 8.1 hours apart (4 hours away and a
    // 3-minute visit, twice), so the limit is written as 8.5 hours.
    check(`a reign started with ${held} Crowns held: the ${name} is affordable no later than two check-ins (8.5 hours) after 20 Crowns are on offer, on every map`, () =>
      assert.ok(rs.every(r => lead(r) !== null && lead(r) <= 8.5), `hours from 20 Crowns on offer to the ${name} affordable, per map: ` + per()));
    gap(`target: a reign started with ${held} Crowns held: the ${name} is affordable within 6 hours either side of 20 Crowns on offer, on every map`, () =>
      assert.ok(rs.every(r => lead(r) !== null && Math.abs(lead(r)) <= 6), 'per map: ' + per()));
  }

  // ── What checking in more often is worth: a week abdicating at 20 Crowns ──
  const week = n => rows.filter(r => r.kind === 'week' && r.checkins === n), crowns = r => r.weekCrowns === null ? r.crowns + r.pending : r.weekCrowns;
  const wk = n => mean(week(n).map(crowns)), five = wk(5);
  for (const n of [2, 5, 49, 0]) console.log(`     ${(n ? n + ' a day' : 'never closed').padEnd(13)} Crowns at 7 days ${week(n).map(crowns).join(', ')}; mean ${wk(n).toFixed(1)}, ${Math.round(100 * wk(n) / five)}% of five a day | Palace ${hrs(week(n).map(r => r.palace))}h`);
  check('two check-ins a day end the week with at least 75% of the Crowns of five a day (mean of six maps)', () => assert.ok(wk(2) >= 0.75 * five, `${Math.round(100 * wk(2) / five)}%`));
  check('49 check-ins a day end the week with at most 115% of the Crowns of five a day', () => assert.ok(wk(49) <= 1.15 * five, `${Math.round(100 * wk(49) / five)}%`));
  check('a game that is never closed ends the week with at most 105% of the Crowns of five a day', () => assert.ok(wk(0) <= 1.05 * five, `${Math.round(100 * wk(0) / five)}%`));
  // Later reigns: a check-in may buy more as Crowns raise income (purchases per check-in are printed, not held to a
  // target), but a reign must not become very fast. Two weeks at five check-ins a day abdicating at 20 Crowns, every
  // completed reign after the first, every map; and the last hall of a reign begun with 30 (75) Crowns held.
  { const two = rows.filter(r => r.kind === 'fortnight');
    const per = Array.from({ length: Math.max(...two.map(r => r.reigns.length + 1)) }, (_, i) => i).map(reign => two.flatMap(r => r.visits.filter(v => v.reign === reign && !v.abdicated)).map(counted)).filter(b => b.length);
    console.log('     purchases per check-in by reign, two weeks at five a day abdicating at 20 Crowns, charters not counted (information): ' +
      per.map((b, i) => `reign ${i + 1} median ${median(b)}, most ${Math.max(...b)} (${b.length} check-ins)`).join('; '));
    // A reign is measured from the abdication that starts it to the one that ends it; the reign still running at 336 h is left out.
    console.log('     completed reigns (h, abdication to abdication), two weeks at five a day abdicating at 20 Crowns, per map: ' + two.map(r => `${r.seed}: ${r.reigns.length} reigns ${r.reigns.map(x => x.hours.toFixed(0)).join('/')}`).join('; ') + `; Crowns held at 336h ${two.map(r => r.crowns).join(', ')}`);
    const later = two.map(r => ({ seed: r.seed, hours: r.reigns.slice(1).map(x => x.hours) })), list = () => later.map(r => r.seed + ': ' + (r.hours.map(h => h.toFixed(1)).join('/') || 'none')).join(', ');
    check(`no completed reign after the first is shorter than ${LATER_REIGN_FLOOR} hours (two weeks, five a day, abdicating at 20 Crowns)`, () =>
      assert.ok(later.every(r => r.hours.length >= 3 && r.hours.every(h => h >= LATER_REIGN_FLOOR)), 'later reigns per map (at least three must complete): ' + list()));
    gap(`target: a later reign is not very fast: every completed reign after the first lasts at least ${LATER_REIGN_HOURS} hours`, () =>
      assert.ok(later.every(r => r.hours.every(h => h >= LATER_REIGN_HOURS)), 'per map, shortest later reign and how many are under ' + LATER_REIGN_HOURS + 'h: ' + later.map(r => `${r.seed}: ${r.hours.length ? Math.min(...r.hours).toFixed(1) + 'h, ' + r.hours.filter(h => h < LATER_REIGN_HOURS).length + ' of ' + r.hours.length : 'none'}`).join('; ')));
    // Reign lengths come in steps of a check-in (about 4 hours), so one reign against the one before is noise: compare the
    // mean of the last three completed reigns with the mean of reigns 2 to 4.
    gap('target: later reigns stop shrinking: the last three completed reigns average at least 80% of reigns 2 to 4', () => {
      const avg = a => a.reduce((x, y) => x + y, 0) / a.length, trend = later.filter(r => r.hours.length >= 6).map(r => ({ seed: r.seed, early: avg(r.hours.slice(0, 3)), late: avg(r.hours.slice(-3)) }));
      assert.ok(trend.length === later.length && trend.every(x => x.late >= 0.8 * x.early), trend.map(x => `${x.seed}: ${x.late.toFixed(1)}h against ${x.early.toFixed(1)}h (${Math.round(100 * x.late / x.early)}%)`).join(', ') + (trend.length < later.length ? '; some maps completed fewer than 7 reigns' : '')); });
    for (const [kind, name, key] of [['royal', 'Royal Palace', 'royalAffordable'], ['imperial', 'Imperial Palace', 'imperialAffordable']]) { const rs = rows.filter(r => r.kind === kind);
      gap(`target: the ${name}, the last hall of its reign, is not affordable in under ${LATER_REIGN_HOURS} hours, on every map`, () =>
        assert.ok(rs.every(r => r[key] !== null && r[key] >= LATER_REIGN_HOURS), 'hours to affordable per map: ' + rs.map(r => r.seed + ': ' + hrs([r[key]])).join(', '))); } }
  check('nobody starves in a week at any frequency', () => { const bad = rows.filter(r => r.kind === 'week' && (r.starvedHours > 0.25 || r.lostPop >= 1)); assert.ok(!bad.length, bad.map(r => `map ${r.seed} at ${r.checkins} a day: ${r.starvedHours.toFixed(1)}h`).join('; ')); });

  // ── Nothing rewards keeping the game open or holding purchases back ──
  { const one = rows.filter(r => r.kind === 'onebuy'), base = week(5).filter(r => one.some(o => o.seed === r.seed));
    const a = mean(one.map(crowns)), b = mean(base.map(crowns));
    console.log(`     five check-ins a day, buying at one of them only: Crowns at 7 days ${one.map(crowns).join(', ')} against ${base.map(crowns).join(', ')}`);
    check('buying at one check-in a day and resting through the others is not the better way to play', () => assert.ok(a <= b, `${a.toFixed(1)} Crowns against ${b.toFixed(1)}`)); }
  for (const seed of MAPS) { const [idle, tapper] = [0, 3].map(t => rows.find(r => r.kind === 'taps' && r.seed === seed && r.taps === t));
    // The bot taps whenever the game shows the button (sim.canCollect), three times a second.
    const notSooner = (a, b) => b == null || (a != null && a >= b);
    check(`map ${seed}: tapping whenever the button shows brings no hall sooner (the Manor at most 2 minutes) and at most 30% more gold in a day`, () => {
      const msg = `Manor ${tapper.manorMin} v ${idle.manorMin} min, Keep ${tapper.keep} v ${idle.keep} h, Castle ${tapper.castle} v ${idle.castle} h, gold ${Math.round(100 * tapper.lifetimeGold / idle.lifetimeGold - 100)}% more`;
      console.log(`     map ${seed}, tapping against not: ${msg}`);
      assert.ok(tapper.manorMin >= idle.manorMin - 2, msg);
      assert.ok(notSooner(tapper.keep, idle.keep) && notSooner(tapper.castle, idle.castle), msg);
      assert.ok(tapper.lifetimeGold <= 1.3 * idle.lifetimeGold, msg);
    }); }
  { const simple = rows.filter(r => r.kind === 'simple'); // informational: a buyer that just takes the cheapest thing under a tenth of the hall
    console.log(`     simple buyer (cheapest first), maps ${simple.map(r => r.seed).join(', ')}: Manor ${simple.map(r => r.manorMin === null ? '-' : r.manorMin.toFixed(0) + 'm').join(', ')} | Keep ${hrs(simple.map(r => r.keep))}h | Castle ${hrs(simple.map(r => r.castle))}h | Palace ${hrs(simple.map(r => r.palace))}h`); }

  console.log(`\n${failed ? failed + ' failed' : 'all requirements passed'}${gaps ? `; ${gaps} target${gaps > 1 ? 's' : ''} not met yet (GAP lines above)` : ''}`); process.exit(failed ? 1 : 0);
}).catch(e => { console.error(e); process.exit(1); });
