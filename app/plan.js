/* TuniFlow — moteur de calendrier et de planification logistique (sans dépendance, dates en jours civils UTC) */
(function (G) {
  'use strict';
  const DAY = 864e5;
  const toMs = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d) };
  const iso = ms => new Date(ms).toISOString().slice(0, 10);
  const add = (s, n) => iso(toMs(s) + n * DAY);
  const dow = s => new Date(toMs(s)).getUTCDay();             // 0 = dimanche
  const diff = (a, b) => Math.round((toMs(b) - toMs(a)) / DAY);
  const valid = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && iso(toMs(s)) === s;

  /* Base : { CC: { years: { 2026: [ {d,n,t,s,g?,r?,e?} ] } } }, corrections : [{cc,d,n,action:'add'|'remove',s?,g?}] */
  function createStore(data, overrides) {
    const idx = {};  // cc -> date -> [holidays]
    const put = (cc, h) => { ((idx[cc] = idx[cc] || {})[h.d] = idx[cc][h.d] || []).push(h) };
    for (const cc in data) for (const y in data[cc].years) for (const h of data[cc].years[y]) put(cc, h);
    for (const o of overrides || []) {
      if (!o || !valid(o.d) || !o.cc) continue;
      if (o.action === 'remove') { const l = idx[o.cc] && idx[o.cc][o.d]; if (l) idx[o.cc][o.d] = o.n ? l.filter(h => h.n !== o.n) : []; }
      else if (o.action === 'confirm') { const l = idx[o.cc] && idx[o.cc][o.d]; if (l) idx[o.cc][o.d] = l.map(h => h.n === o.n ? Object.assign({}, h, { e: 0, c: 1 }) : h); }
      else put(o.cc, { d: o.d, n: o.n || 'Jour non travaillé', t: 'public', s: o.s || 'n', g: o.g, m: 1 });
    }
    return {
      on(cc, d) { return (idx[cc] && idx[cc][d]) || [] },
      /* jours fériés qui ferment le site : nationaux + régionaux de la région choisie */
      closing(cc, d, region) { return this.on(cc, d).filter(h => h.t === 'public' && (h.s === 'n' || (region && h.g && h.g.includes(region)))) },
      regionalOnly(cc, d, region) { return this.on(cc, d).filter(h => h.s === 'r' && !(region && h.g && h.g.includes(region))) },
      list(cc, from, to) { const out = []; for (let d = from; d <= to; d = add(d, 1)) for (const h of this.on(cc, d)) out.push({ cc, ...h }); return out },
      has(cc) { return !!idx[cc] }
    };
  }

  /* Site = { cc, region, days:[1..5] (jours ouvrés de l'entrepôt), closures:[{from,to,label}] } */
  function siteClosed(store, site, d) {
    const why = [];
    if (!(site.days || [1, 2, 3, 4, 5]).includes(dow(d))) why.push({ k: 'we', label: [0, 6].includes(dow(d)) ? 'week-end' : 'jour non ouvré de l’entrepôt' });
    for (const h of store.closing(site.cc, d, site.region)) why.push({ k: 'hol', h, label: h.n });
    for (const c of site.closures || []) if (valid(c.from) && valid(c.to) && d >= c.from && d <= c.to) why.push({ k: 'clo', label: c.label || 'fermeture de l’entreprise' });
    return why;
  }
  const isWorking = (store, site, d) => siteClosed(store, site, d).length === 0;
  /* Douane : ouvrée du lundi au vendredi hors jours fériés nationaux (hypothèse paramétrable) */
  const customsOpen = (store, cc, d, sat) => (dow(d) >= 1 && dow(d) <= 5 || (sat && dow(d) === 6)) && !store.closing(cc, d).length;
  function nextWorking(store, site, d, max = 60) { for (let i = 0; i < max; i++) { if (isWorking(store, site, d)) return d; d = add(d, 1) } return null }

  /*
   opts = { origin:site, dest:site, transit:[cc], pickup:'YYYY-MM-DD', days:n, mode:'road'|'sea'|'air'|'multi',
            roadSat:bool, roadSun:bool, restrictions:[{cc,from,to,days?,label}], policy:'strict'|'od', exportCustoms:n, importCustoms:n, customsSat:bool, ignoreHolidays:bool }
  */
  function plan(store, opts) {
    const o = Object.assign({ mode: 'road', roadSat: true, roadSun: false, policy: 'strict', exportCustoms: 0, importCustoms: 0, transit: [] }, opts);
    const errors = [];
    if (!valid(o.pickup)) errors.push('Date d’enlèvement invalide.');
    if (!(o.days >= 0 && o.days <= 120)) errors.push('Durée de transit invalide (0 à 120 jours).');
    if (!o.origin || !o.origin.cc || !o.dest || !o.dest.cc) errors.push('Pays d’enlèvement et de livraison requis.');
    for (const s of [o.origin, o.dest]) if (s && s.days && !s.days.length) errors.push('Chaque entrepôt doit avoir au moins un jour ouvré.');
    if (errors.length) return { ok: false, errors };
    const S = o.ignoreHolidays ? { on: () => [], closing: () => [], regionalOnly: () => [], list: () => [], has: () => true } : store;
    const route = [o.origin.cc, ...o.transit.filter(c => c && c !== o.origin.cc && c !== o.dest.cc), o.dest.cc];
    const routeCC = o.policy === 'od' ? [o.origin.cc, o.dest.cc] : route;
    const log = [];
    // 1. Enlèvement
    const pickup = nextWorking(S, o.origin, o.pickup);
    if (!pickup) return { ok: false, errors: ['Aucun jour ouvré trouvé pour l’enlèvement dans les 60 jours.'] };
    for (let d = o.pickup; d < pickup; d = add(d, 1)) log.push({ d, cc: o.origin.cc, phase: 'pickup', why: siteClosed(S, o.origin, d) });
    // 2. Douane export (jours ouvrés de douane au départ)
    let cur = pickup, n = 0;
    while (n < o.exportCustoms) { cur = add(cur, 1); if (customsOpen(S, o.origin.cc, cur, o.customsSat)) n++; else log.push({ d: cur, cc: o.origin.cc, phase: 'export', why: S.closing(o.origin.cc, cur).map(h => ({ k: 'hol', h, label: h.n })).concat(dow(cur) % 6 === 0 ? [{ k: 'we', label: 'week-end' }] : []) }) }
    // 3. Transit
    const road = o.mode === 'road' || o.mode === 'multi';
    let counted = 0, arrival = cur, guard = 0;
    while (counted < o.days && guard++ < 400) {
      arrival = add(arrival, 1);
      if (!road) { counted++; continue }
      const w = dow(arrival), blk = [];
      if (w === 0 && !o.roadSun) blk.push({ k: 'we', label: 'dimanche (pas de circulation)' });
      if (w === 6 && !o.roadSat) blk.push({ k: 'we', label: 'samedi (pas de circulation)' });
      for (const cc of routeCC) for (const h of S.closing(cc, arrival)) blk.push({ k: 'hol', h: { cc, ...h }, label: h.n });
      if (!o.ignoreHolidays) for (const x of (o.restrictions || [])) if (route.includes(x.cc) && arrival >= x.from && arrival <= (x.to || x.from) && (!x.days || !x.days.length || x.days.includes(w))) blk.push({ k: 'res', cc: x.cc, label: x.label || 'restriction de circulation' });
      if (blk.length) log.push({ d: arrival, cc: blk.find(b => b.h) ? blk.find(b => b.h).h.cc : (blk.find(b => b.cc) || {}).cc || null, phase: 'transit', why: blk });
      else counted++;
    }
    if (o.days === 0) arrival = cur;
    // 4. Douane import
    let imp = arrival; n = 0;
    while (n < o.importCustoms) { imp = add(imp, 1); if (customsOpen(S, o.dest.cc, imp, o.customsSat)) n++; else log.push({ d: imp, cc: o.dest.cc, phase: 'import', why: S.closing(o.dest.cc, imp).map(h => ({ k: 'hol', h, label: h.n })).concat(dow(imp) % 6 === 0 ? [{ k: 'we', label: 'week-end' }] : []) }) }
    // 5. Livraison (jour ouvré de l'entrepôt destinataire)
    const want = imp, delivery = nextWorking(S, o.dest, want);
    if (!delivery) return { ok: false, errors: ['Aucun jour ouvré de livraison trouvé dans les 60 jours.'] };
    for (let d = want; d < delivery; d = add(d, 1)) log.push({ d, cc: o.dest.cc, phase: 'delivery', why: siteClosed(S, o.dest, d) });
    // jours ouvrés entre enlèvement et livraison (calendrier du destinataire)
    let wd = 0; for (let d = add(pickup, 1); d <= delivery; d = add(d, 1)) if (isWorking(S, o.dest, d)) wd++;
    return { ok: true, input: o, route, requested: o.pickup, pickup, exportDone: cur, arrival, cleared: imp, firstDelivery: want, delivery, calendarDays: diff(pickup, delivery), totalDays: diff(o.pickup, delivery), workingDays: wd, log };
  }

  function analyse(store, opts, today) {
    const r = plan(store, opts); if (!r.ok) return r;
    const base = plan(store, Object.assign({}, opts, { ignoreHolidays: true }));
    r.baseline = base.delivery; r.delay = diff(base.delivery, r.delivery); r.lost = new Set(r.log.filter(l => !l.why.some(w => w.k === 'we') && l.why.some(w => w.k === 'hol' || w.k === 'clo' || w.k === 'res')).map(l => l.d)).size;
    const o = r.input, F = (cc, d) => ({ cc, d });
    // Jours fériés rencontrés sur la fenêtre et sur les pays du trajet
    const from = o.pickup, to = r.delivery, seen = new Map();
    for (const cc of r.route) for (let d = from; d <= to; d = add(d, 1)) for (const h of store.on(cc, d)) {
      const k = cc + d + h.n; if (seen.has(k)) continue;
      const hit = r.log.find(l => l.d === d && l.why.some(w => w.h && w.h.n === h.n && (w.h.cc || l.cc) === cc));
      const site = cc === o.origin.cc ? o.origin : cc === o.dest.cc ? o.dest : null;
      const appliesRegion = h.s === 'n' || (site && site.region && h.g && h.g.includes(site.region));
      seen.set(k, { cc, ...h, impact: hit && hit.why.some(w => w.k === 'we') ? 'Week-end, sans impact supplémentaire' : hit ? ({ pickup: 'Enlèvement décalé', export: 'Douane export fermée', transit: 'Transit suspendu', import: 'Douane import fermée', delivery: 'Livraison décalée' }[hit.phase]) : [0, 6].includes(dow(d)) ? 'Week-end, sans impact supplémentaire' : h.s === 'r' && !appliesRegion ? 'Régional : à vérifier selon la ville' : 'Sans impact sur ce trajet' });
    }
    r.holidays = [...seen.values()].sort((a, b) => a.d.localeCompare(b.d));
    // Alertes
    const A = [], nm = cc => (G.TFP_NAMES && G.TFP_NAMES[cc]) || cc, fd = d => (G.TFP_FMT ? G.TFP_FMT(d) : d);
    if (r.pickup !== r.requested) { const w = siteClosed(store, o.origin, r.requested); A.push({ lvl: 'warn', k: 'pickup', t: `L’enlèvement demandé le ${fd(r.requested)} (${nm(o.origin.cc)}) tombe un jour non ouvré : ${w.map(x => x.label).join(', ')}. Enlèvement recommandé : ${fd(r.pickup)}.` }) }
    const dw = siteClosed(store, o.dest, r.firstDelivery);
    if (r.delivery !== r.firstDelivery) A.push({ lvl: dw.some(x => x.k === 'hol') ? 'bad' : 'warn', k: 'delivery', t: `ATTENTION : la livraison prévue le ${fd(r.firstDelivery)} en ${nm(o.dest.cc)} tombe ${dw.some(x => x.k === 'hol') ? 'un jour férié (' + dw.filter(x => x.k === 'hol').map(x => x.label).join(', ') + ')' : 'un jour non ouvré de l’entrepôt (' + dw.map(x => x.label).join(', ') + ')'}. Reprogrammez au prochain jour ouvré confirmé : ${fd(r.delivery)}.` });
    const cust = r.log.filter(l => l.phase === 'export' || l.phase === 'import').filter(l => l.why.some(w => w.k === 'hol'));
    if (cust.length) A.push({ lvl: 'warn', k: 'customs', t: `Les opérations douanières peuvent être retardées : ${cust.map(l => fd(l.d) + ' (' + nm(l.cc) + ', ' + l.why.filter(w => w.k === 'hol').map(w => w.label).join(', ') + ')').join(' ; ')}.` });
    const tr = r.log.filter(l => l.phase === 'transit' && l.why.some(w => w.k === 'hol') && !l.why.some(w => w.k === 'we'));
    if (tr.length) A.push({ lvl: 'warn', k: 'transit', t: `Transit ralenti par ${tr.length} jour(s) férié(s) sur le trajet : ${tr.map(l => fd(l.d) + ' (' + l.why.filter(w => w.h).map(w => nm(w.h.cc) + ' : ' + w.label).join(', ') + ')').join(' ; ')}. Plusieurs pays restreignent la circulation des poids lourds ces jours-là.` });
    const rs = r.log.filter(l => l.phase === 'transit' && l.why.some(w => w.k === 'res') && !l.why.some(w => w.k === 'we'));
    if (rs.length) A.push({ lvl: 'warn', k: 'restriction', t: `Restriction de circulation sur le trajet : ${rs.map(l => fd(l.d) + ' (' + l.why.filter(w => w.k === 'res').map(w => nm(w.cc) + ' : ' + w.label).join(', ') + ')').join(' ; ')}. Le transit est suspendu ces jours-là dans le calcul.` });
    const wh = r.log.filter(l => l.phase === 'delivery' && l.why.some(w => w.k === 'we' || w.k === 'clo'));
    if (wh.length && !A.some(a => a.k === 'delivery' && a.lvl === 'bad')) A.push({ lvl: 'info', k: 'warehouse', t: `Entrepôt destinataire probablement fermé le ${wh.map(l => fd(l.d)).join(', ')} selon ses jours d’ouverture.` });
    // Ponts et week-ends prolongés
    const bridges = [];
    for (const h of r.holidays) { if (h.s !== 'n' || h.t !== 'public') continue; const w = dow(h.d); if (w === 1 || w === 5) bridges.push(`${nm(h.cc)} : week-end prolongé autour du ${fd(h.d)} (${h.n})`); else if (w === 2 || w === 4) bridges.push(`${nm(h.cc)} : pont probable autour du ${fd(h.d)} (${h.n})`) }
    if (bridges.length) A.push({ lvl: 'info', k: 'bridge', t: 'Week-ends prolongés pouvant réduire l’activité : ' + [...new Set(bridges)].join(' ; ') + '.' });
    const est = r.holidays.filter(h => h.e);
    if (est.length) A.push({ lvl: 'info', k: 'estimated', t: `Dates estimées (calendrier hégirien), à confirmer par annonce officielle, souvent ± 1 jour : ${est.map(h => h.n + ' ' + fd(h.d)).join(', ')}.` });
    if (today && valid(today)) { const up = []; for (const cc of r.route) for (let d = today; d <= add(today, 7); d = add(d, 1)) for (const h of store.closing(cc, d)) up.push(`${nm(cc)} : ${h.n} le ${fd(d)}`); if (up.length) A.push({ lvl: 'info', k: 'upcoming', t: 'Jours fériés dans les 7 prochains jours sur ce trajet : ' + [...new Set(up)].join(' ; ') + '.' }) }
    if (!A.some(a => a.lvl !== 'info')) A.unshift({ lvl: 'ok', k: 'clear', t: 'Aucun jour férié ne perturbe ce trajet aux dates choisies.' });
    r.alerts = A;
    // Alternatives : prochaines dates d'enlèvement ouvrées
    const alts = [];
    for (let i = 0, k = 0; i < 21 && k < 10; i++) { const c = add(o.pickup, i - 3); if (c < (today || '0000-00-00')) continue; if (!isWorking(store, o.origin, c)) continue; k++; const p = plan(store, Object.assign({}, opts, { pickup: c })); const b = plan(store, Object.assign({}, opts, { pickup: c, ignoreHolidays: true })); if (p.ok) alts.push({ pickup: c, delivery: p.delivery, days: diff(c, p.delivery), delay: diff(b.delivery, p.delivery) }) }
    r.alternatives = alts.sort((a, b) => a.delay - b.delay || a.days - b.days || a.pickup.localeCompare(b.pickup)).slice(0, 4).sort((a, b) => a.pickup.localeCompare(b.pickup));
    return r;
  }

  /* Heatmap : jours fériés nationaux ouvrés (hors week-end) par pays et par semaine */
  function heat(store, ccs, monday, weeks) {
    return ccs.map(cc => ({ cc, w: Array.from({ length: weeks }, (_, i) => { const l = []; for (let j = 0; j < 7; j++) { const d = add(monday, i * 7 + j); if (dow(d) % 6) for (const h of store.closing(cc, d)) l.push({ d, n: h.n }) } return l }) }));
  }
  const ics = (rows, cal) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//TuniFlow//Jours feries//FR', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:' + cal,
    ...rows.flatMap((r, i) => ['BEGIN:VEVENT', `UID:${r.cc}-${r.d}-${i}@tuniflow`, 'DTSTAMP:' + new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z', 'DTSTART;VALUE=DATE:' + r.d.replace(/-/g, ''), 'DTEND;VALUE=DATE:' + add(r.d, 1).replace(/-/g, ''), 'SUMMARY:' + (r.flag || r.cc) + ' ' + String(r.n).replace(/[,;\\]/g, m => '\\' + m), 'TRANSP:TRANSPARENT', 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n');

  G.TFP = { add, dow, diff, valid, iso, toMs, createStore, siteClosed, isWorking, nextWorking, customsOpen, plan, analyse, heat, ics };
})(typeof window !== 'undefined' ? window : globalThis);
