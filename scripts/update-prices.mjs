// Holt aktuelle Steam-Preise (Deutschland, EUR) für alle Spiele der coop-app, die nicht auf dem Friedhof liegen, und speichert sie in Supabase (Tabelle "prices").
// Läuft per GitHub Actions. Quelle ist die öffentliche Steam-Store-Schnittstelle, dieselbe, die auch SteamDB nutzt.
import { createClient } from '@supabase/supabase-js';

const { SUPABASE_URL, SUPABASE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('SUPABASE_URL und SUPABASE_KEY fehlen. Bitte als GitHub-Secrets anlegen.');
  process.exit(1);
}
const sb = createClient(SUPABASE_URL, SUPABASE_KEY);

// gleiche Normalisierung wie in der App, damit Titel zuverlässig zugeordnet werden
const norm = s => String(s).toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
  .replace(/[™®©:’'"“”!?.,;&\-–—_()]/g, ' ').replace(/\s+/g, ' ').trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const steamId = link => (String(link || '').match(/(?:store\.steampowered\.com|steamcommunity\.com|steamdb\.info)\/app\/(\d+)/) || [])[1];

async function getJson(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'Accept-Language': 'de-DE,de;q=0.9', 'User-Agent': 'coop-app price updater (private group tool)' } });
      if (r.ok) return await r.json();
      if (r.status === 429 || r.status >= 500) { await sleep(5000 * (i + 1)); continue; }
      return null;
    } catch (e) { await sleep(3000 * (i + 1)); }
  }
  return undefined;                       // Anfrage fehlgeschlagen
}

async function suche(name) {
  const j = await getJson(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(name)}&l=german&cc=DE`);
  const treffer = (j?.items || []).find(x => norm(x.name) === norm(name));   // nur exakte Titeltreffer
  return treffer ? treffer.id : null;
}

async function details(id) {
  const j = await getJson(`https://store.steampowered.com/api/appdetails?appids=${id}&cc=de&l=german&filters=basic,price_overview`);
  if (j === undefined || j === null) return undefined;
  const e = j[id];
  if (!e) return undefined;
  return e.success ? e.data : null;       // null = bei Steam nicht verfügbar
}

const [g, p, alt] = await Promise.all([
  sb.from('games').select('name,link,moved,no_steam'),
  sb.from('plays').select('name,link,rip,no_steam'),
  sb.from('prices').select('*'),
]);
for (const r of [g, p, alt]) if (r.error) { console.error('Datenbankfehler:', r.error.message); process.exit(1); }

const bisher = new Map(alt.data.map(r => [r.name_key, r]));
const spiele = new Map();
// Preise nur für Spiele in der Abstimmung, unter "Noch nicht released" und für aktive Spiele, nicht für den Friedhof und nicht für Spiele mit Haken "Nicht auf Steam".
// (Übernommene Spiele stehen als Eintrag in "plays"; dort zählt nur, ob er auf dem Friedhof liegt.)
for (const r of [...g.data.filter(x => !x.moved && !x.no_steam), ...p.data.filter(x => !x.rip && !x.no_steam)]) {
  const key = norm(r.name);
  if (!key) continue;
  const s = spiele.get(key) || { name: r.name, id: null };
  s.id = s.id || steamId(r.link);          // Steam-Link im Datensatz hat Vorrang
  spiele.set(key, s);
}

let ok = 0, ohne = 0, fehler = 0;
for (const [key, s] of spiele) {
  const o = bisher.get(key);
  let id = s.id || o?.app_id || null;
  if (!id) {
    const alter = o ? Date.now() - Date.parse(o.updated_at) : Infinity;
    if (alter < 3 * 864e5) { ohne++; continue; }          // erfolglose Suche nur alle 3 Tage wiederholen
    id = await suche(s.name); await sleep(1200);
  }
  const zeile = { name_key: key, app_id: null, title: null, price_final: null, price_initial: null, discount: 0, currency: null, is_free: false, updated_at: new Date().toISOString() };
  if (id) {
    const d = await details(id); await sleep(1500);
    if (d === undefined) { fehler++; console.warn('Fehler bei', s.name); continue; }
    const po = d?.price_overview;
    Object.assign(zeile, { app_id: Number(id), title: d?.name ?? null, price_final: po?.final ?? null, price_initial: po?.initial ?? null,
      discount: po?.discount_percent ?? 0, currency: po?.currency ?? null, is_free: !!d?.is_free });
    ok++;
  } else ohne++;
  const w = await sb.from('prices').upsert(zeile, { onConflict: 'name_key' });
  if (w.error) { console.error('Speichern fehlgeschlagen:', w.error.message); process.exit(1); }
}
console.log(`Fertig: ${ok} aktualisiert, ${ohne} ohne Steam-Treffer oder übersprungen, ${fehler} Fehler.`);
if (fehler && !ok) process.exit(1);
