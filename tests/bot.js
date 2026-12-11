'use strict';
// Balance bot: plays the simulation headlessly and prints a progression report.
//   node tests/bot.js [hours=72] [policy=none] [seeds=11,22,33] [check-ins per day=5]
//   node tests/bot.js compare [hours=168] [seeds=11,22,33]    two against five check-ins a day, abdicating at 20 Crowns
// Deterministic: the map comes from the seed and the bot makes no random choices, so the same
// arguments always print the same numbers. No dependencies.
//
// Check-in play (the default). The bot plays an opening session with the game open (25 minutes), then goes away
// and comes back a set number of times a day: N-1 even gaps across a 16-hour day and an 8-hour night (2 a day =
// every 12 hours). Time away is credited through creditAway, exactly as the game does on load, so the offline
// cap applies and long runs are quick to simulate. Each check-in is three minutes with the game open.
// A check-in at which the bot abdicates runs on for an opening session in the new kingdom.
// With 0 check-ins a day the bot never closes the game and acts every second, as it always used to.
//
// The bot is a careful player who wants the next hall. Whenever it acts it:
//   1. claims a finished decree;
//   2. if food income is under 10% of upkeep, or the farms could not feed a full town, buys only food;
//   3. else if housing is within 5% of jobs, buys only housing; and waits while villagers are still moving in;
//   4. else buys the hall if it can. Otherwise it works out which material the hall will wait longest for, and
//      for how long, and makes only purchases that leave the hall no later: ones that cost none of that material,
//      ones that add enough of it to pay for themselves within the wait (best payback first), and small change
//      (land and a first building of each kind may cost up to a quarter of the wait, anything else 3%).
//      It never lets a purchase run another hall material short, and it skips producers of a material it
//      already holds far more of than anything it wants costs (noGlut: true turns that off: a careless buyer).
// Charters (research above the Village Hall) come only from the trader: the bot weighs the ones on offer like
// anything else, and sends a visit away only when it can afford none of it and another visit waits. It takes the visit's
// catch-up offer (see traderLagging) while the trade it helps makes under 20% of the gold, unless it delays the hall.
// A second, much simpler buyer (buyer: 'simple') cross-checks that the milestones belong to the game and not to
// rule 4: it keeps rules 1 to 3, buys the hall when it can, and otherwise buys the cheapest thing on offer that
// costs at most a tenth (share) of what the next hall costs. It estimates nothing. buyer: 'greedy' is the same with
// no limit: it always takes the cheapest thing it can pay for, so it never saves for a hall on purpose.
// Policy: none = never abdicate; castle = as soon as the game allows; crowns:N = whenever N Crowns are on offer;
// once:N = the first time only; cycle:N:M = at N Crowns until minute M, then build up; pct:P = when the Crown
// multiplier would rise by P percent. Taps (option taps): hand collections per second while the game is open.
// feedFirst: 'camps' plays with the spare food going first to the Lumber Camps (the town setting); the default, as
// in the game, is 'trades'. The bot never changes it during a run.
//
// It reports, per check-in, how many purchases it made (builds, kind upgrades, other, and how many of them were
// charters: research above the Village Hall, which the purchases-per-check-in targets leave out), and the payback time of
// what it bought: the time the town needs to earn the price divided by the share of gold income the purchase adds, as the
// spend-weighted median per hall level.
const { loadSim } = require('./harness');
const sum = c => Object.values(c).reduce((a, b) => a + b, 0);
const NO_GOAL_PAYBACK = 1e9 - 1; // with no next hall, any purchase that adds something may be made (own() is 1e9 for one that adds nothing)

function play(seed, opts) {
  opts = opts || {};
  const { hours: HOURS = 4, policy: POLICY = 'none', taps: TAPS = 0, patch } = opts;
  const STAMPS = ((opts && opts.stamps) || [10, 60, 180, 240, 360, 480]).filter(m => m <= HOURS * 60), NEED = POLICY.startsWith('crowns:') ? +POLICY.slice(7) : Infinity;
  const CYCLE = POLICY.startsWith('cycle:') ? POLICY.slice(6).split(':').map(Number) : null; // cycle:N:M = abdicate at N Crowns until minute M, then build up
  const GLUT = !(opts && opts.noGlut);
  const SAW_FRESH = opts.sawFresh || 2, SAW_MIN = opts.sawMin || 1; // a first Sawmill goes where it touches SAW_FRESH Lumber Camps (any after the Castle has stood three check-ins), later ones SAW_MIN
  // Check-in play: an opening session played second by second, then the bot is away between check-ins. Time away is
  // credited through creditAway, as the game does on load, and each check-in buys what the policy allows at once.
  const SIMPLE = opts.buyer === 'greedy' ? Infinity : opts.buyer === 'simple' ? opts.share || 0.1 : 0; // see act()
  const TICK = (opts && opts.tick) || 0.5, CHECKINS = (opts && opts.checkins) || 0, SESSION = (opts && opts.session) || 25, VISIT = (opts && opts.visit) || 3;
  const GAPS = !CHECKINS ? [] : CHECKINS === 1 ? [24] : CHECKINS === 2 ? [12, 12] : Array(CHECKINS - 1).fill(16 / (CHECKINS - 1)).concat(8); // hours; the last is the night
  const sim = loadSim(patch);
  const s = sim.newState(0); s.run = sim.newRun(seed, opts && opts.crowns); // with Crowns held, the head start a new kingdom gets
  if (opts && opts.crowns) s.meta.crowns = s.meta.bonusCrowns = opts.crowns; // what-if: start with Crowns already held
  if (opts.feedFirst) s.meta.feedFirst = opts.feedFirst; // kept through every abdication, as in the game
  sim.setState(s);
  const B = sim.BUILDINGS, out = { seed, marks: {}, stamps: {}, prestiges: [], visits: [], paybacks: [], firsts: [], felt: [], kinds: { build: 0, up: 0, other: 0 }, names: [], foodBuys: { hunger: 0, gold: 0 }, buys: 0, charters: 0, moves: 0, frontier: [], fresh: 0, starve: 0, peakGold: 0, spent: { build: 0, up: 0, research: 0, hall: 0, expand: 0, rep: 0, clear: 0, clearGuild: 0 } };
  const run = () => sim.state.run;
  const plots = () => { const r = sim.mapRadius(), o = [];
    for (let x = sim.MAP_MID - r; x <= sim.MAP_MID + r; x++) for (let y = sim.MAP_MID - r; y <= sim.MAP_MID + r; y++) if (!run().tiles[x + ',' + y] && run().terrain[x][y] === 'plain') o.push([x, y]);
    return o; };
  // opts.relocate: at a check-in, up to two moves of a Lumber Camp, Quarry, Farm or Mine to an open plot at least +50%
  // better, when the loss (a quarter of what it cost) is under an hour of income. Moving is demolish and build again.
  const relocate = () => { let moved = 0;
    for (let n = 0; n < 2; n++) { let best = null; const ps = plots();
      for (const k in run().tiles) { const tl = run().tiles[k]; if (tl.kind !== 'building' || !['lumber', 'quarry', 'farm', 'mine'].includes(tl.id)) continue;
        const [x, y] = k.split(',').map(Number), has = sim.adjBonus(tl.id, x, y);
        for (const [a, c] of ps) { const g = sim.adjBonus(tl.id, a, c) - has; if (g >= 0.5 && (!best || g > best.g)) best = { g, k, to: a + ',' + c, id: tl.id }; } }
      if (!best) break;
      const back = sim.demolishRefund(run().tiles[best.k]); if (Object.keys(back).some(r => back[r] / 3 > Math.max(1, sim.calc.base[r] || 0) * 3600)) break;
      sim.demolish(best.k); sim.setState(sim.state);
      if (!sim.build(best.to, best.id).ok) { sim.build(best.k, best.id); sim.setState(sim.state); break; }
      sim.setState(sim.state); moved++; out.moves++; }
    return moved; };
  // The land at a check-in: borders bought, open plots, open plots worth +100% to a camp, quarry or farm (a double site), buildings.
  const land = () => { const r = sim.mapRadius(); let free = 0, bld = 0, d = 0;
    for (let x = sim.MAP_MID - r; x <= sim.MAP_MID + r; x++) for (let y = sim.MAP_MID - r; y <= sim.MAP_MID + r; y++) { const tl = run().tiles[x + ',' + y];
      if (tl) { if (tl.kind === 'building') bld++; } else if (run().terrain[x][y] === 'plain') { free++; if (['lumber', 'quarry', 'farm'].some(id => sim.adjBonus(id, x, y) >= 1)) d++; } }
    return { exp: run().exp, free, bld, freeDouble: d }; };
  // Where to build: the bonus the plot gives, plus a little for each neighbour it would boost (a Guildhall goes where it
  // touches the most trades). A Market or Blacksmith also likes a plot with an open neighbour that touches another
  // trade: a site for a Guildhall that would boost both.
  const trade = t => t && t.kind === 'building' && (t.id === 'market' || t.id === 'smith');
  const guildSite = (x, y) => sim.neighbors(x, y).some(([a, b]) => { const k = a + ',' + b; return !run().tiles[k] && run().terrain[a][b] === 'plain' &&
    sim.neighbors(a, b).some(([c, d]) => !(c === x && d === y) && trade(run().tiles[c + ',' + d])); });
  // A Sawmill goes where it touches the most Lumber Camps, by water when that ties.
  const bestPlot = (id, ps) => { let best = null, bs = -1; for (const [x, y] of ps) { const v = id === 'sawmill' ? sim.givesTo(id, x, y) + 0.1 * sim.byWater(x, y)
    : sim.adjBonus(id, x, y) + 0.3 * sim.givesTo(id, x, y) + (id === 'market' || id === 'smith' ? 0.3 * guildSite(x, y) : 0); if (v > bs) { bs = v; best = x + ',' + y; } } return best; };
  function candidates() {
    const c = [], ps = plots(), hl = sim.hallLevel();
    if (ps.length) for (const id of sim.BUILD_ORDER) if (B[id].hall <= hl) c.push({ k: 'build', id, cost: sim.buildCost(id), food: !!(B[id].out && B[id].out.food), house: !!B[id].house, go: () => sim.build(bestPlot(id, ps), id) });
    if (sim.nextHallOpen()) c.push({ k: 'hall', id: 'hall', key: sim.HALL_KEY, cost: sim.upgradeCost(run().tiles[sim.HALL_KEY]), go: () => sim.upgrade(sim.HALL_KEY) }); // none past the last hall, or while the next needs more Crowns held
    for (const id of sim.BUILD_ORDER) if (sim.count(id) > 0 && sim.kindLevel(id) < sim.MAX_LEVEL) // one upgrade raises every building of the kind
      c.push({ k: 'up', id, cost: sim.kindUpgradeCost(id), food: !!(B[id].out && B[id].out.food), house: !!B[id].house, go: () => sim.upgradeKind(id) });
    for (const r of sim.RESEARCH) if (!sim.hasResearch(r.id) && r.hall <= hl && (!sim.isCharter(r) || sim.traderOffers().includes(r.id))) c.push({ k: 'research', id: r.id, mult: r.mult, cost: r.cost, food: !!(r.mult && (r.mult.farm || r.mult.mill)), go: () => sim.buyResearch(r.id) });
    if (!ps.length && sim.BUILD_ORDER.some(id => B[id].hall <= hl && sim.count(id) === 0)) { // map full and a new building type is waiting: clear one tile for it
      const r = sim.mapRadius(); let spot = null;
      for (let x = sim.MAP_MID - r; x <= sim.MAP_MID + r && !spot; x++) for (let y = sim.MAP_MID - r; y <= sim.MAP_MID + r; y++) if (!run().tiles[x + ',' + y] && run().terrain[x][y] !== 'plain') { spot = x + ',' + y; break; }
      if (spot) c.push({ k: 'clear', cost: sim.clearCost(), go: () => sim.clearLand(spot) });
    }
    // A first Guildhall with no open plot beside a trade: clear the forest, hill or water tile that touches the most
    // Markets and Blacksmiths (ties: the one whose neighbours lose least terrain bonus) and build it there, as a player would.
    if (B.guild.hall <= hl && sim.count('guild') === 0 && !ps.some(([x, y]) => sim.neighbors(x, y).some(([a, b]) => trade(run().tiles[a + ',' + b])))) {
      const r = sim.mapRadius(); let spot = null, best = 0, bestLoss = 0;
      for (let x = sim.MAP_MID - r; x <= sim.MAP_MID + r; x++) for (let y = sim.MAP_MID - r; y <= sim.MAP_MID + r; y++) {
        const k = x + ',' + y, terr = run().terrain[x][y]; if (run().tiles[k] || terr === 'plain') continue;
        const nb = sim.neighbors(x, y).map(([a, b]) => run().tiles[a + ',' + b]).filter(Boolean), n = nb.filter(trade).length;
        const loss = nb.filter(t => t.kind === 'building' && B[t.id].adj && B[t.id].adj.terrain && B[t.id].adj.terrain[terr]).length;
        if (n > best || (n === best && n > 0 && loss < bestLoss)) { best = n; bestLoss = loss; spot = k; } }
      if (spot) { const cost = Object.assign({}, sim.clearCost()); sim.addCost(cost, sim.buildCost('guild'));
        c.push({ k: 'clearGuild', id: 'guild', cost, go: () => { sim.clearLand(spot); sim.build(spot, 'guild'); } }); }
    }
    if (run().exp < sim.EXPAND_COST.length) c.push({ k: 'expand', cost: sim.EXPAND_COST[run().exp], go: () => sim.expand() });
    for (const r of sim.REPEATABLES) if (r.hall <= hl) c.push({ k: 'rep', id: r.id, cost: sim.repCost(r), food: r.id === 'food', house: r.id === 'housing', go: () => sim.buyRepeatable(r.id) });
    return c;
  }
  let reignStart = 0, now = 0; const seen = {};
  // A first Guildhall that touches one trade counts as a new kind once the Castle has stood three check-ins (about 12 hours).
  let castleAt = null; const castleAged = () => { if (sim.hallLevel() < 4) { castleAt = null; return false; } if (castleAt === null) castleAt = now; return now - castleAt >= 12 * 3600; };
  function act() {
    let bought = 0;
    for (let i = 0; i < 20; i++) {
      sim.setState(sim.state); const C = sim.calc, goal = sim.nextHallOpen(); // goal: there is a next hall to save for
      while (sim.decreeDone()) sim.claimDecree();
      // The trader: an offer it cannot afford is sent away only when another visit waits behind it.
      while (sim.traderOffers().length && run().trader.queued > 0 && !sim.traderOffers().some(id => sim.canAfford(sim.RESEARCH.find(r => r.id === id).cost))) sim.dismissTrader();
      { const lv = sim.hallLevel(), key = 'hall' + (lv + 1) + 'affordable'; // when a hall past the Palace can first be paid for (at a check-in)
        if (out.prestiges.length === 0 && lv >= 5 && goal && !out.marks[key] && sim.canAfford(sim.upgradeCost(run().tiles[sim.HALL_KEY]))) out.marks[key] = { min: +(now / 60).toFixed(1) }; }
      let c = candidates();
      const net = C.foodMade - C.eaten; // the food balance before the trades eat any: what feeds the town
      const hungry = net < 0.1 * C.eaten && !(net > 0 && run().res.food > C.eaten * 600);
      const cramped = C.cap < C.need * 1.05 + 3;
      // Food-bound: the farms could not feed the town if every home were full. Then food comes first, if any is affordable.
      const foodBound = !hungry && C.foodMade < sim.upkeep(C.cap) * 1.05 && c.some(a => a.food && sim.canAfford(a.cost));
      if (hungry || foodBound) c = c.filter(a => a.food);
      else if (cramped) c = c.filter(a => a.house);
      else {
        if (C.staff < 1) return bought; // housing is there: wait for villagers to move in
        const nt = Object.keys(run().tiles).length, nf = sim.count('farm') + sim.count('mill'), roomy = C.cap >= C.need * 1.25 + 10, few = plots().length <= 3;
        // No point raising output of a material already piled up far beyond anything on the shopping list. A hall's
        // price is the yardstick for what counts as a small purchase: the next hall's, or with no next hall to raise,
        // the price of the hall that stands (never the price of one that is shut).
        const lim = 0.2 * sum(sim.TILE_KINDS.hall.upgradeCost({ level: goal ? sim.hallLevel() : Math.max(1, sim.hallLevel() - 1) })), want = {};
        for (const a of c) if (a.k === 'hall' || a.k === 'expand' || a.k === 'research' || sum(a.cost) <= lim) for (const r in a.cost) want[r] = Math.max(want[r] || 0, a.cost[r]);
        // A building that makes nothing itself but boosts producers (the Sawmill) counts as a producer of what they make.
        const makes = id => B[id].out ? Object.keys(B[id].out) : [...new Set(sim.BUILD_ORDER.filter(o => B[o].out && B[o].adj && B[o].adj.building && B[o].adj.building[id]).flatMap(o => Object.keys(B[o].out)))];
        const glut = a => GLUT && (a.k === 'up' || a.k === 'build') && B[a.id] && sim.count(a.id) > 0 && makes(a.id).length && makes(a.id).every(r => r !== 'gold' && r !== 'food' && run().res[r] > 5 * (want[r] || 0) + 1000);
        c = c.filter(a => !glut(a));
        // Food is bought here for the gold it brings through the Markets (see gain); new Farms and Mills only while
        // they hold under a fifth of the plots, which the town also needs for homes and trades.
        c = c.filter(a => (a.food && a.k === 'build' ? nf < 0.22 * nt : true) && !(a.house && roomy) && !(a.k === 'build' && sim.count(a.id) > 0 && few));
      }
      // A Guildhall only goes where it boosts a trade: the first is a new kind worth having once it can touch two.
      // A Sawmill only where it touches a Lumber Camp.
      const touches = a => { const key = bestPlot(a.id, plots()); return key ? sim.givesTo(a.id, ...key.split(',').map(Number)) : 0; };
      const sawOk = a => touches(a) >= (sim.count('sawmill') || castleAged() ? SAW_MIN : SAW_FRESH);
      c = c.filter(a => sim.canAfford(a.cost) && !(a.k === 'build' && ((a.id === 'guild' && !touches(a)) || (a.id === 'sawmill' && !sawOk(a))))).sort((a, b) => sum(a.cost) - sum(b.cost));
      if (!c.length) return bought;
      let pick = c[0];
      if (!hungry && !foodBound && !cramped) {
        // The hall is the goal, if there is a next one. L is the material it will wait longest for and eta that wait at today's rates.
        const hcost = goal ? sim.upgradeCost(run().tiles[sim.HALL_KEY]) : {}, res = run().res;
        let L = 'gold', eta = 0;
        for (const r in hcost) if (res[r] < hcost[r]) { const w = C.base[r] > 0 ? (hcost[r] - res[r]) / C.base[r] : Infinity; if (w >= eta) { eta = w; L = r; } }
        // What a purchase adds per second of material r: the town's own rules run with the purchase made (on the plot
        // the bot would pick), staffed as now, so the gold a Farm brings through
        // the trades, the iron a Blacksmith takes from the hall and a Guildhall's neighbours all count. Food is counted
        // before the trades eat it (what feeds the town).
        const S0 = sim.compute({ staff: C.staff }), seenIf = new Map();
        const whatIf = a => {
          if (seenIf.has(a)) return seenIf.get(a);
          const R = run(); let after = null;
          if (a.k === 'build') { const key = bestPlot(a.id, plots()); if (key) { R.tiles[key] = { kind: 'building', id: a.id }; after = sim.compute({ staff: C.staff }); delete R.tiles[key]; } }
          else if (a.k === 'up') { R.levels[a.id]++; after = sim.compute({ staff: C.staff }); R.levels[a.id]--; }
          else if (a.k === 'research' && a.mult) { R.research[a.id] = 1; after = sim.compute({ staff: C.staff }); delete R.research[a.id]; }
          else if (a.k === 'rep' && (a.id === 'prod' || a.id === 'food')) { const l = R.repeatables[a.id] || 0; R.repeatables[a.id] = l + 1; after = sim.compute({ staff: C.staff }); if (l) R.repeatables[a.id] = l; else delete R.repeatables[a.id]; }
          seenIf.set(a, after); return after; };
        const gain = (a, r) => { const after = whatIf(a); if (!after) return 0; return r === 'food' ? after.foodMade - S0.foodMade : after.base[r] - S0.base[r]; };
        // A sensible player takes the best value, not the cheapest: the purchase that pays for itself soonest in what
        // it makes (land counts as half a day). Seconds; 1e9 for a purchase that adds nothing.
        const own = a => { const def = B[a.id], cost = Object.keys(a.cost).reduce((t, r) => t + (C.base[r] > 0 ? a.cost[r] / C.base[r] : 1e9), 0);
          if (a.k === 'expand' || a.k === 'clear') return 12 * 3600;
          let best = 0; for (const r of ['gold', 'wood', 'stone', 'iron']) if (C.base[r] > 0) best = Math.max(best, gain(a, r) / C.base[r]); // food beyond need is worth what the Markets pay for it, which is in the gold
          if (a.k === 'rep' && (a.id === 'housing' || a.id === 'food')) best = Math.max(best, 0.1);
          if (def && def.house && C.cap > 0) best = Math.max(best, (a.k === 'build' ? def.house * sim.levelMultAt(a.id, sim.kindLevel(a.id)) : def.house * sim.count(a.id)) / C.cap * 0.5);
          return best > 0 ? cost / best : 1e9; };
        // The trader's catch-up offer (a charter for the trade that is behind) is taken while that trade makes under 20%
        // of the gold, if it leaves the hall no later.
        const behind = run().trader.catchUp && sim.traderLagging() ? sim.goldShare(sim.traderLagging()) < 0.2 : false, catchUp = a => behind && a.k === 'research' && a.id === run().trader.catchUp;
        const steward = c.find(a => a.k === 'research' && a.id === 'steward'); // a full day away counts: the first thing a player who sleeps buys
        const full = plots().length <= 3;
        if (steward) pick = steward;
        else if (SIMPLE) { // the cross-check buyer: no estimates at all. The hall when it can, else the cheapest thing on offer, if it costs a small share of the hall (with no next hall, simply the cheapest)
          pick = !goal ? c[0] : !eta ? c.find(a => a.k === 'hall') : c.find(a => a.k !== 'hall' && sum(a.cost) <= SIMPLE * sum(hcost));
        }
        else if (!goal) {
          // No next hall (the last one, or the next needs more Crowns held): the reign's goal is the abdication. Monuments
          // and Royal Roads first, a new kind of building or land when out of plots next, then whatever pays for itself
          // soonest; nothing is held back for a hall.
          let best = 1 / 0; pick = null;
          for (const a of c) {
            const first = (a.k === 'rep' && (a.id === 'monument' || a.id === 'prod')) || (a.k === 'build' && sim.count(a.id) === 0) || a.k === 'clearGuild' || (a.k === 'expand' && full) || catchUp(a);
            const score = first ? -1 : own(a);
            if (score <= NO_GOAL_PAYBACK && score < best) { best = score; pick = a; }
          }
        }
        else if (!eta) pick = c.find(a => a.k === 'hall');
        else {
          // A purchase is worth making if the hall then comes sooner: after paying for it and counting what it adds
          // (estimated from what the town makes now), the longest wait for any hall material is shorter than before.
          // Things that add nothing the hall needs (land, a first building of a kind) may cost a little of the wait.
          const waitAfter = a => { let w = 0;
            for (const r in hcost) { const need = hcost[r] - res[r] + (a.cost[r] || 0); if (need > 0) { const rate = C.base[r] + gain(a, r); w = Math.max(w, rate > 0 ? need / rate : 1 / 0); } }
            return w; };
          // Among purchases that leave the hall no later without bringing it sooner, the best value (own) wins.
          let best = 1 / 0; pick = null;
          for (const a of c) { // c is cheapest first, so ties go to the cheapest
            if (a.k === 'hall') continue;
            const w = waitAfter(a), fresh = (a.k === 'build' && sim.count(a.id) === 0 && (a.id !== 'guild' || touches(a) >= 2 || (touches(a) >= 1 && castleAged())) && (a.id !== 'sawmill' || sawOk(a))) || a.k === 'clearGuild', slack = a.k === 'expand' || a.k === 'clear' || fresh ? 1.25 : 1.03;
            let score = w < eta ? w / eta : w === eta || (eta === 1 / 0) || w <= eta * slack ? 1 + 1e-12 * Math.min(own(a), 1e9) : 1 / 0;
            if ((fresh || (a.k === 'expand' && full)) && score < 1 / 0) score = -1;
            if (catchUp(a) && w <= eta) score = -2; // the catch-up charter, when it does not delay the hall
            if (score < best) { best = score; pick = a; }
          }
        }
        if (!pick) return bought;
      }
      out.spent[pick.k] += pick.cost.gold || 0;
      if (pick.food) out.foodBuys[hungry || foodBound ? 'hunger' : 'gold']++; // a Farm, Mill or food research bought because it pays, not because the town is short
      out.kinds[pick.k === 'build' ? 'build' : pick.k === 'up' ? 'up' : 'other']++;
      out.names.push((pick.k === 'build' ? B[pick.id].name : pick.k === 'up' ? B[pick.id].name + ' L' + (sim.kindLevel(pick.id) + 1) : pick.k === 'hall' ? sim.hallName(sim.hallLevel() + 1) : pick.k === 'research' ? 'research ' + pick.id : pick.k === 'rep' ? pick.id + ' ' + (sim.repLevel(pick.id) + 1) : pick.k === 'expand' ? 'expansion ' + (run().exp + 1) : pick.k === 'clearGuild' ? 'land cleared, Guildhall' : pick.k));
      if (pick.k === 'research' || pick.k === 'expand' || pick.k === 'hall' || (pick.k === 'build' && sim.count(pick.id) === 0)) out.fresh++;
      out.buys++; if (pick.k === 'research' && sim.isCharter(sim.RESEARCH.find(r => r.id === pick.id))) out.charters++; // a charter: bought from the trader
      const what = pick.k === 'build' ? pick.id : pick.k === 'research' ? 'research' : pick.k === 'hall' ? 'hall' + (sim.hallLevel() + 1) : null;
      if (what && !seen[what]) { seen[what] = 1; out.firsts.push({ what, t: now < 3600 ? Math.round(now) + 's' : (now / 3600).toFixed(1) + 'h' }); }
      // Payback: the time the town needs to earn the price, divided by the share of gold income the purchase adds.
      const rb = {}; for (const r in pick.cost) rb[r] = C.base[r] + (r === 'food' ? C.eaten : 0);
      const g0 = C.base.gold, earn = Object.keys(pick.cost).reduce((t, r) => t + (C.base[r] > 0 ? pick.cost[r] / C.base[r] : Infinity), 0);
      if (pick.k === 'expand' && out.prestiges.length === 0) out.marks['exp' + (run().exp + 1)] = { min: +(now / 60).toFixed(1), crowns: sim.pendingCrowns() };
      if (pick.k === 'expand' && run().exp === sim.EXPAND_COST.length - 1) out.frontier.push({ reign: out.prestiges.length, hours: +((now - reignStart) / 3600).toFixed(1), crowns: sim.pendingCrowns() }); // the Frontier, in every reign
      pick.go(); bought++; if (pick.k === 'clearGuild') { bought++; out.buys++; out.kinds.build++; } sim.setState(sim.state); // clearing and building: two purchases
      if (pick.k === 'hall') noteHall();
      const dg = sim.calc.base.gold - g0;
      if (pick.k === 'build' || pick.k === 'up') { // target E: what it adds to the income of the material it makes, and its payback in hours
        const mk = B[pick.id].glob ? 'gold' : Object.keys(B[pick.id].out || { gold: 0 })[0], before = mk === 'food' ? C.foodMade : C.base[mk], after = mk === 'food' ? sim.calc.foodMade : sim.calc.base[mk]; // food: what the Farms make, before upkeep and before the trades and camps eat
        const cost = Object.keys(pick.cost).reduce((t, r) => t + (rb[r] > 0 ? pick.cost[r] / rb[r] : 0), 0); // seconds of income the price takes to earn, summed over its materials
        out.felt.push({ t: now, hall: sim.hallLevel(), reign: out.prestiges.length, k: pick.k, id: pick.id, mat: mk, gain: before > 0 ? after / before - 1 : Infinity, payback: after > before ? cost * before / (after - before) / 3600 : Infinity }); }
      if (pick.k !== 'hall' && g0 > 0 && dg > 1e-9 * g0 && isFinite(earn)) out.paybacks.push({ hall: sim.hallLevel(), reign: out.prestiges.length, hours: earn / (dg / g0) / 3600, weight: earn, kind: pick.k });
    }
    return bought;
  }

  const snap = () => { sim.setState(sim.state); const C = sim.calc, lv = id => { const a = Object.values(run().tiles).filter(t => id(t)); return a.length + '×' + (a.reduce((p, t) => p + sim.kindLevel(t.id), 0) / (a.length || 1)).toFixed(1); };
    return { hall: sim.hallName(sim.hallLevel()), pop: Math.floor(run().pop), housing: C.cap, jobs: C.need, gold: sim.fmt(C.base.gold) + '/s', food: sim.fmt(C.base.food) + '/s', upkeep: sim.fmt(C.eaten) + '/s',
      farms: lv(t => t.id === 'farm' || t.id === 'mill'), cottages: lv(t => t.id === 'cottage'), other: lv(t => t.kind === 'building' && !['farm', 'mill', 'cottage'].includes(t.id)),
      pending: sim.pendingCrowns(), repeatables: JSON.stringify(run().repeatables),
      stone: sim.fmt(C.base.stone) + '/s', iron: sim.fmt(C.base.iron) + '/s', stock: Object.keys(run().res).map(r => r + ' ' + sim.fmt(run().res[r])).join(', '), plots: plots().length }; };
  // The jobs of the buildings (targets B to E): gold by kind, how well the trades are fed and the forges run,
  // the food store against upkeep, iron made, used and held, and how many trades each Guildhall touches.
  const econ = () => { sim.setState(sim.state); const C = sim.calc, R = run(), by = {}; let tot = 0;
    for (const k in C.tiles) { const g = (C.tiles[k].out && C.tiles[k].out.gold) || 0; by[R.tiles[k].id] = (by[R.tiles[k].id] || 0) + g; tot += g; }
    const shares = {}; for (const id in by) if (by[id] > 0) shares[id] = by[id] / tot;
    const touching = (id, ids) => Object.keys(R.tiles).filter(k => R.tiles[k].id === id).map(k => { const [x, y] = k.split(',').map(Number);
      return sim.neighbors(x, y).filter(([a, b]) => { const n = R.tiles[a + ',' + b]; return n && ids.includes(n.id); }).length; });
    const guilds = touching('guild', ['market', 'smith']), taverns = touching('tavern', ['market', 'smith', 'guild']);
    const saws = Object.keys(R.tiles).filter(k => R.tiles[k].id === 'sawmill').map(k => { const [x, y] = k.split(',').map(Number); return { camps: sim.givesTo('sawmill', x, y), water: sim.byWater(x, y) }; }); // the camps each Sawmill touches, and whether it is by water
    return { shares, gold: C.base.gold, fill: C.supply, run: C.smithRun, trades: sim.count('market') + sim.count('smith') + sim.count('guild'), markets: sim.count('market'), smiths: sim.count('smith'), taverns, store: C.eaten > 0 ? R.res.food / C.eaten : 0, foodMade: C.foodMade, eaten: C.eaten,
      sold: C.foodUsed, wanted: C.foodWanted, ironMade: C.ironMade, ironUsed: C.ironUsed, ironStock: R.res.iron, guilds,
      wood: C.base.wood, saws, surplus: C.surplus, camps: sim.count('lumber'), campSupply: C.campSupply, campWanted: C.campWanted, campUsed: C.campUsed }; }; // the woodcutters: how well the camps are fed
  let t = 0, si = 0, hall = 1, runStart = 0, tapDebt = 0, econDue = null; // econDue: a hall whose economy is taken again at the end of the check-in that raised it
  // A new hall level, noted the moment it is raised (the town as it stands then, before the rest of that check-in's purchases).
  function noteHall() {
    if (sim.hallLevel() > hall) { hall = sim.hallLevel(); const name = sim.hallName(hall);
      if (out.prestiges.length === 0 && !out.marks[name]) out.marks[name] = { min: +(t / 60).toFixed(1), buildings: Object.values(run().tiles).filter(x => x.kind === 'building').length, kindsBuilt: sim.BUILD_ORDER.filter(id => sim.count(id) > 0).length, levels: Object.assign({}, run().levels), pending: sim.pendingCrowns(), lifetimeGold: sim.fmt(sim.state.meta.stats.totalGold), goldRate: sim.calc.base.gold, econ: econ() }; if (CHECKINS && name === 'Palace' && out.prestiges.length === 0) econDue = name; }
  }
  // After any stretch of time: note new hall levels, abdicate if the policy says so, take the periodic snapshots.
  function afterStep() {
    noteHall();
    if (out.prestiges.length === 0) for (const n of [15, 20]) if (!out.marks['crowns' + n] && sim.pendingCrowns() >= n) out.marks['crowns' + n] = { min: +(t / 60).toFixed(1), econ: econ() };
    for (const n of [100]) if (!out.marks['held' + n] && sim.state.meta.crowns >= n) out.marks['held' + n] = { min: +(t / 60).toFixed(1) };
    if (out.week === undefined && t >= 168 * 3600) out.week = sim.state.meta.crowns + sim.pendingCrowns();
    if (sim.canPrestige()) {
      const cur = 1 + sim.CROWN_BONUS * sim.state.meta.crowns, next = 1 + sim.CROWN_BONUS * (sim.state.meta.crowns + sim.pendingCrowns());
      if (POLICY === 'castle' || (POLICY.startsWith('pct:') && next / cur >= 1 + POLICY.slice(4) / 100) || sim.pendingCrowns() >= NEED || (CYCLE && t < CYCLE[1] * 60 && sim.pendingCrowns() >= CYCLE[0]) || (POLICY.startsWith('once:') && !out.prestiges.length && sim.pendingCrowns() >= +POLICY.slice(5))) {
        const n = sim.pendingCrowns(); out.prestiges.push({ min: +(t / 60).toFixed(1), runMin: +((t - runStart) / 60).toFixed(1), hall, crowns: n, total: sim.state.meta.crowns + n, boost: '+' + Math.round((next / cur - 1) * 100) + '%' });
        sim.prestige(); const kept = sim.state.run.research; sim.state.run = sim.newRun(seed, sim.state.meta.crowns); sim.state.run.research = kept; sim.setState(sim.state); hall = sim.hallLevel(); runStart = t; reignStart = t; // same map every reign: strategies differ only in timing
        return true;
      }
    }
    while (si < STAMPS.length && t >= STAMPS[si] * 60) out.stamps[STAMPS[si++]] = snap();
    return false;
  }
  let buying = true; // buyEvery: N makes the bot buy at every Nth check-in only and just look in (and claim decrees) at the others
  const liveUntil = end => { // played second by second, as with the game open
    while (t < end) {
      if (TICK > 0.5 && t >= SESSION * 60) { sim.stepCity(TICK); sim.traderTick(TICK); t += TICK; } else { sim.advance(0.5); sim.traderTick(0.5); t += 0.5; } now = t; // the trader's timer runs on real time, as in the game // tick: a coarser step for long never-closed runs, after the opening
      if (run().starving) out.starve += 0.5;
      if (t % 1 === 0) { tapDebt += TAPS; while (tapDebt >= 1 && sim.canCollect()) { sim.collectTaxes(); tapDebt--; } if (!sim.canCollect()) tapDebt = 0; if (buying) act(); else while (sim.decreeDone()) sim.claimDecree(); out.peakGold = Math.max(out.peakGold, sim.calc.base.gold); }
      afterStep();
    }
  };
  if (!CHECKINS) liveUntil(HOURS * 3600);
  else {
    liveUntil(Math.min(HOURS * 3600, SESSION * 60));
    out.opening = { bought: out.buys, names: out.names.slice(), kinds: Object.assign({}, out.kinds), goldRate: sim.calc.base.gold };
    for (let i = 0; t < HOURS * 3600; i++) {
      const gap = GAPS[i % GAPS.length] * 3600, pop0 = run().pop, g0 = sim.calc.base.gold;
      const t0 = t, r = sim.creditAway(gap); sim.setState(sim.state);
      t = t0 + gap; now = t; const moved = opts.relocate ? relocate() : 0;
      const visit = { hour: +(t / 3600).toFixed(1), reign: out.prestiges.length, away: gap / 3600, credited: r.credited / 3600, hall, starving: run().starving, lostPop: Math.max(0, pop0 - run().pop), bought: 0, goldRate: 0,
        hallShare: 0, limit: '' };
      if (sim.nextHallOpen()) { const hc = sim.upgradeCost(run().tiles[sim.HALL_KEY]); // how many such absences the next hall costs, and the material that sets it
        for (const k in hc) { const n = r.gains[k] ? hc[k] / r.gains[k] : Infinity; if (n > visit.hallShare) { visit.hallShare = n; visit.limit = k; } } }
      if (run().starving) out.starve += r.credited;
      buying = !opts.buyEvery || i % opts.buyEvery === opts.buyEvery - 1; // with five check-ins a day and buyEvery 5: the one after the night
      const b0 = out.buys, c0 = out.charters, n0 = out.prestiges.length, f0 = out.fresh, k0 = Object.assign({}, out.kinds), nm0 = out.names.length; liveUntil(t + VISIT * 60);
      // The town's economy at the Palace is taken when the check-in that raised it ends (the building count stays at the
      // moment of raising): a player does not leave the game between raising the hall and the purchases that follow it.
      if (econDue && out.prestiges.length === n0) { out.marks[econDue].econ = econ(); econDue = null; }
      if (out.prestiges.length > n0) { buying = true; liveUntil(runStart + SESSION * 60); } // having abdicated, the player stays to found the new town, as at the very start
      visit.bought = out.buys - b0; visit.charters = out.charters - c0; visit.fresh = out.fresh - f0; visit.names = out.names.slice(nm0); visit.abdicated = out.prestiges.length > n0;
      visit.builds = out.kinds.build - k0.build; visit.ups = out.kinds.up - k0.up; visit.other = out.kinds.other - k0.other;
      sim.setState(sim.state); visit.goldRate = sim.calc.base.gold; visit.rates = Object.assign({}, sim.calc.base); visit.runGold = run().gold; visit.pending = sim.pendingCrowns(); visit.crowns = sim.state.meta.crowns; visit.hallAfter = sim.hallLevel();
      visit.land = land(); visit.moved = moved;
      { const e = econ(); visit.fill = e.fill; visit.run = e.run; visit.markets = e.markets; visit.trades = e.trades; visit.smiths = e.smiths; visit.store = e.store; visit.ironMade = e.ironMade; visit.ironUsed = e.ironUsed; visit.ironStock = e.ironStock; visit.camps = e.camps; visit.campSupply = e.campSupply; visit.campWanted = e.campWanted; visit.surplus = e.surplus; }
      visit.waits = {}; if (sim.nextHallOpen()) { const hc = sim.upgradeCost(run().tiles[sim.HALL_KEY]); // hours the next hall still waits for each material at today's income
        for (const k in hc) { const need = hc[k] - run().res[k]; visit.waits[k] = need <= 0 ? 0 : sim.calc.base[k] > 0 ? need / sim.calc.base[k] / 3600 : Infinity; } }
      out.visits.push(visit); out.peakGold = Math.max(out.peakGold, visit.goldRate);
    }
  }
  sim.setState(sim.state);
  out.totalGold = sim.state.meta.stats.totalGold; out.goldRate = sim.calc.base.gold; out.crowns = sim.state.meta.crowns; out.pending = sim.pendingCrowns();
  out.hall = sim.hallName(sim.hallLevel()); out.fmt = sim.fmt; out.town = { tiles: JSON.parse(JSON.stringify(run().tiles)), terrain: run().terrain.map(c => c.slice()), levels: Object.assign({}, run().levels), save: sim.serialize() };
  return out;
}

// Spend-weighted median payback (hours) of the purchases made at one hall level in the first reign.
function payback(r, hall) {
  const ps = r.paybacks.filter(p => p.reign === 0 && p.hall === hall).sort((a, b) => a.hours - b.hours), total = ps.reduce((t, p) => t + p.weight, 0);
  let acc = 0; for (const p of ps) { acc += p.weight; if (acc >= total / 2) return p.hours; }
  return null;
}
// What a run came to: the numbers the balance test and the reports below read.
function summary(seed, opts) {
  const r = play(seed, opts), at = name => r.marks[name] ? r.marks[name].min / 60 : null;
  const week = r.visits.filter(v => v.hour <= 168.5).pop();
  return { seed, taps: opts.taps || 0, policy: opts.policy || 'none', checkins: opts.checkins || 0, lifetimeGold: r.totalGold, goldRate: r.goldRate, crowns: r.crowns, pending: r.pending, hall: r.hall,
    manorMin: r.marks.Manor ? r.marks.Manor.min : null, keep: at('Keep'), castle: at('Castle'), palace: at('Palace'), crowns15: at('crowns15'), crowns20: at('crowns20'), legend: at('held100'),
    royal: at('Royal Palace'), royalAffordable: at('hall6affordable'), imperial: at('Imperial Palace'), imperialAffordable: at('hall7affordable'),
    starvedHours: r.starve / 3600, lostPop: r.visits.reduce((a, v) => a + v.lostPop, 0),
    reigns: r.prestiges.map(p => ({ hours: p.runMin / 60, hall: p.hall, crowns: p.crowns })), weekCrowns: week ? week.crowns + week.pending : r.week === undefined ? null : r.week,
    payback: [1, 2, 3, 4, 5].map(h => payback(r, h)), firsts: r.firsts,
    opening: r.opening, felt: r.felt, buildingsAt: Object.fromEntries(['Manor', 'Keep', 'Castle', 'Palace'].filter(n => r.marks[n]).map(n => [n, r.marks[n].buildings])), palaceKinds: r.marks.Palace ? r.marks.Palace.kindsBuilt : null, expansions: [1, 2, 3, 4].map(i => r.marks['exp' + i] ? r.marks['exp' + i].min / 60 : null), frontierCrowns: r.marks.exp4 ? r.marks.exp4.crowns : null, frontier: r.frontier, moves: r.moves, palaceLevels: r.marks.Palace ? r.marks.Palace.levels : null,
    econPalace: r.marks.Palace ? r.marks.Palace.econ : null, econ20: r.marks.crowns20 ? r.marks.crowns20.econ : null, foodBuys: r.foodBuys,
    visits: r.visits.map(v => ({ hour: v.hour, away: v.away, credited: v.credited, hall: v.hall, hallAfter: v.hallAfter, reign: v.reign, bought: v.bought, charters: v.charters, builds: v.builds, ups: v.ups, other: v.other, names: v.names, land: v.land, moved: v.moved, abdicated: v.abdicated, hallShare: v.hallShare, limit: v.limit, goldRate: v.goldRate, rates: v.rates, runGold: v.runGold, pending: v.pending, starving: v.starving, fill: v.fill, run: v.run, markets: v.markets, trades: v.trades, smiths: v.smiths, store: v.store, ironMade: v.ironMade, ironUsed: v.ironUsed, ironStock: v.ironStock, camps: v.camps, campSupply: v.campSupply, campWanted: v.campWanted, surplus: v.surplus, waits: v.waits })),
    econAt: Object.fromEntries(['Keep', 'Castle', 'Palace'].filter(n => r.marks[n]).map(n => [n, r.marks[n].econ])) }; // the town as each hall was raised (the Palace at the end of its check-in)
}
// Runs a list of { seed, opts } in parallel child processes; resolves to their summaries in the same order.
function runAll(todo, jobs) {
  const { execFile } = require('child_process'), os = require('os');
  const rows = [];
  let next = 0;
  const worker = () => new Promise((resolve, reject) => {
    const i = next++; if (i >= todo.length) return resolve();
    execFile(process.execPath, [__filename, '--one', String(todo[i].seed), JSON.stringify(todo[i].opts)], { maxBuffer: 1 << 26 }, (err, out) => {
      if (err) return reject(err);
      rows[i] = Object.assign(JSON.parse(out), { label: todo[i].label }); worker().then(resolve, reject);
    });
  });
  return Promise.all(Array.from({ length: Math.min(jobs || os.cpus().length, todo.length) }, worker)).then(() => rows);
}
const median = a => { a = a.filter(x => x !== null && x === x).sort((x, y) => x - y); return a.length ? a[a.length >> 1] : null; };
module.exports = { play, summary, runAll, payback, median };

if (require.main === module) {
  if (process.argv[2] === '--one') { console.log(JSON.stringify(summary(+process.argv[3], JSON.parse(process.argv[4])))); return; }
  const h = x => x === null ? '   -  ' : (x.toFixed(1) + 'h').padStart(6), pb = x => x === null ? '-' : x < 1 ? Math.round(x * 60) + 'm' : x.toFixed(1) + 'h', fmt = loadSim().fmt;
  if (process.argv[2] === 'compare') {
    const hours = +(process.argv[3] || 168), seeds = (process.argv[4] || '11,22,33').split(',').map(Number), todo = [], freqs = (process.argv[5] || '2,5,49,0').split(',').map(Number);
    for (const checkins of freqs) for (const seed of seeds) todo.push({ seed, opts: { hours, policy: 'crowns:20', checkins, tick: checkins ? 0.5 : 5 } }); // never closed: 5 s steps after the opening, acting every 5 s
    console.log(`Hearthold check-in comparison: ${hours}h, abdicating at 20 Crowns, seeds ${seeds.join(', ')} (0 = never closed)\n`);
    console.log('check-ins  seed   Keep  Castle  Palace  20 Crowns  Legend  Crowns at 7 days  reign lengths (h)');
    runAll(todo).then(rows => { for (const r of rows)
      console.log(`${String(r.checkins).padStart(9)} ${String(r.seed).padStart(5)} ${h(r.keep)} ${h(r.castle)}  ${h(r.palace)}     ${h(r.crowns20)}  ${h(r.legend)}  ${String(r.weekCrowns === null ? r.crowns + r.pending : r.weekCrowns).padStart(16)}  ${r.reigns.map(x => x.hours.toFixed(0)).join(', ')}`);
      const by = {}; for (const r of rows) (by[r.checkins] = by[r.checkins] || []).push(r.weekCrowns === null ? r.crowns + r.pending : r.weekCrowns);
      const avg = a => a.reduce((x, y) => x + y, 0) / a.length, five = by[5] ? avg(by[5]) : null;
      for (const k in by) console.log(`  ${k === '0' ? 'never closed' : k + ' a day'}: mean ${avg(by[k]).toFixed(1)} Crowns at 7 days${five ? ', ' + Math.round(100 * avg(by[k]) / five) + '% of five a day' : ''}`); });
    return;
  }
  const HOURS = +(process.argv[2] || 72), POLICY = process.argv[3] || 'none', SEEDS = (process.argv[4] || '11,22,33').split(',').map(Number), CHECKINS = process.argv[5] === undefined ? 5 : +process.argv[5], LOG = process.argv.includes('log');
  console.log(`Hearthold balance bot: ${HOURS}h, policy "${POLICY}", ${CHECKINS ? CHECKINS + ' check-ins a day' : 'game always open'}, seeds ${SEEDS.join(', ')}\n`);
  const all = [];
  runAll(SEEDS.map(seed => ({ seed, opts: { hours: HOURS, policy: POLICY, checkins: CHECKINS } }))).then(rows => { for (const r of rows) {
    const first = r.visits.filter(v => v.reign === 0 && !v.abdicated); all.push(...first);
    console.log(`seed ${r.seed}: Manor ${r.manorMin === null ? '-' : r.manorMin + ' min'}, Keep ${h(r.keep)}, Castle ${h(r.castle)}, Palace ${h(r.palace)}, 15 Crowns on offer ${h(r.crowns15)}, 20 Crowns ${h(r.crowns20)}`);
    console.log(`  opening session: ${r.opening.bought} purchases (${r.opening.kinds.build} builds, ${r.opening.kinds.up} upgrades, ${r.opening.kinds.other} other), gold ${fmt(r.opening.goldRate)}/s after`);
    console.log(`  first of each: ${r.firsts.map(f => f.what + ' ' + f.t).join(', ')}`);
    console.log(`  expansions bought at ${r.expansions.map(x => x === null ? '-' : x.toFixed(1) + 'h').join(', ')}`);
    console.log(`  buildings standing at ${Object.entries(r.buildingsAt).map(([k, v]) => k + ' ' + v).join(', ')}; kinds built by the Palace ${r.palaceKinds}; levels ${r.palaceLevels ? Object.entries(r.palaceLevels).map(([k, v]) => k + ' ' + v).join(' ') : '-'}`);
    if (first.length) { const b = first.map(v => v.bought);
      console.log(`  purchases per check-in, first reign: median ${median(b)}, most ${Math.max(...b)}, none ${Math.round(100 * b.filter(x => !x).length / b.length)}%, over 4 ${b.filter(x => x > 4).length}; builds median ${median(first.map(v => v.builds))}, kind upgrades median ${median(first.map(v => v.ups))}, other median ${median(first.map(v => v.other))}; histogram ${[0, 1, 2, 3, 4, 5, 6].map(n => n + ':' + b.filter(x => n === 6 ? x >= 6 : x === n).length).join(' ')}`);
      const night = first.filter(v => v.away === 8).map(v => v.bought), day = first.filter(v => v.away !== 8).map(v => v.bought);
      if (night.length) console.log(`  after a night: median ${median(night)}, most ${Math.max(...night)}; after 4h: median ${median(day)}`); }
    const felt = r.felt.filter(f => f.reign === 0 && f.t > 1800);
    if (felt.length) { const q = (a, p) => { a = a.filter(x => x !== null && isFinite(x)).sort((x, y) => x - y); return a.length ? a[Math.floor(p * (a.length - 1))] : null; };
      console.log(`  each build/upgrade after the opening: gain to its material median ${Math.round(100 * q(felt.map(f => f.gain), 0.5))}%, 10th pct ${Math.round(100 * q(felt.map(f => f.gain), 0.1))}%; payback median ${q(felt.map(f => f.payback), 0.5).toFixed(1)}h, 10th pct ${q(felt.map(f => f.payback), 0.1).toFixed(1)}h, 90th ${q(felt.map(f => f.payback), 0.9).toFixed(1)}h; under 10%: ${felt.filter(f => f.gain < 0.095).map(f => f.id + (f.k === 'up' ? '^' : '')).join(' ')}`); }
    if (LOG) for (const v of r.visits.filter(v => v.reign === 0)) console.log(`    ${String(v.hour).padStart(6)}h  away ${v.away}h  ${String(v.bought).padStart(2)} bought (${v.builds}b ${v.ups}u ${v.other}o)  hall ${v.hallAfter}  gold ${fmt(v.goldRate)}/s  Crowns ${v.pending}${v.starving ? '  STARVING' : ''}  ${v.names.join(', ')}`);
    const sh = e => e ? Object.entries(e.shares).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + ' ' + Math.round(100 * v) + '%').join(' ') : '-';
    if (r.econPalace) { const e = r.econPalace; console.log(`  gold by kind at the Palace: ${sh(e)}; trades ${Math.round(100 * e.fill)}% fed (Markets ${e.markets}, Smiths ${e.smiths}), Smiths running at ${Math.round(100 * e.run)}%; food store ${Math.round(e.store)}s of upkeep; iron made ${fmt(e.ironMade)}/s, forges use ${fmt(e.ironUsed)}/s, stock ${fmt(e.ironStock)}; Guildhalls touch ${e.guilds.join(', ') || '-'} trades, Taverns ${e.taverns.join(', ') || '-'}`); }
    if (r.econ20) console.log(`  gold by kind at 20 Crowns on offer: ${sh(r.econ20)}; trades ${Math.round(100 * r.econ20.fill)}% fed, Smiths ${Math.round(100 * r.econ20.run)}%; Guildhalls touch ${r.econ20.guilds.join(', ') || '-'}, Taverns ${r.econ20.taverns.join(', ') || '-'}`);
    { const mid = r.visits.filter(v => v.reign === 0 && v.trades > 0 && (r.palace === null || v.hour <= r.palace + 0.1)), sm = r.visits.filter(v => v.reign === 0 && v.smiths > 0), avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
      const iw = r.visits.filter(v => v.reign === 0 && v.waits && v.waits.iron > 0 && v.waits.iron >= Math.max(...Object.values(v.waits).map(x => x === null ? Infinity : x)));
      console.log(`  Trades fed (check-ins with a trade, to the Palace): mean ${mid.length ? Math.round(100 * avg(mid.map(v => v.fill))) + '%' : '-'}, range ${mid.length ? Math.round(100 * Math.min(...mid.map(v => v.fill))) + '-' + Math.round(100 * Math.max(...mid.map(v => v.fill))) + '%' : '-'}; forges below full run at ${sm.filter(v => v.run < 0.999).length} of ${sm.length} check-ins; hall waiting longest on iron at ${iw.length} check-ins; food things bought for gold ${r.foodBuys.gold}, for hunger ${r.foodBuys.hunger}`); }
    if (r.reigns.length) console.log('  reigns (hours, hall level, Crowns): ' + r.reigns.map(x => `${x.hours.toFixed(1)} L${x.hall} +${x.crowns}`).join(', '));
    console.log(`  after ${HOURS}h: ${r.crowns} Crowns held, ${r.pending} on offer, ${fmt(r.goldRate)} gold/s; starving ${r.starvedHours.toFixed(1)}h\n`);
  }
  if (rows.length > 1 && all.length) { const b = all.map(v => v.bought); console.log(`all seeds: purchases per check-in median ${median(b)}, most ${Math.max(...b)}, none ${Math.round(100 * b.filter(x => !x).length / b.length)}%, over 4: ${b.filter(x => x > 4).length} of ${b.length}`); }
  });
}
