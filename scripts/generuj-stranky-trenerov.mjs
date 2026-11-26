#!/usr/bin/env node
//
// Generátor verejných stránok trénerov (matchballapp.com/t/<slug>) a zoznamu
// sparingových skupín (matchballapp.com/skupiny/).
//
// Beží v GitHub Action raz denne: vytiahne trénerov zo Supabase, stiahne fotky
// z privátneho bucketu a vygeneruje statické HTML, ktoré GitHub Pages servíruje.
//
// Skupiny (migrácia 349) sú druhý, nezávislý zdroj: keď ich RPC nie je
// nasadené alebo zlyhá, stránky trénerov sa vygenerujú tak či tak a zoznam
// skupín zostane prázdny — pozri `nacitajSkupiny`.
//
// Spustenie ručne:
//   SUPABASE_URL=... SUPABASE_SERVICE_KEY=... node scripts/generuj-stranky-trenerov.mjs
//   node scripts/generuj-stranky-trenerov.mjs --fixture scripts/fixture-treneri.json
//
// Bez závislostí (Node 20: fetch, fs, path). `qrcode.js` je kópia balíka
// qrcode-generator (MIT) z appky — QR sa kreslí TU, pri generovaní, aby
// stránka nemusela volať cudziu službu. Návštevník verejnej stránky trénera
// nemá byť ohlásený tretej strane len preto, že si pozrel cenník.
//
// Skript je zámerne idempotentný a deterministický: rovnaký vstup dá bajt na
// bajt rovnaký výstup, inak by Action robil prázdne commity každú noc.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const qrcode = require('./qrcode.js');
// Slug je síce ASCII, ale mesto ani meno v QR nikdy nebudú — UTF-8 kodér je
// súčasťou toho istého súboru, stačí ho zapnúť.
qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPTS_DIR, '..');

const WEB_ORIGIN = 'https://matchballapp.com';
const APP_STORE = 'https://apps.apple.com/sk/app/matchball/id6804171137';
const PLAY_STORE = 'https://play.google.com/store/apps/details?id=sk.matchball.app';
const APPLE_APP_ID = 'GMG42P2BPM.sk.matchball.app';
const ANDROID_PACKAGE = 'sk.matchball.app';
const BUCKET = 'profile-photos';

// ═══════════════════════════════════════════════════════════════════════════
//  CENY — prevzaté 1:1 zo `src/utils/pricing.ts` v repe appky.
//
//  Od migrácie 340 (Matchball je zadarmo) je `hourly_rate`/`pricing` cena
//  TRÉNERA — Matchball si z nej nič neberie. Presne tú web aj ukazuje, bez
//  akéhokoľvek prepočtu: appka od 9. 9. 2026 popoludní (rozhodnutie majiteľa)
//  robí to isté, aby hráč videl jedno pekné celé číslo a doplatok za kartu až
//  pri platbe. Keby web pripočítaval poplatok, hráč by si po otvorení appky
//  myslel, že zlacnelo.
//
//  Poplatok za platbu kartou (5 % + 0,30 €/7,50 Kč) preto na cenníku nestojí
//  ako suma, len ako jedna veta pod ním. Nie je podmienená spôsobmi platby
//  trénera: `public_coach_pages()` (335/336) `payment_methods` nevracia.
//
//  Pri každej zmene v `pricing.ts` treba prepísať aj toto. Zdroj:
//  Matchball/src/utils/pricing.ts (GROUP_TIERS … minTierRate).
// ═══════════════════════════════════════════════════════════════════════════

const GROUP_TIERS = [1, 2, 3, 4];
const OPEN_TIER = 4;
const MAX_GROUP_PLAYERS = 12;
const TIME_BAND_KEYS = ['morning', 'afternoon', 'evening', 'custom'];
const MAX_TIME_BANDS = 4;
const TIME_BAND_STEP_MIN = 30;
const TIME_BAND_MAX_PCT = 50;
const DAY_MINUTES = 24 * 60;

// `Math.round(n*100)/100` sa pri polovičnom cente rozchádza s Postgresom;
// `toPrecision(12)` tú stopu po plávajúcej čiarke zmaže. (pricing.ts:round2)
function round2(n) {
  const scaled = Number((Math.abs(n) * 100).toPrecision(12));
  return Math.sign(n) * Math.round(scaled) / 100;
}

function numAt(map, key) {
  const v = map[key];
  return typeof v === 'number' && v > 0 ? v : 0;
}

// ── Poplatok za platbu kartou (pricing.ts: PLATFORM_PCT, PLATFORM_FIXED) ──
//
// Matchball si z ceny trénera neberie nič; toto je náklad platobnej brány plus
// záruka vrátenia a storno pravidlá, ktoré appka vymáha len pri karte.
const PLATFORM_PCT = 0.05;
const PLATFORM_FIXED = { EUR: 0.30, CZK: 7.50 };
// Ostávajú len ako čísla do vety pod cenníkom. Prepočty (`customerTotal`,
// `groupCustomerTotal`, `customerPerPerson`) tu boli, kým web ukazoval kartové
// ceny; sú preč zámerne — kópia vzorca, ktorú nič nevolá, sa od `pricing.ts`
// ticho rozíde a raz sa niekomu zdá, že jej môže veriť.
function fixedFor(currency) {
  return PLATFORM_FIXED[currency] ?? PLATFORM_FIXED.EUR;
}

function perPersonRate(pricing, players) {
  const map = pricing ?? {};
  const tier = Math.min(Math.max(Math.trunc(players), 2), OPEN_TIER);
  const pp = map.per_person;
  if (pp && typeof pp === 'object') {
    const v = pp[String(tier)];
    if (typeof v === 'number' && v > 0) return v;
  }
  const total = numAt(map, String(tier));
  return total > 0 ? round2(total / tier) : 0;
}

// Do štvorky sa berie ULOŽENÝ celok, nie súčin ceny za osobu — delenie a spätné
// násobenie sa o cent rozíde. Nad štvorkou sa násobí, tam žiadny celok nie je.
function groupRateFor(pricing, hourlyRate, players) {
  const map = pricing ?? {};
  const n = Math.trunc(players);
  if (n <= 1) {
    const one = numAt(map, '1');
    return one > 0 ? one : Math.max(hourlyRate, 0);
  }
  if (n > MAX_GROUP_PLAYERS) return 0;
  if (n <= OPEN_TIER) return numAt(map, String(n));
  const per = perPersonRate(map, OPEN_TIER);
  return per > 0 ? round2(per * n) : 0;
}

// Ponúkané pásma tak, ako ich má vidieť hráč — `price` je cena TRÉNERA za celú
// skupinu danej veľkosti. (pricing.ts:getTiers)
function getTiers(pricing, hourlyRate) {
  const map = pricing ?? {};
  const tiers = [];
  for (const p of GROUP_TIERS) {
    if (p === 1) {
      const price = numAt(map, '1') || hourlyRate;
      if (price > 0) tiers.push({ players: 1, price });
    } else {
      const price = groupRateFor(map, hourlyRate, p);
      if (price > 0) tiers.push({ players: p, price });
    }
  }
  return tiers;
}

function isStepMinute(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= DAY_MINUTES
    && v % TIME_BAND_STEP_MIN === 0;
}

// Prísne zámerne: pásma musia na seba nadväzovať bez dier a prekrytí. Server má
// tú istú kontrolu v `time_bands_problem()` (migrácia 334).
function validTimeBands(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value;
  if (typeof raw.enabled !== 'boolean') return null;
  if (raw.weekend !== 'same' && raw.weekend !== 'base') return null;
  if (!Array.isArray(raw.bands)) return null;
  if (raw.bands.length < 1 || raw.bands.length > MAX_TIME_BANDS) return null;

  const bands = [];
  let prevEnd = -1;
  for (const item of raw.bands) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const b = item;
    if (!TIME_BAND_KEYS.includes(b.key)) return null;
    if (!isStepMinute(b.start_min) || !isStepMinute(b.end_min)) return null;
    if (b.end_min <= b.start_min) return null;
    const pct = b.pct;
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return null;
    if (Math.abs(pct) > TIME_BAND_MAX_PCT) return null;
    if (round2(pct) !== pct) return null;
    if (prevEnd >= 0 && b.start_min !== prevEnd) return null;
    prevEnd = b.end_min;
    bands.push({ key: b.key, start_min: b.start_min, end_min: b.end_min, pct });
  }
  return { enabled: raw.enabled, weekend: raw.weekend, bands };
}

function timeBandsOf(pricing) {
  const tb = validTimeBands((pricing ?? {}).time_bands);
  return tb && tb.enabled ? tb : null;
}

// Pri nulovom percente sa NENÁSOBÍ — server preskakuje výpočet rovnako, takže
// sa tie dve cesty nemôžu rozísť ani o zaokrúhlenie.
function applyBandPct(rate, pct) {
  if (!pct) return rate;
  return round2(rate * (1 + pct / 100));
}

// ── Cenník služby — položky namiesto hodinových pásiem (pricing.ts:serviceItems) ──
//
// Fyzioterapia nie je tenis: predáva sa ÚKON („Vstupné vyšetrenie 60 min 45 €"),
// nie hodina delená medzi hráčov. Cenník služby má vlastný tvar — pole `items`
// v tom istom objekte cenníka.
const SERVICE_DURATIONS = [30, 45, 60, 90, 120];
const MAX_SERVICE_ITEMS = 5;

function serviceItems(pricing) {
  const raw = (pricing ?? {}).items;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const it of raw) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const name = typeof it.name === 'string' ? it.name.trim() : '';
    const { minutes, price } = it;
    if (!name) continue;
    if (!SERVICE_DURATIONS.includes(minutes)) continue;
    if (typeof price !== 'number' || !(price > 0)) continue;
    out.push({ name, minutes, price: round2(price) });
    if (out.length >= MAX_SERVICE_ITEMS) break;
  }
  return out;
}

/** Cenník trénera pre KONKRÉTNY šport — `pricing_by_sport[kód]`, inak legacy `pricing`. */
function pricingZaSport(coach, sportKod) {
  const poSporte = coach.pricing_by_sport && typeof coach.pricing_by_sport === 'object'
    ? coach.pricing_by_sport[sportKod]
    : null;
  return (poSporte && typeof poSporte === 'object') ? poSporte : (coach.pricing ?? {});
}

// Najnižšia sadzba individuálneho tréningu naprieč pásmami — pre „od X €".
function minTierRate(pricing, hourlyRate) {
  const base = groupRateFor(pricing, hourlyRate, 1);
  const bands = timeBandsOf(pricing);
  if (!bands || !(base > 0)) return base;
  const pcts = bands.bands.map((b) => b.pct);
  if (bands.weekend === 'base') pcts.push(0);
  return applyBandPct(base, Math.min(...pcts));
}

// ═══════════════════════════════════════════════════════════════════════════
//  Texty a formátovanie
// ═══════════════════════════════════════════════════════════════════════════

// Zameranie sa v appke od UX kola 9/2026 nezbiera a `sk.json` k nemu preto
// nemá kľúče (`search.filters.specializations` je prázdny objekt). Názvy sú tu
// napísané tak, ako ich appka používala predtým; keď sa kľúče do sk.json
// vrátia, treba ich zosúladiť.
const ZAMERANIE = {
  beginners: 'Začiatočníci',
  children: 'Deti',
  kids: 'Deti',
  juniors: 'Juniori',
  adults: 'Dospelí',
  competitive: 'Závodní hráči',
  seniors: 'Seniori',
  fitness: 'Kondícia',
};

// `profile.lang_*` v sk.json pokrýva len sk/cs/en; zvyšok je dopísaný v tom
// istom tvare (názov jazyka po slovensky, prvé písmeno veľké).
const JAZYKY = {
  sk: 'Slovenčina',
  cs: 'Čeština',
  en: 'Angličtina',
  de: 'Nemčina',
  hu: 'Maďarčina',
  uk: 'Ukrajinčina',
  ru: 'Ruština',
  pl: 'Poľština',
};

// sk.json: coach_pricing.court_included / court.on_site_note / court.in_app_note
const KURT = {
  included: (slovo) => `${slovo} je v cene`,
  on_site: (slovo) => `${slovo} sa platí na mieste`,
  in_app: (slovo, suma) => `${slovo} ${suma} navyše, platí sa v appke`,
};

// ═══════════════════════════════════════════════════════════════════════════
//  Športy a služby — jediný zdroj pravdy je `scripts/sport-katalog.json`,
//  kópia `docs/sport-katalog.json` z repa appky (42 športov/služieb v 5
//  kategóriách, rozšírenie 10. 9. 2026). Pri zmene katalógu v appke treba
//  kópiu tu prepísať a tento súbor si z nej sám dovytiahne mená, slovo pre
//  miesto (`venue_sk`) aj to, či ide o šport (level, sparing) alebo o
//  službu bez levelu (`kind: 'service'`).
//
//  Starí tréneri bez `sports` v RPC dostávajú `['tennis']` (pozri
//  `sportyOf`), takže zvyšok generátora sa na pole `sports` môže spoľahnúť
//  vždy.
// ═══════════════════════════════════════════════════════════════════════════

const SPORT_KATALOG = JSON.parse(fs.readFileSync(path.join(SCRIPTS_DIR, 'sport-katalog.json'), 'utf8'));

const SPORT_ORDER = SPORT_KATALOG.sports.slice().sort((a, b) => a.sort - b.sort).map((s) => s.code);

const SPORT_NAZOV = Object.fromEntries(SPORT_KATALOG.sports.map((s) => [s.code, s.sk]));

// Genitív pre „Tréning …" na profile, „Tréner(i) …" a nadpisy adresára.
const SPORT_GENITIV = Object.fromEntries(SPORT_KATALOG.sports.map((s) => [s.code, s.sk_gen]));

// Slovo pre miesto, kde sa šport/služba odohráva — „kurt", „ihrisko", „ordinácia"…
const SPORT_MIESTO = Object.fromEntries(SPORT_KATALOG.sports.map((s) => [s.code, s.venue_sk]));

// Kto to poskytuje, bez rodu — „tréner", „fyzioterapeut", „masér"…
const SPORT_POSKYTOVATEL = Object.fromEntries(SPORT_KATALOG.sports.map((s) => [s.code, s.provider_sk]));

// „sport" (level, sparing, skupiny) vs. „service" (cenník s položkami, bez levelu).
const SPORT_DRUH = Object.fromEntries(SPORT_KATALOG.sports.map((s) => [s.code, s.kind]));

const SPORT_SLUG = Object.fromEntries(SPORT_KATALOG.sports.map((s) => [s.code, slugify(s.sk)]));

// Slovo pre miesto, kde sa trénuje/poskytuje — podľa športu/služby trénera;
// pri kombinácii viacerých kódov naraz sa berie ten prvý (deterministické
// poradie `sportyOf`), rovnaké slovo majú aj titulok, aj text pri cenníku.
function miestoSlovoPre(sportyKodmi) {
  const slovo = SPORT_MIESTO[sportyKodmi[0]] || 'kurt';
  return velkePismeno(slovo);
}

/** Je táto sada kódov služba (fyzioterapia a pod.), nie šport? */
function jeSluzba(sportyKodmi) {
  return sportyKodmi.length > 0 && sportyKodmi.every((k) => SPORT_DRUH[k] === 'service');
}

/** Kódy športov trénera v pevnom, deterministickom poradí; bez záznamu = tenis. */
function sportyOf(coach) {
  const raw = Array.isArray(coach.sports) ? coach.sports : [];
  const znamych = SPORT_ORDER.filter((s) => raw.includes(s));
  return znamych.length ? znamych : ['tennis'];
}

/** „a, b, c" → „a, b a c" — slovenské vypočítavanie zoznamu. */
function spojSpojkou(zoznam) {
  if (zoznam.length === 0) return '';
  if (zoznam.length === 1) return zoznam[0];
  return `${zoznam.slice(0, -1).join(', ')} a ${zoznam[zoznam.length - 1]}`;
}

function velkePismeno(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// Ikony športov — rovnaký štýl ako IKONA (viewBox 24×24, stroke 1.8), len
// dosť jednoduché na to, aby boli čitateľné aj na 14px štítku.
const SPORT_IKONA = {
  tennis: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="8.4"></circle><path d="M4.6 7c2.8 2.2 2.8 7.8 0 10M19.4 7c-2.8 2.2-2.8 7.8 0 10"></path></svg>',
  badminton: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="4.2" r="1.6"></circle><path d="M12 6v3M8.2 20.5L10.6 9M15.8 20.5L13.4 9M5.2 17L10 9M18.8 17L14 9"></path></svg>',
  padel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="2.6" width="13" height="13.4" rx="6.5"></rect><path d="M12 16v5.4"></path><circle cx="9.3" cy="7" r=".5" fill="currentColor" stroke="none"></circle><circle cx="12" cy="6.4" r=".5" fill="currentColor" stroke="none"></circle><circle cx="14.7" cy="7" r=".5" fill="currentColor" stroke="none"></circle><circle cx="9.3" cy="10.6" r=".5" fill="currentColor" stroke="none"></circle><circle cx="12" cy="11.2" r=".5" fill="currentColor" stroke="none"></circle><circle cx="14.7" cy="10.6" r=".5" fill="currentColor" stroke="none"></circle></svg>',
  squash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.6c3.5.5 5.7 3.2 5.2 6.8-.5 3.5-3.6 5.7-7.2 5.2-3.5-.5-5.7-3.6-5.2-7.1.4-3 2.9-5.2 5.9-5.1"></path><path d="M8.6 14.3L3.4 21.4"></path></svg>',
  table_tennis: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.5" cy="9.5" r="6.3"></circle><path d="M14.7 13.8L20 19.5"></path></svg>',
  pickleball: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="3" width="12" height="12" rx="4"></rect><path d="M12 15v6"></path></svg>',
};

// Ostatné kategórie nemajú vlastnú ikonu pre každý šport zvlášť (bolo by ich
// 31) — jedna ikona kategórie stačí, na štítku 14px sa detail stratí.
const KATEGORIA_IKONA = {
  team: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.6"></circle><path d="M12 3.4v17.2M4 8.6h16M4 15.4h16"></path></svg>',
  fitness: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8v8M18 8v8M3 12h1.5M19.5 12H21M6 12h12"></path></svg>',
  individual: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5.4" r="2"></circle><path d="M12 8v5.4M12 13.4l-4 7M12 13.4l4 7M8.4 10l3.6 1.6 3.6-3"></path></svg>',
  health: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-7.5-4.6-9.8-9.3C.6 8 2.2 4.6 5.6 4.1c2-.3 3.7.6 4.4 2 .7-1.4 2.4-2.3 4.4-2 3.4.5 5 3.9 3.4 7.6C19.5 16.4 12 21 12 21z"></path></svg>',
};

const SPORT_KATEGORIA = Object.fromEntries(SPORT_KATALOG.sports.map((s) => [s.code, s.category]));

function ikonaPreSport(kod) {
  return SPORT_IKONA[kod] || KATEGORIA_IKONA[SPORT_KATEGORIA[kod]] || '';
}

function sportPillHtml(kod, trieda) {
  return `<span class="${trieda}">${ikonaPreSport(kod)}${esc(SPORT_NAZOV[kod] || kod)}</span>`;
}

// ═══════════════════════════════════════════════════════════════════════════
//  Sparingové skupiny — texty (migrácia 349, `public_sparring_groups()`)
//
//  Skupina nie je inzerát trénera: von ide len to, čo vydá RPC — názov, šport,
//  mesto, miesto, kedy sa hráva, koľko je miest, úroveň, krátka upútavka a
//  organizátor krstným menom. O peniazoch skupín web nehovorí vôbec (349).
// ═══════════════════════════════════════════════════════════════════════════

// sk.json: sparring.level_short (množné číslo, malými — do vety sa prvé písmeno
// zväčší). Rovnaké slová ako v appke, aby sa úroveň nikde nevolala inak.
const UROVNE = {
  beginner: 'začiatočníci',
  intermediate: 'mierne pokročilí',
  advanced: 'pokročilí',
  competitive: 'turnajoví',
};

const UROVEN_PORADIE = ['beginner', 'intermediate', 'advanced', 'competitive'];

// ISO deň (1 = pondelok … 7 = nedeľa), rovnako ako `recurrence.weekday` (342).
const DNI = ['', 'Pondelok', 'Utorok', 'Streda', 'Štvrtok', 'Piatok', 'Sobota', 'Nedeľa'];

/**
 * Úroveň skupiny jednou vetou: „Všetky úrovne", „Pokročilí" alebo
 * „Mierne pokročilí – pokročilí".
 *
 * Keď je vyplnená len jedna hranica, druhá je koniec stupnice — skupina
 * „od pokročilých" je otvorená aj turnajovým, nie len pokročilým.
 */
function urovenText(min, max) {
  const od = UROVEN_PORADIE.indexOf(String(min ?? ''));
  const doo = UROVEN_PORADIE.indexOf(String(max ?? ''));
  if (od < 0 && doo < 0) return 'Všetky úrovne';
  const a = od < 0 ? 0 : od;
  const b = doo < 0 ? UROVEN_PORADIE.length - 1 : doo;
  const zdola = Math.min(a, b);
  const zhora = Math.max(a, b);
  if (zdola === 0 && zhora === UROVEN_PORADIE.length - 1) return 'Všetky úrovne';
  if (zdola === zhora) return velkePismeno(UROVNE[UROVEN_PORADIE[zdola]]);
  return `${velkePismeno(UROVNE[UROVEN_PORADIE[zdola]])} – ${UROVNE[UROVEN_PORADIE[zhora]]}`;
}

/**
 * Kedy sa hráva: „Nedeľa 18:00–20:00", od 417 aj „Utorok a štvrtok 19:00–21:00".
 *
 * Partia smie hrávať VIACKRÁT DO TÝŽDŇA (417, Martin 21. 9. 2026) — dni sú
 * v `weekdays`. `weekday` v tom istom objekte drží prvý z nich a je tu ako
 * záloha: partia zapísaná pred 417 pole nemá vôbec. Čas stojí RAZ, lebo rozvrh
 * pozná jednu hodinu pre všetky dni; iná hodina v iný deň je výnimka na
 * jednotlivom termíne a tá na túto stránku nepatrí.
 *
 * Minúty v `recurrence` sú nástenný čas na kurte (Europe/Bratislava), preto sa
 * tu nič neprepočítava cez `Date` — rovnaká úvaha ako v appke
 * (`src/utils/sparringRecurrence.ts`). Jednorazový termín (`type:"once"`)
 * a neznámy tvar vrátia prázdny reťazec a riadok sa jednoducho nevykreslí:
 * dátum jedného stretnutia by na stránke, ktorá sa prepisuje raz za noc,
 * zostal visieť aj po ňom.
 */
function kedyText(recurrence) {
  const r = recurrence && typeof recurrence === 'object' ? recurrence : null;
  if (!r || r.type !== 'weekly') return '';
  // Platné ISO dni, zoradené a bez duplikátov. Jeden nezmysel v poli nemá
  // zmazať celý riadok — a keď v ňom neostane nič, hovorí `weekday` sám.
  const zPola = Array.isArray(r.weekdays)
    ? [...new Set(r.weekdays.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))]
      .sort((a, b) => a - b)
    : [];
  const dni = (zPola.length ? zPola : [Number(r.weekday)])
    .map((d) => DNI[d] || '')
    .filter(Boolean);
  const od = Number(r.start_min);
  const doo = Number(r.end_min);
  if (!dni.length || !Number.isFinite(od) || !Number.isFinite(doo)) return '';
  // Veľké písmeno má len prvý deň: „Utorok a Štvrtok" nie je veta.
  const veta = dni
    .map((d, i) => (i === 0 ? d : d.toLowerCase()))
    .reduce((acc, d, i) => (i === 0 ? d : i === dni.length - 1 ? `${acc} a ${d}` : `${acc}, ${d}`), '');
  return `${veta} ${cas(od)}–${cas(doo)}`;
}

/** Slovenské skloňovanie počtu skupín. */
function pocetSkupin(n) {
  return `${n} ${pocet(n, 'partia', 'partie', 'partií')}`;
}

/**
 * Maskot skupiny. `avatar_id` je názov obrázka zo zbierky maskotov appky
 * (`src/assets/avatars/` v repe appky, zmenšená kópia leží v `avatary/`);
 * keď skupina svojho nemá, berie sa maskot organizátora — rovnako ako v appke
 * (migrácia 346). Neznámy názov nekreslí nič a karta dostane značku Matchballu:
 * cudzí reťazec z databázy sa nesmie dostať do cesty k súboru.
 */
function avatarSubor(id) {
  const s = String(id ?? '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9]{0,15}$/.test(s)) return null;
  return fs.existsSync(path.join(ROOT, 'avatary', `${s}.jpg`)) ? `/avatary/${s}.jpg` : null;
}

const MESIACE = [
  'január', 'február', 'marec', 'apríl', 'máj', 'jún',
  'júl', 'august', 'september', 'október', 'november', 'december',
];

// sk.json: booking.band_morning / _afternoon / _evening
const PASMA = { morning: 'Doobeda', afternoon: 'Poobede', evening: 'Večer', custom: 'Vlastný čas' };

/** Slovenské číslo: desatinná čiarka, celé sumy bez „,00". */
function cislo(n) {
  const v = round2(n);
  const s = Number.isInteger(v) ? String(v) : v.toFixed(2);
  return s.replace('.', ',');
}

/** Hodnotenie sa píše na jedno desatinné miesto — „4,7“, nie „4,70“. */
function hodnotenie(n) {
  return (Math.round(Number(n) * 10) / 10).toFixed(1).replace('.', ',');
}

function suma(n, currency) {
  // Nezalomiteľná medzera pred menou — „20 €" sa nesmie rozpadnúť na dva riadky.
  return currency === 'CZK' ? `${cislo(n)}\u00a0Kč` : `${cislo(n)}\u00a0€`;
}

function cas(min) {
  const h = Math.floor(min / 60) % 24;
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function mesiacRok(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${MESIACE[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * Meno hodnotiaceho hráča tak, ako smie stáť na verejnej, Googlom indexovanej
 * stránke: krstné meno a z priezviska len začiatočné písmeno („Peter N.").
 *
 * Hráč súhlasil s tým, že jeho hodnotenie uvidí iný hráč v appke — nie s tým,
 * že sa jeho celé meno dá vygoogliť. RPC dnes vracia u niektorých hráčov celé
 * meno, takže sa skracuje tu; keď ho začne skracovať server, je to nečinná
 * operácia (meno bez priezviska prejde nezmenené).
 */
function menoRecenzenta(raw) {
  const casti = String(raw ?? '').trim().split(/\s+/).filter(Boolean);
  if (casti.length === 0) return 'Hráč';
  if (casti.length === 1) return casti[0];
  return `${casti[0]} ${[...casti[1]][0].toUpperCase()}.`;
}

/** Slovenské skloňovanie počtu hodnotení / trénerov. */
function pocet(n, one, few, other) {
  if (n === 1) return one;
  if (n >= 2 && n <= 4) return few;
  return other;
}

// ═══════════════════════════════════════════════════════════════════════════
//  HTML pomôcky
// ═══════════════════════════════════════════════════════════════════════════

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Text do JSON-LD aj do JS reťazca — `</script>` musí zostať neškodný. */
function json(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

/** Diakritika preč, medzery na pomlčky — z `city_key` na kus adresy. */
function slugify(s) {
  return String(s ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// ═══════════════════════════════════════════════════════════════════════════
//  QR kód → inline SVG
// ═══════════════════════════════════════════════════════════════════════════

/**
 * QR ako SVG bez externého obrázka. Jeden `<path>` zo všetkých tmavých modulov:
 * `<rect>` na modul by pri 29×29 znamenal stovky uzlov navyše.
 */
function qrSvg(text, { size, label }) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const parts = [];
  for (let r = 0; r < n; r++) {
    let c = 0;
    while (c < n) {
      if (!qr.isDark(r, c)) { c++; continue; }
      let end = c;
      while (end < n && qr.isDark(r, end)) end++;
      parts.push(`M${c} ${r}h${end - c}v1h-${end - c}z`);
      c = end;
    }
  }
  return `<svg viewBox="0 0 ${n} ${n}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="${esc(label)}">`
    + `<rect width="${n}" height="${n}" fill="#fff"></rect>`
    + `<path fill="#071A13" d="${parts.join('')}"></path></svg>`;
}

// ═══════════════════════════════════════════════════════════════════════════
//  Ikony (inline SVG, rovnaké ako v návrhu)
// ═══════════════════════════════════════════════════════════════════════════

const IKONA = {
  hviezda: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.5l2.9 5.9 6.5.95-4.7 4.6 1.1 6.5L12 17.4 6.2 20.45l1.1-6.5-4.7-4.6 6.5-.95z"/></svg>',
  fajka: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12.5l4.5 4.5 10.5-10.5"></path></svg>',
  kalendar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="15.5" rx="3.5"></rect><path d="M8 2.8v4M16 2.8v4M3.5 10h17"></path></svg>',
  sprava: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.8a8.3 8.3 0 0 1-11.9 7.5L4 21l1.8-4.9A8.3 8.3 0 1 1 21 11.8z"></path></svg>',
  zdielat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15.5V3.5"></path><path d="M8 7.2L12 3.2l4 4"></path><path d="M5 13.5v6a1.6 1.6 0 0 0 1.6 1.6h10.8a1.6 1.6 0 0 0 1.6-1.6v-6"></path></svg>',
  pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21.5s7-5.9 7-11.4a7 7 0 1 0-14 0c0 5.5 7 11.4 7 11.4z"></path><circle cx="12" cy="10" r="2.6"></circle></svg>',
  slnko: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"></circle><path d="M12 2.6v2.2M12 19.2v2.2M4.3 4.3l1.6 1.6M18.1 18.1l1.6 1.6M2.6 12h2.2M19.2 12h2.2M4.3 19.7l1.6-1.6M18.1 5.9l1.6-1.6"></path></svg>',
  mesiac: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.4 14.3A8.6 8.6 0 0 1 9.7 3.6a8.6 8.6 0 1 0 10.7 10.7z"></path></svg>',
  hodiny: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.6"></circle><path d="M12 7.2V12l3.2 2"></path></svg>',
  sipka: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12h15M13.5 6l6 6-6 6"></path></svg>',
  zavriet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"></path></svg>',
  apple: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M16.4 12.8c0-2.2 1.8-3.3 1.9-3.35-1-1.5-2.6-1.7-3.2-1.72-1.4-.14-2.7.8-3.4.8-.7 0-1.8-.78-2.9-.76-1.5.02-2.9.87-3.7 2.2-1.6 2.7-.4 6.8 1.1 9.02.8 1.1 1.7 2.3 2.8 2.26 1.1-.04 1.5-.7 2.9-.7 1.3 0 1.7.7 2.9.68 1.2-.02 2-1.1 2.7-2.2.85-1.26 1.2-2.5 1.22-2.56-.03-.01-2.34-.9-2.36-3.57z"/><path d="M14.2 6.3c.6-.75 1-1.78.9-2.8-.87.03-1.93.58-2.56 1.32-.56.65-1.05 1.7-.92 2.7.97.07 1.96-.5 2.58-1.22z"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4.6 2.4v19.2c0 .62.68 1 1.2.68l14.5-9.6a.8.8 0 0 0 0-1.36L5.8 1.72a.8.8 0 0 0-1.2.68z"/></svg>',
};

function hviezdy(rating, triedaOff = 'off') {
  const plne = Math.round(rating);
  let out = '';
  for (let i = 1; i <= 5; i++) {
    out += i <= plne
      ? IKONA.hviezda
      : IKONA.hviezda.replace('<svg ', `<svg class="${triedaOff}" `);
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
//  Spoločné časti stránky (hlavička, pätička, hlava dokumentu)
// ═══════════════════════════════════════════════════════════════════════════

// Ikony sú tie isté ako v `index.html`, len absolútnou cestou — stránky trénerov
// sedia o dva priečinky hlbšie a relatívne cesty by hľadali `t/katka/favicon.ico`.
const FAVICONY = `<link rel="icon" href="/favicon-m.ico" sizes="48x48">
<link rel="icon" type="image/png" sizes="32x32" href="/icon-m-32.png">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-m-192.png">
<link rel="apple-touch-icon" sizes="180x180" href="/icon-m-180.png">
<meta name="theme-color" content="#071A13">`;

// Náhľad odkazu. Jeden obrázok pre celý web — ten istý, aký má hlavná stránka.
// (Stránka trénera si ho prepíše jeho fotkou; kto fotku nemá, dostane tento.)
const OG_OBRAZOK = `${WEB_ORIGIN}/og-m.jpg`;
// Rozmery obrázka do správy pre trénera — pozri `scripts/og-obrazok.mjs`.
const OG_SIRKA = 1200;
const OG_VYSKA = 630;

// Zástupná fotka trénera či partie: tmavozelený kruh s logom, nie holé logo.
// Logo je priehľadné M — v okrúhlom rámčeku by z neho ostali odseknuté rohy
// na bielom. Tento obrázok je štvorec, takže ho `object-fit:cover` oreže na
// čistý kruh a v tmavej ploche logo svieti.
const ZASTUPNA_FOTKA = '/avatar-zastupny-m.webp';

const PISMO = `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;500;600;700;800&display=swap" rel="stylesheet">`;

/**
 * Lišta. Presne tie isté odkazy v tom istom poradí ako na domovskej stránke —
 * menu sa pri prechode na Trénerov či Partie nesmie meniť (Martin, 11. 9.).
 * Od 20. 9. vedú prvé dve položky na ZOZNAMY, nie na sekcie domovskej stránky:
 * `/treneri/` a `/skupiny/` sú to, po čom človek prišiel, a doteraz sa k nim
 * dostal len zrolovaním k sekcii „Kam ďalej". „Pre hráčov" v lište nestojí —
 * hráč je ten, kto stránku otvoril.
 *
 * Preto sa tu odteraz aktívna položka aj ZVÝRAZŇUJE: dve z troch vedú na tieto
 * stránky, takže je čo zvýrazniť. `kde` je 'mesta' | 'treneri' | 'skupiny' |
 * 'pre-trenerov' | null. Od 17. 10. 2026 vedie každá položka na vlastnú
 * stránku — „Pre trénerov" predtým skákalo na sekciu hlavnej stránky.
 * Stránka trénera (`/t/<slug>/`) patrí pod Trénerov — drobčeková navigácia nad
 * ňou začína tou istou položkou.
 */
function hlavicka(kde = null) {
  const akt = (co) => (co === kde ? ' class="aktivna" aria-current="page"' : '');
  const aktM = (co) => (co === kde ? ' aria-current="page"' : '');
  return `<div class="nav-shell">
  <nav class="nav" aria-label="Hlavná navigácia">
    <a class="brand" href="/">
      <img class="mark" src="/logo-m.webp" alt="" width="192" height="192">
      <span>Match<b>ball</b></span>
    </a>
    <div class="nav-links">
      <a href="/mesta/"${akt('mesta')}>Mestá</a>
      <a href="/treneri/"${akt('treneri')}>Tréneri</a>
      <a href="/skupiny/"${akt('skupiny')}>Partie</a>
      <a href="/pre-trenerov/"${akt('pre-trenerov')}>Pre trénerov</a>
    </div>
    <a class="btn btn-lime btn-sm nav-cta" href="/stiahnut/">Stiahnuť</a>
    <button class="nav-burger" id="burger" type="button" aria-label="Menu" aria-expanded="false" aria-controls="mobileMenu"><span></span></button>
  </nav>
</div>
<div class="mobile-menu" id="mobileMenu">
  <a href="/mesta/"${aktM('mesta')}>Mestá</a>
  <a href="/treneri/"${aktM('treneri')}>Tréneri</a>
  <a href="/skupiny/"${aktM('skupiny')}>Partie</a>
  <a href="/pre-trenerov/"${aktM('pre-trenerov')}>Pre trénerov</a>
  <a class="btn btn-lime" href="/stiahnut/">Stiahnuť appku</a>
</div>
<script>
(function(){
  var b=document.getElementById('burger'),m=document.getElementById('mobileMenu');
  if(!b||!m)return;
  function zavri(){b.setAttribute('aria-expanded','false');m.classList.remove('open');document.body.style.overflow='';}
  b.addEventListener('click',function(){
    if(b.getAttribute('aria-expanded')==='true'){zavri();return;}
    b.setAttribute('aria-expanded','true');m.classList.add('open');document.body.style.overflow='hidden';
  });
  m.addEventListener('click',function(e){if(e.target.closest('a'))zavri();});
  document.addEventListener('keydown',function(e){if(e.key==='Escape')zavri();});
})();
</script>`;
}

const PATICKA = `<footer>
  <div class="wrap">
    <div class="foot-grid">
      <div>
        <a class="brand" href="/" style="font-size:1.2rem">
          <img class="mark" src="/logo-m.webp" alt="" width="192" height="192" loading="lazy" decoding="async">
          <span>Match<b>ball</b></span>
        </a>
        <p class="foot-slogan">Šport nás spája. <b>My spájame vás.</b></p>
        <p class="foot-about">Nájdi spoluhráča, partiu alebo trénera na svoj šport v tvojom meste. Viac ako 40 športov a služieb, zadarmo pre hráčov aj trénerov.</p>
      </div>
      <div>
        <h4 class="foot-h">Stránka</h4>
        <div class="foot-links">
          <a href="/video/">Video</a>
          <a href="/#hracom">Pre hráčov</a>
          <a href="/#spoluhraci">Spoluhráči</a>
          <a href="/#partie">Partie</a>
          <a href="/pre-trenerov/">Pre trénerov</a>
          <a href="/#sluzby">Zdravie a služby</a>
          <a href="/#ceny">Platby</a>
        </div>
      </div>
      <div>
        <h4 class="foot-h">Zoznamy a kontakt</h4>
        <div class="foot-links">
          <a href="/mesta/">Šport podľa miest</a>
          <a href="/treneri/">Tréneri podľa miest</a>
          <a href="/skupiny/">Partie podľa miest</a>
          <a href="/stiahnut/">Stiahnuť appku</a>
          <a href="/legal/privacy.html">Ochrana osobných údajov</a>
          <a href="/legal/terms.html">Podmienky používania</a>
          <a href="mailto:support@matchballapp.com">support@matchballapp.com</a>
        </div>
      </div>
    </div>
    <div class="foot-bottom">
      <span>Matchball — Martin Mucha · Košice, Slovensko · IČO&nbsp;57&nbsp;799&nbsp;032</span>
      <span>© 2026 Matchball</span>
    </div>
  </div>
</footer>`;

/**
 * Tokeny, typografia, tlačidlá, hlavička a pätička — spoločné pre obe stránky.
 *
 * Mobil je základ, desktop je nadstavba v `@media (min-width:900px)`: návrhy
 * boli dva (Main.dc.html 1440 px, Mobil.dc.html 390 px), stránka je jedna.
 */
const CSS_ZAKLAD = `:root{
  /* Tá istá paleta ako hlavná stránka (web/index.html, 17. 9. 2026): zelená
     z loga, tmavozelená namiesto čiernej, limetka a modrá zo srdca.
     \`--green\` je zámerne tmavší odtieň #15803D — je to jediná zelená, ktorou
     sa na bielej karte píše text (ceny, hodnotenia, odkazy) a svetlejší
     #1E9E52 by na kontrast nestačil. Výplne tlačidiel ho znesú tiež. */
  --ink:#071A13;--ink-soft:#0C2419;--ink-3:#123125;
  --paper:#F5F8F5;--card:#FFFFFF;
  --green:#15803D;--green-dark:#0F6A36;--green-soft:#E9F5ED;
  --lime:#51E041;--lime-dim:#B7F2C9;--blue:#1378ED;
  --fg:#0F1F17;--muted:#47594F;--line:#DFE8E2;
  --on-dark:#EAF3ED;--on-dark-muted:#A6BEB0;
  --gold:#E8B23A;
  --focus:#15803D;
  --radius-xl:30px;--radius-lg:24px;--radius-md:16px;
  --shadow-soft:0 1px 2px rgba(7,26,19,.05),0 14px 34px -16px rgba(7,26,19,.18);
  --shadow-lift:0 2px 6px rgba(7,26,19,.07),0 28px 56px -20px rgba(7,26,19,.28);
  --ease:cubic-bezier(.22,1,.36,1);--max:1200px;
  /* Prechod značky z loga (modrá → tyrkysová → zelená). Je to AKCENT, nie
     farba akcie: značí nadpisy sekcií, „ball" v mene a žiaru tmavých panelov.
     Akcie ostávajú zelené ako v appke. Tmavšia verzia je na svetlý podklad,
     svetlejšia na tmavý. */
  --grad:linear-gradient(92deg,#1378ED 0%,#0FA9C4 52%,#1FAE55 100%);
  --grad-on-dark:linear-gradient(92deg,#5CB2FF 0%,#35D6C4 48%,#7CEB6A 100%);
  --blue-soft:#E8F1FE;
}
*,*::before,*::after{box-sizing:border-box}
/* Hlavička stránku prekrýva, takže kotva (#pridat-sa) musí zastaviť pod ňou. */
html{scroll-behavior:smooth;-webkit-text-size-adjust:100%;scroll-padding-top:104px}
body{margin:0;background:var(--paper);color:var(--fg);
  font-family:"Outfit",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
  font-size:17px;line-height:1.65;font-weight:400;-webkit-font-smoothing:antialiased;
  overflow-x:hidden;display:flex;flex-direction:column;min-height:100vh;
  padding-top:80px}
img,svg{display:block;max-width:100%}
a{color:inherit;text-decoration:none}
button{font:inherit;color:inherit}
[hidden]{display:none!important}
:focus-visible{outline:3px solid var(--focus);outline-offset:3px;border-radius:6px}
.wrap{max-width:var(--max);margin:0 auto;padding:0 20px;width:100%}
h1,h2,h3{margin:0;font-weight:700;letter-spacing:-.028em;word-spacing:.05em;line-height:1.06;text-wrap:balance}
h1{font-size:clamp(2.2rem,6.4vw,3.6rem);font-weight:800;line-height:1.03}
h2{font-size:clamp(1.7rem,3.6vw,2.5rem)}
h3{font-size:1.16rem;line-height:1.26;letter-spacing:-.018em}
p{margin:0;text-wrap:pretty}
.lead{font-size:1.05rem;color:var(--muted);line-height:1.6;max-width:38rem}
.eyebrow{display:inline-flex;align-items:center;gap:9px;font-size:.78rem;font-weight:600;
  letter-spacing:.15em;text-transform:uppercase;color:var(--green);margin-bottom:14px}
.eyebrow::before{content:"";width:26px;height:3px;border-radius:3px;background:var(--grad)}
.skip{position:absolute;left:-9999px;top:0;padding:12px 18px;background:var(--ink);color:#fff;
  border-radius:0 0 12px 0;z-index:200}
.skip:focus{left:0}

/* ── Tlačidlá ───────────────────────────────────────────────
   Jedna rodina ako na hlavnej stránke. Text sa vždy zmestí:
   \`white-space:nowrap\` a krátke popisy, žiadne tri bodky. */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:10px;
  padding:15px 26px;border-radius:999px;border:0;cursor:pointer;line-height:1.2;
  font-weight:600;font-size:1rem;white-space:nowrap;text-decoration:none;
  transition:transform .3s var(--ease),box-shadow .3s var(--ease),background .2s}
.btn-dark{background:var(--ink);color:#fff}
.btn-dark:hover{transform:translateY(-2px);background:var(--ink-3)}
.btn-green{background:var(--green);color:#fff;box-shadow:0 10px 24px -12px rgba(21,128,61,.9)}
.btn-green:hover{transform:translateY(-2px);background:var(--green-dark)}
.btn-light{background:#fff;color:var(--fg);box-shadow:var(--shadow-soft)}
.btn-light:hover{transform:translateY(-2px);box-shadow:var(--shadow-lift)}
.btn-ghost{background:rgba(255,255,255,.07);color:#fff;border:1px solid rgba(255,255,255,.24)}
.btn-ghost:hover{transform:translateY(-2px);background:rgba(255,255,255,.14)}
.btn-lime{background:var(--lime);color:#06210F;box-shadow:0 12px 28px -14px rgba(81,224,65,.9)}
.btn-lime:hover{transform:translateY(-2px);background:#6BEA5C}
.btn-sm{padding:0 19px;min-height:44px;font-size:.93rem}
.btn svg{width:19px;height:19px;flex:0 0 19px}
.btn:active{transform:translateY(0) scale(.98)}

/* ── Plávajúca hlavička ─────────────────────────────────────
   Tmavý sklenený panel nad obsahom, rovnaký ako na hlavnej stránke. Tmavý je
   zámerne: pilulka tak vyzerá rovnako nad svetlým zoznamom aj nad tmavou
   fotkou trénera a nemusí sa pri rolovaní prezliekať. */
.nav-shell{position:fixed;top:14px;left:0;right:0;z-index:80;padding:0 16px;pointer-events:none}
.nav{max-width:min(1060px,100%);margin:0 auto;pointer-events:auto;
  display:flex;align-items:center;gap:12px;
  padding:9px 9px 9px 18px;border-radius:999px;
  background:rgba(7,26,19,.88);
  -webkit-backdrop-filter:saturate(180%) blur(16px);backdrop-filter:saturate(180%) blur(16px);
  border:1px solid rgba(255,255,255,.12);
  box-shadow:0 10px 30px -14px rgba(7,26,19,.7);
  color:#fff;--focus:var(--lime)}
.brand{display:flex;align-items:center;gap:10px;min-height:44px;font-weight:700;font-size:1.06rem;letter-spacing:-.02em}
.brand .mark{width:30px;height:30px;flex:0 0 30px}
/* „ball" v prechode značky, ako v logu. */
.brand b{font-weight:inherit;color:#7BE495}
@supports ((-webkit-background-clip:text) or (background-clip:text)){
  .brand b{background:var(--grad-on-dark);-webkit-background-clip:text;background-clip:text;
    -webkit-text-fill-color:transparent;color:transparent}
}
.nav-links{display:none;gap:4px;margin-left:auto}
.nav-links a{display:inline-flex;align-items:center;min-height:44px;padding:0 14px;border-radius:999px;color:rgba(255,255,255,.82);font-size:.94rem;
  font-weight:500;transition:background .2s,color .2s}
.nav-links a:hover{background:rgba(255,255,255,.1);color:#fff}
/* Kde práve som. Nie ďalšia farba — len plná biela a pevnejší podklad, teda
   to isté, čo robí prejdenie myšou, natrvalo. */
.nav-links a.aktivna{background:rgba(255,255,255,.14);color:#fff;font-weight:600}
.nav-cta{margin-left:auto}
/* Menu na telefóne. Bez neho sa z podstránky nedalo prejsť z Trénerov na
   Partie inak než cez pätičku. To isté tlačidlo a tá istá plachta ako na
   hlavnej stránke. */
.nav-burger{width:44px;height:44px;flex:0 0 44px;border-radius:999px;border:1px solid rgba(255,255,255,.2);
  background:rgba(255,255,255,.06);cursor:pointer;position:relative;padding:0}
.nav-burger span,.nav-burger::before,.nav-burger::after{
  content:"";position:absolute;left:12px;width:20px;height:2px;border-radius:2px;background:#fff;
  transition:transform .3s var(--ease),opacity .2s}
.nav-burger span{top:21px}
.nav-burger::before{top:15px}
.nav-burger::after{top:27px}
.nav-burger[aria-expanded="true"] span{opacity:0}
.nav-burger[aria-expanded="true"]::before{transform:translateY(6px) rotate(45deg)}
.nav-burger[aria-expanded="true"]::after{transform:translateY(-6px) rotate(-45deg)}
.mobile-menu{position:fixed;inset:0;z-index:70;background:var(--ink);color:#fff;
  display:flex;flex-direction:column;justify-content:center;gap:6px;padding:90px 28px 40px;
  opacity:0;visibility:hidden;transform:translateY(-8px);
  transition:opacity .28s var(--ease),transform .28s var(--ease),visibility .28s;--focus:var(--lime)}
.mobile-menu.open{opacity:1;visibility:visible;transform:none}
.mobile-menu a:not(.btn){font-size:1.5rem;font-weight:600;padding:13px 0;border-bottom:1px solid rgba(255,255,255,.1)}
.mobile-menu a[aria-current="page"]{color:var(--lime)}
.mobile-menu .btn{margin-top:26px}

/* ── Drobčeková navigácia ───────────────────────────────────── */
.crumbs{display:flex;align-items:center;flex-wrap:wrap;gap:2px 8px;color:var(--muted);font-size:.86rem;
  margin:8px 0 0}
.crumbs a{display:inline-flex;align-items:center;min-height:44px;text-decoration:underline;
  text-decoration-color:transparent;text-underline-offset:3px;transition:color .2s,text-decoration-color .2s}
.crumbs a:hover{color:var(--green);text-decoration-color:currentColor}
.crumbs .sep{opacity:.45}
.crumbs .now{color:var(--fg);font-weight:600}

/* ── Prázdny stav ───────────────────────────────────────────
   Zoznam bez položiek nie je prázdna stránka: povie, prečo tu nič nie je,
   a ponúkne cestu ďalej. */
.empty{background:var(--card);border:1px solid var(--line);border-radius:var(--radius-lg);
  box-shadow:var(--shadow-soft);padding:32px 24px;margin-bottom:44px;text-align:center}
.empty h2{font-size:1.45rem}
.empty p{color:var(--muted);margin:10px auto 0;max-width:34rem}
.empty .row{display:flex;flex-wrap:wrap;justify-content:center;gap:10px;margin-top:22px}

/* ── Pätička ────────────────────────────────────────────────
   Tmavý pás, ten istý materiál ako hlavička — na hlavnej stránke tiež. */
footer{margin-top:auto;background:var(--ink);color:var(--on-dark);
  padding:52px 0 32px;--focus:var(--lime)}
footer .brand{font-size:1.2rem;color:#fff}
.foot-grid{display:grid;gap:30px}
.foot-h{margin:0 0 14px;font-size:.76rem;letter-spacing:.12em;text-transform:uppercase;
  color:#fff;opacity:.7;font-weight:600}
.foot-links{display:grid;gap:2px}
.foot-links a{display:flex;align-items:center;min-height:44px;font-size:.96rem;color:var(--on-dark-muted);transition:color .2s}
.foot-slogan{margin-top:16px;font-size:1.12rem;font-weight:700;letter-spacing:-.02em;line-height:1.3;color:#fff}
.foot-slogan b{font-weight:inherit;color:#7BE495}
@supports ((-webkit-background-clip:text) or (background-clip:text)){
  .foot-slogan b{background:var(--grad-on-dark);-webkit-background-clip:text;background-clip:text;
    -webkit-text-fill-color:transparent;color:transparent}
}
.foot-links a:hover{color:#fff}
.foot-about{color:var(--on-dark-muted);font-size:.95rem;margin-top:8px;max-width:26rem}
.foot-bottom{display:flex;flex-wrap:wrap;gap:10px;justify-content:space-between;
  margin-top:36px;padding-top:22px;border-top:1px solid rgba(255,255,255,.14);
  color:var(--on-dark-muted);font-size:.88rem}

@media (min-width:900px){
  body{padding-top:96px}
  .nav{padding:10px 10px 10px 22px;gap:18px}
  .brand{gap:11px;font-size:1.12rem}
  .nav-links{display:flex}
  .nav-cta{margin-left:4px}
  .nav-burger,.mobile-menu{display:none}
  .empty{padding:48px 40px;margin-bottom:64px}
  .empty h2{font-size:1.8rem}
  .lead{font-size:1.15rem}
  .eyebrow{font-size:.8rem;margin-bottom:18px}
  h3{font-size:1.3rem}
  footer{padding:76px 0 44px}
  .foot-grid{grid-template-columns:1.5fr 1fr 1fr;gap:40px}
  .foot-about{font-size:.98rem}
  .foot-links a{font-size:.98rem;min-height:36px}
  .foot-bottom{margin-top:52px;padding-top:26px;font-size:.9rem}
}
@media (prefers-reduced-motion:reduce){
  html{scroll-behavior:auto}
  *,*::before,*::after{transition-duration:.01ms!important;animation-duration:.01ms!important}
}`;

// ═══════════════════════════════════════════════════════════════════════════
//  Stránka trénera — CSS
// ═══════════════════════════════════════════════════════════════════════════

const CSS_TRENER = `main{padding-bottom:96px}
.crumbs{margin:6px 0 18px}

/* Hero. Na mobile je fotka s prekrytým titulkom (Mobil.dc.html), na desktope
   dvojstĺpec (Main.dc.html). Jedna značka pre oboje: pri 900 px sa obal fotky
   zmení na „display:contents“ a jeho deti sa stanú priamymi bunkami mriežky —
   nadpis tak prejde z vnútra fotky do vedľajšieho stĺpca bez toho, aby bol
   v dokumente dvakrát. */
.hero{display:grid;gap:0}
.hero-photo{position:relative}
.hero-shot{position:relative;border-radius:24px;overflow:hidden;height:min(360px,86vw);
  box-shadow:0 3px 6px rgba(7,26,19,.06),0 26px 48px -22px rgba(7,26,19,.34)}
.hero-shot .foto{width:100%;height:100%;object-fit:cover;object-position:center 22%}
/* Bez fotky: tmavý panel so žiarou značky a iniciálami — nie logo cez celú
   plochu, ktoré na telefóne liezlo pod meno. */
.hero-shot.bez{height:290px;background:var(--ink);display:flex;justify-content:center;padding-top:24px;
  background-image:radial-gradient(circle at 82% 0%,rgba(53,214,196,.3),transparent 55%),
    radial-gradient(circle at 0% 100%,rgba(19,120,237,.34),transparent 55%)}
.hero-shot .inic{width:76px;height:76px;border-radius:50%;display:grid;place-items:center;
  background:var(--grad);color:#fff;font-size:1.6rem;font-weight:700;letter-spacing:-.02em;
  border:3px solid rgba(255,255,255,.9);box-shadow:0 14px 30px -10px rgba(0,0,0,.6)}
.hero-shot.bez .hero-veil{display:none}
.hero-veil{position:absolute;inset:0;
  background:linear-gradient(180deg,rgba(5,18,12,0) 34%,rgba(5,18,12,.44) 62%,rgba(5,18,12,.88) 100%)}
.hero-cap{position:absolute;left:22px;right:22px;bottom:20px;color:#fff}
.hero-cap .eyebrow{color:var(--lime)}
.hero-cap .eyebrow::before{background:var(--grad-on-dark)}
.hero-cap h1{color:#fff;text-shadow:0 2px 18px rgba(5,18,12,.5)}
.meta{display:flex;align-items:center;flex-wrap:wrap;gap:9px;margin-top:9px;
  color:rgba(255,255,255,.86);font-size:.92rem}
.meta .rate{display:inline-flex;align-items:center;gap:6px;color:#fff;font-weight:700}
.meta .rate svg{width:16px;height:16px;color:var(--lime)}
.meta .dot{width:3px;height:3px;border-radius:50%;background:rgba(255,255,255,.5)}
.club-line{display:flex;align-items:center;gap:7px;margin-top:16px;color:var(--muted);font-size:.94rem}
.club-line svg{width:16px;height:16px;flex:0 0 16px;color:var(--green)}
.teach-line{display:flex;gap:10px;align-items:baseline;margin-top:10px;font-size:.94rem;line-height:1.4}
.teach-line .k{flex:0 0 auto;font-size:.74rem;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
.teach-line .v{color:var(--fg);font-weight:500}
.verified{display:inline-flex;align-items:center;gap:8px;padding:8px 15px 8px 11px;border-radius:999px;
  background:var(--green-soft);border:1px solid rgba(30,158,82,.18);color:var(--green-dark);
  font-size:.86rem;font-weight:600;margin-top:16px}
.verified svg{width:16px;height:16px;flex:0 0 16px}
/* Stĺpcov je toľko, koľko je čísel: nový tréner má len cenu a prázdne bunky
   vedľa nej vyzerali ako nenačítaný obsah. */
.stats{display:grid;grid-template-columns:repeat(var(--n,3),1fr);gap:1px;background:var(--line);
  border-radius:20px;overflow:hidden;border:1px solid var(--line);margin-top:16px}
.stat{background:var(--card);padding:16px 12px}
.stat .num{font-size:1.42rem;font-weight:700;letter-spacing:-.03em;color:var(--green);line-height:1.2;font-variant-numeric:tabular-nums}
.stats.n1{display:inline-grid;min-width:11rem}
.stats.n1 .stat{padding-right:28px}
.stat .lbl{margin-top:2px;color:var(--muted);font-size:.76rem;line-height:1.35}
.actions{display:none;align-items:center;gap:12px;margin-top:26px}
.icon-btn{width:52px;height:52px;border-radius:50%;border:1px solid var(--line);background:#fff;
  display:grid;place-items:center;cursor:pointer;box-shadow:var(--shadow-soft);
  transition:transform .35s var(--ease),box-shadow .35s var(--ease),color .25s}
.icon-btn svg{width:20px;height:20px}
.icon-btn:hover{transform:translateY(-2px);box-shadow:var(--shadow-lift);color:var(--green)}
.note{margin-top:14px;color:var(--muted);font-size:.88rem;line-height:1.55}

.sec{margin-top:38px}
.bio{font-size:1rem;line-height:1.72;margin-top:14px;white-space:pre-line}
.sub{font-size:.74rem;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);
  margin:26px 0 12px}
.pills{display:flex;flex-wrap:wrap;gap:8px}
.pill{padding:8px 15px;border-radius:999px;background:#fff;border:1px solid var(--line);
  font-size:.9rem;font-weight:500;box-shadow:0 1px 2px rgba(7,26,19,.04)}
.pill-soft{background:var(--green-soft);border-color:rgba(30,158,82,.16);color:var(--green-dark);font-weight:600}
.pill-sport{display:inline-flex;align-items:center;gap:6px}
.pill-sport svg{width:14px;height:14px;flex:0 0 14px}
.place{background:var(--card);border:1px solid var(--line);border-radius:var(--radius-lg);
  overflow:hidden;box-shadow:var(--shadow-soft);display:flex;flex-direction:column}
.place-map{height:104px;flex:0 0 104px;position:relative;
  background:
    linear-gradient(90deg,rgba(30,158,82,.12) 1px,transparent 1px) 0 0/26px 26px,
    linear-gradient(180deg,rgba(30,158,82,.12) 1px,transparent 1px) 0 0/26px 26px,
    linear-gradient(140deg,#DCEBE1,#F1F7F2 55%,#E3EFE7)}
.place-map::after{content:"";position:absolute;left:0;right:0;top:62%;height:14px;
  background:rgba(81,224,65,.5);transform:rotate(-6deg)}
.place-map .pinwrap{position:absolute;left:50%;top:46%;transform:translate(-50%,-50%);
  width:36px;height:36px;border-radius:50%;background:var(--green);color:#fff;display:grid;place-items:center;
  box-shadow:0 8px 18px -6px rgba(30,158,82,.7);z-index:1}
.place-map .pinwrap svg{width:18px;height:18px}
.place-body{padding:18px 20px}
.place-body .name{font-weight:700;font-size:1.04rem;letter-spacing:-.02em}
.place-body .addr{color:var(--muted);font-size:.92rem;margin-top:2px}
.place-body .tag{margin-top:10px;display:inline-flex;align-items:center;gap:7px;color:var(--green-dark);
  font-size:.86rem;font-weight:600}
.place-body .tag svg{width:14px;height:14px;flex:0 0 14px}

.price{background:var(--card);border:1px solid var(--line);border-radius:var(--radius-lg);
  box-shadow:var(--shadow-lift);padding:22px 20px 20px;margin-top:16px}
.price h3{margin-bottom:2px}
.price .cap{color:var(--muted);font-size:.88rem;margin-bottom:14px}
.prow{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 0}
.prow+.prow{border-top:1px solid var(--line)}
.prow .lab{font-weight:600;font-size:.98rem;line-height:1.35}
.prow .sub2{color:var(--muted);font-size:.8rem;line-height:1.4}
.prow .val{font-weight:700;font-size:1.06rem;letter-spacing:-.02em;text-align:right;white-space:nowrap;line-height:1.3;font-variant-numeric:tabular-nums}
.prow .val small{display:block;font-weight:500;font-size:.76rem;color:var(--muted);letter-spacing:0;line-height:1.35}
.price hr{border:0;border-top:1px solid var(--line);margin:14px 0 4px}
.band{display:flex;align-items:center;gap:11px;padding:10px 0}
.band .ico{width:34px;height:34px;flex:0 0 34px;border-radius:10px;display:grid;place-items:center;
  background:var(--green-soft);color:var(--green-dark)}
.band .ico svg{width:18px;height:18px}
.band .t{font-weight:600;font-size:.95rem;line-height:1.3}
.band .h{color:var(--muted);font-size:.82rem;line-height:1.35}
.band .v{margin-left:auto;font-weight:700;font-size:.98rem;white-space:nowrap}
.price .btn{width:100%;margin-top:16px}
.price .foot{margin-top:10px;text-align:center;color:var(--muted);font-size:.82rem}

.rev-head .stars{display:flex;gap:3px;margin-bottom:10px;color:var(--gold)}
.rev-head .stars svg{width:19px;height:19px}
.rev-head .lead{margin-top:12px;font-size:.96rem}
.revs{display:grid;gap:14px;margin-top:20px}
.rev{background:var(--card);border:1px solid var(--line);border-radius:20px;
  box-shadow:var(--shadow-soft);padding:18px 20px;
  transition:transform .35s var(--ease),box-shadow .35s var(--ease)}
.rev:hover{transform:translateY(-3px);box-shadow:var(--shadow-lift)}
.rev .top{display:flex;align-items:center;gap:12px;margin-bottom:12px}
.rev .ava{width:42px;height:42px;flex:0 0 42px;border-radius:50%;object-fit:cover;background:var(--green-soft)}
.rev .ava.placeholder{object-fit:cover}
.rev .who{font-weight:700;letter-spacing:-.02em;font-size:.98rem;line-height:1.3}
.rev .when{color:var(--muted);font-size:.8rem;line-height:1.35}
.rev .stars{display:flex;gap:2px;margin-left:auto;color:var(--gold)}
.rev .stars svg{width:14px;height:14px}
.rev .stars .off{color:var(--line)}
.rev p{font-size:.96rem;line-height:1.6}
.rev-more{margin-top:18px;display:inline-flex;align-items:center;gap:9px;color:var(--green);
  font-weight:600;font-size:.98rem;background:none;border:0;padding:0;cursor:pointer;
  transition:gap .25s var(--ease)}
.rev-more:hover{gap:14px;color:var(--green-dark)}
.rev-more svg{width:16px;height:16px}

.cta{background:var(--ink);color:#fff;border-radius:var(--radius-xl);padding:30px 26px 28px;
  margin-top:38px;text-align:center;box-shadow:0 26px 50px -26px rgba(7,26,19,.6)}
.cta h2{color:#fff}
.cta .lead{color:rgba(255,255,255,.76);margin-top:12px;font-size:1rem}
.cta .row{display:grid;gap:10px;margin-top:22px}
.cta .row .btn{width:100%}
.qr{margin-top:24px}
.qr .box{width:152px;height:152px;margin:0 auto;background:#fff;border-radius:18px;padding:10px}
.qr .box svg{width:100%;height:100%}
.qr .cap{margin-top:10px;color:rgba(255,255,255,.66);font-size:.82rem}

/* Lepiaca lišta. Len na mobile — na desktope tú istú dvojicu nesie hero. */
.dock{position:fixed;left:0;right:0;bottom:0;z-index:70;
  background:rgba(255,255,255,.92);backdrop-filter:blur(18px) saturate(160%);
  -webkit-backdrop-filter:blur(18px) saturate(160%);
  border-top:1px solid var(--line);box-shadow:0 -6px 26px -10px rgba(7,26,19,.28);
  padding:12px 20px calc(12px + env(safe-area-inset-bottom));display:flex;align-items:center;gap:10px}
.dock .btn-green{flex:1;padding:15px 18px}
.dock .msg{width:54px;height:54px;flex:0 0 54px;border-radius:50%;border:1px solid var(--line);
  background:#fff;display:grid;place-items:center;box-shadow:var(--shadow-soft);cursor:pointer;
  font-size:.62rem;font-weight:600;color:var(--muted);gap:1px;line-height:1}
.dock .msg svg{width:19px;height:19px;color:var(--fg)}
body{padding-bottom:92px}

@media (min-width:900px){
  body{padding-bottom:0}
  .dock{display:none}
  main{padding-bottom:0}
  .crumbs{margin:34px 0 26px}
  .hero{grid-template-columns:440px 1fr;gap:0 56px;padding-bottom:84px;align-items:start}
  .hero-photo{display:contents}
  .hero-shot{grid-column:1;grid-row:1 / span 2;height:440px;border-radius:32px;
    box-shadow:0 3px 6px rgba(7,26,19,.06),0 34px 60px -26px rgba(7,26,19,.34)}
  .hero-shot .foto{object-position:center 18%}
  .hero-shot.bez{height:440px;padding-top:0;align-items:center}
  .hero-shot .inic{width:168px;height:168px;font-size:3.6rem;border-width:5px}
  .hero-veil{display:none}
  .hero-cap{position:static;grid-column:2;grid-row:1;color:inherit;padding-top:6px}
  .hero-cap .eyebrow{color:var(--green)}
  .hero-cap .eyebrow::before{background:var(--grad)}
  .hero-cap h1{color:var(--fg);text-shadow:none;margin-bottom:14px}
  .hero-body{grid-column:2;grid-row:2}
  .meta{color:var(--muted);font-size:1.02rem;gap:12px}
  .meta .rate{color:var(--fg);font-weight:600}
  .meta .rate svg{width:19px;height:19px;color:var(--gold)}
  .meta .dot{width:4px;height:4px;background:var(--line)}
  .club-line{margin-top:12px;font-size:1rem}
  .verified{padding:8px 16px 8px 12px;font-size:.9rem;margin-top:20px}
  .stats{border-radius:24px;margin-top:26px}
  .stat{padding:24px 22px}
  .stat .num{font-size:2.2rem;line-height:1.15}
  .stat .lbl{margin-top:4px;font-size:.95rem;line-height:1.45}
  .actions{display:flex}
  .note{margin-top:18px;font-size:.92rem}
  .split{display:grid;grid-template-columns:1fr 396px;gap:56px;align-items:start;padding-bottom:96px}
  .sec{margin-top:0}
  .bio{font-size:1.06rem;margin-top:18px;max-width:34rem}
  .sub{font-size:.8rem;margin:36px 0 14px}
  .pill{padding:9px 17px;font-size:.95rem}
  .place{flex-direction:row;max-width:34rem}
  .place-map{width:168px;flex:0 0 168px;height:auto}
  .place-body{padding:22px 24px}
  .price{padding:28px 28px 26px;margin-top:0}
  .price .cap{font-size:.92rem;margin-bottom:20px}
  .prow{padding:13px 12px;margin:0 -12px;border-radius:14px;transition:background .25s}
  .prow:hover{background:var(--green-soft)}
  .prow .lab{font-size:1rem}
  .prow .sub2{font-size:.86rem}
  .prow .val{font-size:1.12rem}
  .prow .val small{font-size:.8rem}
  .band{padding:12px;margin:0 -12px;border-radius:14px;gap:13px;transition:background .25s}
  .band:hover{background:var(--green-soft)}
  .band .ico{width:36px;height:36px;flex:0 0 36px;border-radius:11px}
  .price .btn{margin-top:20px}
  .price .foot{font-size:.86rem}
  .revs{grid-template-columns:repeat(3,1fr);gap:22px;margin-top:34px}
  .rev{border-radius:var(--radius-lg);padding:24px 24px 22px}
  .rev .ava{width:46px;height:46px;flex:0 0 46px}
  .rev .who{font-size:1.02rem}
  .rev .when{font-size:.85rem}
  .rev .stars svg{width:15px;height:15px}
  .rev p{font-size:1rem}
  .rev-head{display:flex;align-items:flex-end;justify-content:space-between;gap:24px}
  .rev-head .stars svg{width:22px;height:22px}
  .rev-head .lead{max-width:22rem;text-align:right;margin-top:0}
  .cta{margin-top:96px;padding:52px 56px;display:grid;grid-template-columns:1fr auto;
    gap:56px;align-items:center;text-align:left;box-shadow:0 30px 60px -28px rgba(7,26,19,.6)}
  .cta h2{max-width:16ch}
  .cta .lead{margin-top:16px;max-width:38rem}
  .cta .row{display:flex;flex-wrap:wrap;gap:12px;margin-top:28px}
  .cta .row .btn{width:auto}
  .qr{margin-top:0}
  .qr .box{width:184px;height:184px;border-radius:20px;padding:12px;
    box-shadow:0 20px 40px -18px rgba(0,0,0,.6)}
  .qr .cap{margin-top:12px;font-size:.86rem}
}

/* ── Modál (počítač) a panel obchodu (telefón) ─────────────── */
.ov{position:fixed;inset:0;background:rgba(7,26,19,.5);backdrop-filter:blur(3px);
  display:none;align-items:center;justify-content:center;z-index:100;padding:20px}
.ov.on{display:flex}
.modal{position:relative;width:100%;max-width:520px;background:var(--card);border-radius:var(--radius-lg);
  padding:36px 24px 30px;text-align:center;box-shadow:0 40px 80px -24px rgba(7,26,19,.5);
  max-height:calc(100vh - 40px);overflow:auto}
.modal h3{font-size:1.4rem;margin-bottom:12px}
.modal .lead{font-size:1rem;margin-bottom:22px}
.modal .row{display:grid;gap:10px;justify-content:stretch}
.modal .qrs{margin:24px auto 0;width:152px;height:152px;background:#fff;border:1px solid var(--line);
  border-radius:16px;padding:10px}
.modal .qrs svg{width:100%;height:100%}
.modal .qcap{margin-top:10px;color:var(--muted);font-size:.86rem;word-break:break-all}
.x{position:absolute;top:14px;right:14px;width:38px;height:38px;border-radius:50%;border:1px solid var(--line);
  background:#fff;display:grid;place-items:center;cursor:pointer;transition:background .25s,color .25s}
.x:hover{background:var(--paper);color:var(--green)}
.x svg{width:17px;height:17px}
@media (min-width:640px){
  .modal{padding:40px 44px 36px}
  .modal h3{font-size:1.6rem}
  .modal .row{display:flex;gap:12px;justify-content:center}
}
.toast{position:fixed;left:50%;bottom:104px;transform:translate(-50%,14px);z-index:120;
  background:var(--ink);color:#fff;padding:13px 22px;border-radius:999px;font-size:.92rem;font-weight:500;
  display:flex;align-items:center;gap:10px;box-shadow:0 20px 40px -16px rgba(7,26,19,.7);
  opacity:0;pointer-events:none;transition:opacity .3s var(--ease),transform .3s var(--ease);
  max-width:calc(100vw - 32px)}
.toast.on{opacity:1;transform:translate(-50%,0)}
.toast svg{width:18px;height:18px;flex:0 0 18px;color:var(--lime)}
@media (min-width:900px){.toast{bottom:48px}}`;

// ═══════════════════════════════════════════════════════════════════════════
//  Stránka trénera — HTML
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Cenník pre HRÁČA — v cenách TRÉNERA, presne ako ich ukazuje appka v zozname
 * aj na profile. `pricing`/`hourly_rate` je od 340 priamo cena trénera, takže
 * sa neprepočítava nič: toľko mu hráč dá QR prevodom či v hotovosti. Poplatok
 * za platbu kartou sa dopočíta až pri rezervácii v appke a na cenníku stojí
 * len ako veta pod ním.
 *
 * Pásmo 4 je otvorené („štyria a viac"), takže sa jeho celok uvádza ako „od".
 */
function cennik(coach, sportyKodmi = sportyOf(coach)) {
  const cur = coach.currency === 'CZK' ? 'CZK' : 'EUR';
  const pricing = pricingZaSport(coach, sportyKodmi[0]);

  // Služba (fyzioterapia a pod.) predáva úkon, nie hodinu — cenník má vlastný
  // tvar, položky namiesto skupinových pásiem (pricing.ts:serviceItems).
  if (jeSluzba(sportyKodmi)) {
    const items = serviceItems(pricing);
    const riadky = items.map((it) => ({
      lab: it.name,
      sub: `${it.minutes} min`,
      val: suma(it.price, cur),
      small: '',
    }));
    const odCena = items.length ? Math.min(...items.map((it) => it.price)) : Number(coach.hourly_rate) || 0;
    return { cur, riadky, pasma: [], odCena, lacnejsiePasmo: false, vikendZaklad: false, sluzba: true };
  }

  const tiers = getTiers(pricing, coach.hourly_rate);
  const riadky = [];
  for (const t of tiers) {
    if (t.players === 1) {
      riadky.push({
        lab: 'Individuálny tréning',
        sub: 'len ty a tréner',
        val: suma(t.price, cur),
        small: '',
      });
    } else {
      const naOsobu = round2(t.price / t.players);
      const spolu = t.price;
      const otvorene = t.players === OPEN_TIER;
      riadky.push({
        lab: otvorene ? `Skupina ${OPEN_TIER}+` : `${t.players} hráči`,
        sub: 'cena za osobu',
        val: suma(naOsobu, cur),
        small: `${otvorene ? 'od ' : ''}${suma(spolu, cur)} spolu`,
      });
    }
  }

  // Pásma sa počítajú z INDIVIDUÁLNEJ sadzby trénera — presne ako
  // `CoachDetailScreen` v appke (`applyBandPct(soloRate, pct)`), bez poplatku,
  // ktorý sa do zobrazenej ceny nepočíta.
  const soloRate = groupRateFor(pricing, coach.hourly_rate, 1);
  const bands = timeBandsOf(pricing);
  const pasma = [];
  if (bands && soloRate > 0) {
    for (const b of bands.bands) {
      if (!b.pct) continue;   // nulové pásmo je základná cena, netreba ho písať
      pasma.push({
        key: b.key,
        nazov: PASMA[b.key] ?? PASMA.custom,
        cas: `${cas(b.start_min)}–${cas(b.end_min)}`,
        val: suma(applyBandPct(soloRate, b.pct), cur),
        zlava: b.pct < 0,
      });
    }
  }

  // „od X €" na karte aj v štatistike — najlacnejšia hodina pre jedného,
  // v sadzbe trénera. `data-cena` v zozname triedi podľa toho istého čísla,
  // aké je na karte vidieť.
  const min = minTierRate(pricing, coach.hourly_rate);
  const zaklad = groupRateFor(pricing, coach.hourly_rate, 1);
  const lacnejsiePasmo = min > 0 && min < zaklad;
  const odCena = lacnejsiePasmo ? min : zaklad;

  return { cur, riadky, pasma, odCena, lacnejsiePasmo, vikendZaklad: bands ? bands.weekend === 'base' : false, sluzba: false };
}

function kurtText(coach, cur, slovo = 'Kurt') {
  const mode = coach.court_fee_mode;
  if (mode === 'in_app') {
    const amt = Number(coach.court_fee_amount);
    if (amt > 0) return KURT.in_app(slovo, suma(amt, cur));
    return `${slovo} sa platí cez appku`;
  }
  if (mode === 'on_site') return KURT.on_site(slovo);
  return KURT.included(slovo);
}

function strankaTrenera(coach, ctx) {
  const cur = coach.currency === 'CZK' ? 'CZK' : 'EUR';
  const sportyKodmiSkoro = sportyOf(coach);
  const sluzba = jeSluzba(sportyKodmiSkoro);
  const c = cennik(coach, sportyKodmiSkoro);
  // Adresa, ktorú stránka NESIE: `/t/<slug>/` je to, čo GitHub Pages naozaj
  // servíruje, tak patrí do `canonical`, `og:url` aj do sitemapy.
  const url = `${WEB_ORIGIN}/t/${coach.slug}/`;
  // Adresa, ktorú stránka ROZDÁVA — do QR, do „Zdieľať" a pod QR kód. Je to
  // presne ten tvar, aký appka posiela z obrazovky Zdieľať profil
  // (`publicPageLink` v src/services/coachLink.ts), takže naskenovaný kód a
  // odkaz z appky sú ten istý reťazec. Bez lomky je aj QR o kúsok redšie.
  const zdielanyUrl = `${WEB_ORIGIN}/t/${coach.slug}`;
  const mestoSlug = slugify(coach.city_key || coach.city);
  const fotka = coach.fotoSubor ? `/t/${coach.slug}/${coach.fotoSubor}` : ZASTUPNA_FOTKA;
  const maFotku = !!coach.fotoSubor;
  const hodnotenia = Array.isArray(coach.reviews) ? coach.reviews : [];
  const pocetHodnoteni = Number(coach.review_count) || 0;
  const rating = Number(coach.avg_rating) || 0;
  const zameranie = (coach.specializations || []).map((s) => ZAMERANIE[s]).filter(Boolean);
  // „Koho učí“ ako jedna veta: „Začiatočníci, dospelí a závodní hráči“.
  // Služby (fyzioterapia, masáž) túto otázku nemajú.
  const kohoUci = jeSluzba(sportyOf(coach)) ? '' : spojSpojkou(zameranie.map((z, i) => (i === 0 ? z : z.charAt(0).toLocaleLowerCase('sk') + z.slice(1))));
  const jazyky = (coach.coaching_languages || []).map((l) => JAZYKY[l]).filter(Boolean);
  const sportyKodmi = sportyKodmiSkoro;
  const sportNazvy = sportyKodmi.map((k) => SPORT_NAZOV[k]);
  // Kto to poskytuje — „tréner“ pri športe, „fyzioterapeut“/„masér“/… pri službe;
  // pri kombinácii sa berie prvý kód (rovnaké poradie ako inde).
  const poskytovatel = SPORT_POSKYTOVATEL[sportyKodmi[0]] || 'tréner';
  const miestoSlovo = miestoSlovoPre(sportyKodmi);
  const kurt = sluzba ? '' : kurtText(coach, cur, miestoSlovo);
  const sportOznacenie = spojSpojkou(sportNazvy.map((n) => n.toLowerCase()));
  // Eyebrow a popisy: pri športe „Tréning tenisu“, pri službe stací názov
  // služby samotný — „Fyzioterapia“, nie „Tréning fyzioterapie“.
  const cinnost = sluzba
    ? spojSpojkou(sportNazvy)
    : `Tréning ${spojSpojkou(sportyKodmi.map((k) => SPORT_GENITIV[k]))}`;

  const title = `${coach.name} – ${sportOznacenie}, ${coach.city} | Matchball`;
  const popisCasti = [
    `${coach.name} — ${cinnost.toLowerCase()} v meste ${coach.city}.`,
    miestoTrenera(coach) ? `Kde: ${miestoAMesto(coach)}.` : '',
    kohoUci ? `Koho učí: ${kohoUci}.` : '',
    `Cena ${c.lacnejsiePasmo ? 'od ' : ''}${suma(c.odCena, cur).replace('\u00a0', ' ')}${sluzba ? '' : ' za hodinu'}.`,
    `${sluzba ? 'Objednanie' : 'Rezervácia'} a platba kartou v appke Matchball.`,
  ].filter(Boolean);
  const popis = popisCasti.join(' ').slice(0, 300);

  // JSON-LD. `AggregateRating` len keď sú hodnotenia — schéma ho bez `ratingCount`
  // odmieta a Google by stránku označil za chybnú.
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Person',
    name: coach.name,
    url,
    jobTitle: sluzba ? velkePismeno(poskytovatel) : `Tréner ${spojSpojkou(sportyKodmi.map((k) => SPORT_GENITIV[k]))}`,
    address: { '@type': 'PostalAddress', addressLocality: coach.city, addressCountry: cur === 'CZK' ? 'CZ' : 'SK' },
    ...(maFotku ? { image: `${WEB_ORIGIN}${fotka}` } : {}),
    ...(coach.bio ? { description: String(coach.bio).slice(0, 600) } : {}),
    ...(miestoTrenera(coach) ? { workLocation: { '@type': 'Place', name: miestoTrenera(coach) } } : {}),
    ...(jazyky.length ? { knowsLanguage: jazyky } : {}),
    ...(pocetHodnoteni > 0 && rating > 0 ? {
      aggregateRating: {
        '@type': 'AggregateRating',
        ratingValue: rating.toFixed(1),
        reviewCount: pocetHodnoteni,
        bestRating: '5',
        worstRating: '1',
      },
    } : {}),
  };

  const qrVelky = qrSvg(zdielanyUrl, { size: 164, label: `QR kód na profil: ${coach.name}` });
  const qrMaly = qrSvg(zdielanyUrl, { size: 132, label: `QR kód na profil: ${coach.name}` });

  const staty = [];
  if (Number(coach.completed_lessons) > 0) {
    staty.push({ num: String(coach.completed_lessons), lbl: sluzba ? 'odbavených klientov' : 'odtrénovaných tréningov' });
  }
  if (Number(coach.years_experience) > 0) {
    const r = Number(coach.years_experience);
    staty.push({ num: `${r} ${pocet(r, 'rok', 'roky', 'rokov')}`, lbl: 'praxe s klientmi' });
  }
  staty.push({
    num: `${c.lacnejsiePasmo ? 'od ' : ''}${suma(c.odCena, cur)}`,
    lbl: sluzba ? 'za úkon' : 'za hodinu tréningu',
  });

  const metaCasti = [];
  if (pocetHodnoteni > 0 && rating > 0) {
    metaCasti.push(`<span class="rate">${IKONA.hviezda}${hodnotenie(rating)}</span>`);
    metaCasti.push(`<span>${pocetHodnoteni} ${pocet(pocetHodnoteni, 'hodnotenie', 'hodnotenia', 'hodnotení')}</span>`);
  }
  if (Number(coach.completed_lessons) > 0) {
    // Fyzioterapeut ani masér nemá „tréningy“ — má klientov. Rovnaké slovo ako
    // v dlaždici nižšie, aby stránka o tom istom čísle nehovorila dvakrát inak.
    const n = Number(coach.completed_lessons);
    metaCasti.push(`<span>${coach.completed_lessons} ${sluzba
      ? pocet(n, 'klient', 'klienti', 'klientov')
      : pocet(n, 'tréning', 'tréningy', 'tréningov')}</span>`);
  }
  const meta = metaCasti.join('<span class="dot"></span>');

  const pracovnyCas = (Number.isFinite(coach.work_start_min) && Number.isFinite(coach.work_end_min)
    && coach.work_end_min > coach.work_start_min)
    ? `${cas(coach.work_start_min)}–${cas(coach.work_end_min)}`
    : '';

  return `<!doctype html>
<html lang="sk">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(popis)}">
<link rel="canonical" href="${url}">
${FAVICONY}
<meta property="og:type" content="profile">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${esc(coach.name)} – ${sportOznacenie}, ${esc(coach.city)}">
<meta property="og:description" content="${esc(popis)}">
<meta property="og:image" content="${coach.ogSubor ? `${WEB_ORIGIN}/t/${coach.slug}/${coach.ogSubor}` : (coach.fotoSubor ? `${WEB_ORIGIN}${fotka}` : OG_OBRAZOK)}">${coach.ogSubor ? `
<meta property="og:image:width" content="${OG_SIRKA}">
<meta property="og:image:height" content="${OG_VYSKA}">
<meta property="og:image:type" content="image/jpeg">` : ''}
<meta property="og:image:alt" content="${esc(coach.name)} — ${esc(sportOznacenie)}, ${esc(coach.city)}">
<meta property="og:locale" content="sk_SK">
<meta name="twitter:card" content="summary_large_image">
${PISMO}
<style>
${CSS_ZAKLAD}
${CSS_TRENER}
</style>
<script type="application/ld+json">${json(ld)}</script>
<script src="/m.js" defer></script>
</head>
<body>
<a class="skip" href="#obsah">Preskočiť na obsah</a>
${hlavicka('treneri')}

<main id="obsah" class="wrap">
  <nav class="crumbs" aria-label="Drobčeková navigácia">
    <a href="/treneri/">Tréneri</a>
    <span class="sep" aria-hidden="true">›</span>
    <a href="/treneri/${mestoSlug}/">${esc(coach.city)}</a>
    <span class="sep" aria-hidden="true">›</span>
    <span class="now">${esc(coach.name)}</span>
  </nav>

  <div class="hero">
    <div class="hero-photo">
      <div class="hero-shot${maFotku ? '' : ' bez'}">
        ${maFotku
    ? `<img class="foto" src="${fotka}" alt="${esc(coach.name)}, ${esc(velkePismeno(poskytovatel))} — ${esc(coach.city)}" width="600" height="600">`
    : `<span class="inic" aria-hidden="true">${esc(inicialy(coach.name))}</span>`}
        <div class="hero-veil"></div>
      </div>
      <div class="hero-cap">
        <p class="eyebrow">${esc(cinnost)} · ${esc(coach.city)}</p>
        <h1>${esc(coach.name)}</h1>
        ${meta ? `<div class="meta">${meta}</div>` : ''}
      </div>
    </div>

    <div class="hero-body">
      ${miestoTrenera(coach) ? `<div class="club-line">${IKONA.pin}${esc(miestoAMesto(coach))}</div>` : ''}
      ${kohoUci ? `<div class="teach-line"><span class="k">Koho učí</span><span class="v">${esc(kohoUci)}</span></div>` : ''}
      <div class="pills" style="margin-top:14px">${sportyKodmi.map((k) => sportPillHtml(k, 'pill pill-soft pill-sport')).join('')}</div>
      ${coach.verified ? `<div class="verified">${IKONA.fajka}Overený ${esc(poskytovatel)}</div>` : ''}
      <div class="stats n${staty.length}" style="--n:${staty.length}">
        ${staty.map((s) => `<div class="stat"><div class="num">${s.num}</div><div class="lbl">${s.lbl}</div></div>`).join('\n        ')}
      </div>
      <div class="actions">
        <button class="btn btn-green" type="button" data-otvor="rezervovat">${IKONA.kalendar}${sluzba ? 'Objednaj sa' : 'Rezervuj tréning'}</button>
        <button class="btn btn-light" type="button" data-otvor="sprava">${IKONA.sprava}Napíš správu</button>
        <button class="icon-btn" type="button" id="zdielat" title="Zdieľať profil" aria-label="Zdieľať profil">${IKONA.zdielat}</button>
      </div>
      <p class="note">${sluzba ? 'Objednávaš sa' : 'Rezervuješ'} v appke Matchball. Platíš až po tom, čo ${sluzba ? 'poskytovateľ' : 'tréner'} termín potvrdí.</p>
    </div>
  </div>

  <div class="split">
    <div>
      ${coach.bio ? `<div class="sec"><h2>O mne</h2><p class="bio">${esc(coach.bio)}</p></div>` : ''}
      ${jazyky.length ? `<p class="sub">Jazyky</p><div class="pills">${jazyky.map((j) => `<span class="pill">${esc(j)}</span>`).join('')}</div>` : ''}
      ${pracovnyCas ? `<p class="sub">${sluzba ? 'Kedy ordinujem' : 'Kedy trénujem'}</p><div class="pills"><span class="pill">${pracovnyCas}</span></div>` : ''}
      ${miestoTrenera(coach) ? `<p class="sub" id="miesto">${sluzba ? 'Kde ma nájdeš' : 'Kde trénujem'}</p>
      <div class="place">
        <div class="place-map"><div class="pinwrap">${IKONA.pin}</div></div>
        <div class="place-body">
          <div class="name">${esc(miestoTrenera(coach))}</div>
          <div class="addr">${esc(coach.city)}</div>
          ${kurt ? `<div class="tag">${IKONA.fajka}${esc(kurt)}</div>` : ''}
        </div>
      </div>` : ''}
    </div>

    <div class="sec">
      <div class="price">
        <h3>Cenník</h3>
        <p class="cap">${sluzba ? 'za úkon' : 'za hodinu'}</p>
        ${c.riadky.map((r) => `<div class="prow">
          <div><div class="lab">${esc(r.lab)}</div><div class="sub2">${esc(r.sub)}</div></div>
          <div class="val">${r.val}${r.small ? `<small>${r.small}</small>` : ''}</div>
        </div>`).join('\n        ')}
        <p class="foot" style="text-align:left">Toto sú ceny ${sluzba ? 'poskytovateľa' : 'trénera'}. Pri platbe kartou v appke sa k nim pripočíta poplatok brány (${PLATFORM_PCT * 100} % + ${suma(fixedFor(cur), cur)}), ktorý kryje záruku vrátenia peňazí aj storno pravidlá.</p>
        ${c.pasma.length ? `<hr>
        ${c.pasma.map((p) => `<div class="band">
          <span class="ico">${p.zlava ? IKONA.slnko : IKONA.mesiac}</span>
          <span><span class="t">${esc(p.nazov)}</span><br><span class="h">${p.cas}</span></span>
          <span class="v">od ${p.val}</span>
        </div>`).join('\n        ')}
        ${c.vikendZaklad ? '<p class="foot" style="text-align:left;margin-top:8px">Cez víkend platí základná cena.</p>' : ''}` : ''}
        ${kurt ? `<p class="foot">${esc(kurt)}</p>` : ''}
      </div>
    </div>
  </div>

  ${hodnotenia.length ? `<section class="sec" aria-labelledby="hodnotenia-nadpis">
    <div class="rev-head">
      <div>
        <div class="stars" aria-hidden="true">${hviezdy(rating)}</div>
        <h2 id="hodnotenia-nadpis">${hodnotenie(rating)} z 5 · ${pocetHodnoteni} ${pocet(pocetHodnoteni, 'hodnotenie', 'hodnotenia', 'hodnotení')}</h2>
      </div>
      <p class="lead">${sluzba ? 'Hodnotí len klient, ktorý si úkon naozaj vyskúšal.' : 'Hodnotí len hráč, ktorý tu naozaj odtrénoval.'}</p>
    </div>
    <div class="revs">
      ${hodnotenia.map((r) => `<article class="rev">
        <div class="top">
          <img class="ava${r.fotoSubor ? '' : ' placeholder'}" src="${r.fotoSubor ? `/t/${coach.slug}/${r.fotoSubor}` : ZASTUPNA_FOTKA}" alt="" width="160" height="160" loading="lazy">
          <div><div class="who">${esc(menoRecenzenta(r.name))}</div><div class="when">${esc(mesiacRok(r.created_at))}</div></div>
          <div class="stars" aria-label="${Number(r.rating) || 0} z 5">${hviezdy(Number(r.rating) || 0)}</div>
        </div>
        ${r.comment ? `<p>„${esc(r.comment)}“</p>` : ''}
      </article>`).join('\n      ')}
      ${pocetHodnoteni > hodnotenia.length ? `<div class="rev" style="background:transparent;border-style:dashed;box-shadow:none">
        <h3 style="margin-bottom:8px">Zvyšných ${pocetHodnoteni - hodnotenia.length} ${pocet(pocetHodnoteni - hodnotenia.length, 'hodnotenie', 'hodnotenia', 'hodnotení')}</h3>
        <p style="color:var(--muted)">Celé vlákna aj s odpoveďami ${sluzba ? 'poskytovateľa' : 'trénera'} nájdeš v appke.</p>
        <button class="rev-more" type="button" data-otvor="hodnotenia">Pozri si všetkých ${pocetHodnoteni} v appke${IKONA.sipka}</button>
      </div>` : ''}
    </div>
  </section>` : ''}

  <section class="cta">
    <div>
      <h2>${sluzba ? 'Objednaj sa v appke' : 'Rezervuj tréning v appke'}</h2>
      <p class="lead">Stiahni si Matchball, vyber termín a zaplať až po tom, čo ho ${sluzba ? 'poskytovateľ' : 'tréner'} potvrdí.</p>
      <div class="row">
        <a class="btn btn-lime" href="${ctx.appStore}">${IKONA.apple}Stiahnuť pre iPhone</a>
        <a class="btn btn-ghost" href="${ctx.playStore}">${IKONA.play}Stiahnuť pre Android</a>
      </div>
    </div>
    <div class="qr">
      <div class="box">${qrVelky}</div>
      <p class="cap">Naskenuj telefónom</p>
    </div>
  </section>
</main>

${PATICKA}

<div class="dock">
  <button class="btn btn-green" type="button" data-otvor="rezervovat">${IKONA.kalendar}${sluzba ? 'Objednaj sa' : 'Rezervuj tréning'}</button>
  <button class="msg" type="button" data-otvor="sprava" aria-label="Napíš správu">${IKONA.sprava}<span>Napíš</span></button>
</div>

<div class="ov" id="ov" role="dialog" aria-modal="true" aria-labelledby="ov-nadpis" aria-hidden="true">
  <div class="modal">
    <button class="x" type="button" id="ov-zavriet" aria-label="Zavrieť">${IKONA.zavriet}</button>
    <h3 id="ov-nadpis">Otvoriť v appke Matchball</h3>
    <p class="lead" id="ov-text">Naskenuj kód telefónom a profil sa otvorí v appke. Ak ju ešte nemáš, pôjdeš do obchodu.</p>
    <div class="row">
      <a class="btn btn-dark" href="${ctx.appStore}">${IKONA.apple}App Store</a>
      <a class="btn btn-light" href="${ctx.playStore}">${IKONA.play}Google Play</a>
    </div>
    <p class="lead" id="ov-mam" hidden style="margin:18px 0 0"><a class="rev-more" href="#" id="ov-mam-odkaz">Appku už mám — otvoriť${IKONA.sipka}</a></p>
    <div class="qrs" id="ov-qr">${qrMaly}</div>
    <p class="qcap" id="ov-qcap">matchballapp.com/t/${esc(coach.slug)}</p>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite">${IKONA.fajka}<span id="toast-text"></span></div>

<script>
${skriptTrenera(coach, zdielanyUrl)}
</script>
</body>
</html>
`;
}

/**
 * Správanie tlačidiel. Prevzaté z `i/index.html` (`otvorAppku`, detekcia
 * zariadenia): schéma `mecbal://` otvorí appku len tomu, kto ju má, a keď ju
 * nemá, Safari odpovie chybovým oknom. Preto sa nikdy nepresmerúva naslepo —
 * na telefóne sa skúsi schéma a po 1,5 s bez odchodu zo stránky sa ukáže panel
 * s obchodom, na počítači sa rovno otvorí QR.
 *
 * Písané ako obyčajný reťazec s `+`, nie ako šablóna — v šablóne by sa `${`
 * v skripte stránky pomiešalo so `${` generátora.
 */
function skriptTrenera(coach, zdielanyUrl) {
  const id = String(coach.id);
  const slug = String(coach.slug);
  return `(function(){
  'use strict';
  var ID = ${json(id)};
  var SLUG = ${json(slug)};
  var URL_STRANKY = ${json(zdielanyUrl)};
  var APP_STORE = ${json(APP_STORE)};
  var PLAY = ${json(PLAY_STORE)} + '&referrer=' + encodeURIComponent('coach=' + ID);

  var ua = navigator.userAgent || '';
  var jeAndroid = /Android/i.test(ua);
  // iPadOS 13+ sa hlási ako Macintosh; rozlíši ho len dotyková obrazovka.
  var jeIOS = /iPhone|iPad|iPod/i.test(ua)
    || (/Macintosh/i.test(ua) && typeof document.ontouchend !== 'undefined');
  var jeTelefon = jeAndroid || jeIOS;

  var ov = document.getElementById('ov');
  var ovText = document.getElementById('ov-text');
  var ovQr = document.getElementById('ov-qr');
  var ovQcap = document.getElementById('ov-qcap');
  var ovMam = document.getElementById('ov-mam');
  var ovMamOdkaz = document.getElementById('ov-mam-odkaz');
  var toast = document.getElementById('toast');
  var toastText = document.getElementById('toast-text');
  var casovacToastu = null;
  var poslednyCiel = null;

  function schema(co){
    var q = 'mecbal://coach?id=' + encodeURIComponent(ID) + '&slug=' + encodeURIComponent(SLUG);
    if (co === 'sprava') q += '&sprava';
    else if (co === 'hodnotenia') q += '&hodnotenia';
    else q += '&rezervovat';
    return q;
  }

  function ukazModal(sQr){
    ovQr.hidden = !sQr;
    ovQcap.hidden = !sQr;
    ovMam.hidden = sQr;
    ov.classList.add('on');
    ov.setAttribute('aria-hidden', 'false');
    document.getElementById('ov-zavriet').focus();
  }
  function zavriModal(){
    ov.classList.remove('on');
    ov.setAttribute('aria-hidden', 'true');
  }

  document.getElementById('ov-zavriet').addEventListener('click', zavriModal);
  ov.addEventListener('click', function(e){ if (e.target === ov) zavriModal(); });
  document.addEventListener('keydown', function(e){ if (e.key === 'Escape') zavriModal(); });

  ovMamOdkaz.addEventListener('click', function(e){
    e.preventDefault();
    if (poslednyCiel) window.location.href = poslednyCiel;
  });

  // Odkazy do obchodu podľa zariadenia. Na počítači ostávajú oba.
  if (jeTelefon) {
    var obchod = jeIOS ? APP_STORE : PLAY;
    [].forEach.call(ov.querySelectorAll('.row .btn'), function(a, i){
      a.hidden = jeIOS ? i !== 0 : i !== 1;
      if (!a.hidden) a.href = obchod;
    });
  }

  function otvorAppku(co){
    var ciel = schema(co);
    poslednyCiel = ciel;
    if (!jeTelefon) {
      ovText.textContent = 'Naskenuj kód telefónom a profil sa otvorí v appke. Ak ju ešte nemáš, pôjdeš do obchodu.';
      ukazModal(true);
      return;
    }
    var odisiel = false;
    function odchod(){ if (document.visibilityState === 'hidden') odisiel = true; }
    document.addEventListener('visibilitychange', odchod);
    window.setTimeout(function(){
      document.removeEventListener('visibilitychange', odchod);
      if (odisiel || document.visibilityState === 'hidden') return;
      ovText.textContent = 'Appku zatiaľ nemáš. Stiahni si ju a profil sa v nej otvorí hneď po inštalácii.';
      ukazModal(false);
    }, 1500);
    window.location.href = ciel;
  }

  [].forEach.call(document.querySelectorAll('[data-otvor]'), function(b){
    b.addEventListener('click', function(){ otvorAppku(b.getAttribute('data-otvor')); });
  });

  function ukazToast(text){
    toastText.textContent = text;
    toast.classList.add('on');
    if (casovacToastu) window.clearTimeout(casovacToastu);
    casovacToastu = window.setTimeout(function(){ toast.classList.remove('on'); }, 2400);
  }

  var zdielat = document.getElementById('zdielat');
  if (zdielat) {
    zdielat.addEventListener('click', function(){
      if (navigator.share) {
        navigator.share({ title: document.title, url: URL_STRANKY }).catch(function(){});
        return;
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(URL_STRANKY).then(function(){
          ukazToast('Odkaz skopírovaný');
        }, function(){ ukazToast(URL_STRANKY); });
        return;
      }
      ukazToast(URL_STRANKY);
    });
  }
})();`;
}

// ═══════════════════════════════════════════════════════════════════════════
//  Adresár trénerov — CSS a HTML
// ═══════════════════════════════════════════════════════════════════════════

const CSS_ZOZNAM = `.sec-head{padding:22px 0 26px;max-width:44rem}
.sec-head .lead{margin-top:14px}
/* ── Filter ─────────────────────────────────────────────────
   Dva riadky výberu (šport, mesto) a riadok nástrojov. Každý riadok má
   popis, aby bolo jasné, že je to VÝBER: predtým tu stál šedý štítok
   „Stolný tenis", ktorý vyzeral ako filter, ale nedal sa prepnúť (Martin,
   9. 10.: „filter nefunguje, stále tam mám len stolný tenis"). Riadok sa
   ukáže len vtedy, keď je z čoho vyberať — jediná možnosť nie je filter.
   Čipy sú odkazy na hotové podstránky, takže fungujú aj bez JavaScriptu. */
.filters{display:grid;gap:14px;padding:18px 18px 16px;background:var(--card);border:1px solid var(--line);
  border-radius:var(--radius-lg);box-shadow:var(--shadow-soft);margin-bottom:24px}
.frow{display:grid;gap:8px;min-width:0}
.flabel{font-size:.74rem;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
/* Na telefóne sa čipy nelámu do troch riadkov, ale posúvajú do strany. */
.fchips{display:flex;gap:8px;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch;
  margin:0 -18px;padding:2px 18px}
.fchips::-webkit-scrollbar{display:none}
.fpill{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:0 16px;border-radius:999px;
  background:#fff;border:1px solid var(--line);font-size:.94rem;font-weight:500;color:var(--fg);
  white-space:nowrap;cursor:pointer;flex:0 0 auto;
  transition:background .25s,border-color .25s,color .25s}
.fpill:hover{border-color:var(--green)}
.fpill svg{width:15px;height:15px;flex:0 0 15px}
.fpill .n{font-size:.82rem;font-weight:500;color:var(--muted);font-variant-numeric:tabular-nums}
.fpill[aria-current="true"],.fpill[aria-pressed="true"]{background:var(--ink);border-color:var(--ink);color:#fff;font-weight:600}
.fpill[aria-current="true"] .n{color:rgba(255,255,255,.7)}
.fpill[aria-pressed="true"]{background:var(--green-soft);border-color:transparent;color:var(--green-dark)}
.switch{width:30px;height:17px;border-radius:999px;background:var(--line);position:relative;flex:0 0 30px;
  transition:background .25s}
.switch::after{content:"";position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;
  background:#fff;transition:transform .25s var(--ease);box-shadow:0 1px 2px rgba(0,0,0,.2)}
.fpill[aria-pressed="true"] .switch{background:var(--green)}
.fpill[aria-pressed="true"] .switch::after{transform:translateX(13px)}
.ftools{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.frow+.ftools{padding-top:14px;border-top:1px solid var(--line)}
.sort-wrap{display:inline-flex;align-items:center;gap:6px;min-height:44px;padding:0 8px 0 16px;border-radius:999px;
  background:#fff;border:1px solid var(--line);font-size:.94rem;font-weight:500;margin-left:auto}
.sort-wrap select{font:inherit;border:0;background:transparent;min-height:42px;padding:8px 4px;border-radius:999px;
  cursor:pointer;color:var(--green-dark);font-weight:600}
/* Na telefóne sa prepínač a zoradenie musia zmestiť do jedného riadka. */
@media (max-width:520px){.sort-wrap .sl{display:none}.sort-wrap{padding-left:10px}}
.pocet-vysledkov{color:var(--muted);font-size:.94rem;margin-bottom:18px}

.pocet-vysledkov{font-variant-numeric:tabular-nums}
/* ── Karta trénera ──────────────────────────────────────────
   Fotka (alebo iniciály), šport, meno, miesto, cena. Popisné údaje sú text,
   nie štítky — štítok je len „Overený". Celá karta je jeden odkaz: nadpis
   má roztiahnutú klikaciu plochu, tlačidlo je jej viditeľný koniec. */
.grid-coaches{display:grid;grid-template-columns:repeat(auto-fill,minmax(272px,1fr));gap:20px;margin-bottom:44px}
.coach-card{position:relative;background:var(--card);border:1px solid var(--line);border-radius:var(--radius-lg);
  box-shadow:var(--shadow-soft);overflow:hidden;display:flex;flex-direction:column;
  transition:transform .35s var(--ease),box-shadow .35s var(--ease),border-color .25s}
.coach-card:hover{transform:translateY(-3px);box-shadow:var(--shadow-lift);border-color:rgba(21,128,61,.35)}
.coach-card:focus-within{border-color:var(--green)}
.coach-photo{position:relative;aspect-ratio:3/2;overflow:hidden;
  background:linear-gradient(135deg,var(--blue-soft),var(--green-soft));
  display:flex;align-items:center;justify-content:center}
.coach-photo .portret{width:100%;height:100%;object-fit:cover;object-position:center 22%;
  transition:transform .6s var(--ease)}
.coach-card:hover .portret{transform:scale(1.03)}
/* Bez fotky: iniciály v kruhu s prechodom značky, nie logo — logo by na
   každej druhej karte vyzeralo ako chýbajúci obrázok. */
.coach-photo .inic{width:96px;height:96px;border-radius:50%;display:grid;place-items:center;
  background:var(--grad);color:#fff;font-size:2rem;font-weight:700;letter-spacing:-.02em;
  border:4px solid rgba(255,255,255,.9);box-shadow:0 12px 28px -10px rgba(19,120,237,.45)}
.badge-verified{position:absolute;top:14px;left:14px;display:inline-flex;align-items:center;gap:6px;
  padding:6px 12px 6px 9px;border-radius:999px;background:var(--green);color:#fff;
  font-size:.78rem;font-weight:600;box-shadow:0 6px 16px -6px rgba(30,158,82,.6)}
.badge-verified svg{width:13px;height:13px;flex:0 0 13px}
.coach-body{padding:18px 22px 22px;display:flex;flex-direction:column;flex:1}
.coach-sport{font-size:.78rem;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:var(--green);
  line-height:1.45;margin-bottom:6px}
.coach-card h3 a::after{content:"";position:absolute;inset:0;z-index:1}
.coach-card h3 a:focus-visible{outline:none}
.coach-card:has(h3 a:focus-visible){outline:3px solid var(--focus);outline-offset:3px}
.coach-meta{margin-top:6px;color:var(--muted);font-size:.94rem;line-height:1.5}
.coach-meta b{color:var(--fg);font-weight:600}
.coach-meta .hv{color:var(--gold)}
.coach-zameranie{margin-top:4px;color:var(--muted);font-size:.88rem;line-height:1.5}
.coach-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;
  margin-top:auto;padding-top:16px}
.coach-body>.coach-foot{border-top:1px solid var(--line)}
.coach-body>:nth-last-child(2){margin-bottom:18px}
.coach-price b{font-size:1.24rem;font-weight:700;color:var(--green);letter-spacing:-.02em;white-space:nowrap;
  font-variant-numeric:tabular-nums}
.coach-price span{display:block;color:var(--muted);font-size:.82rem;margin-top:1px}
/* Tlačidlo je len viditeľný koniec odkazu z nadpisu — leží POD jeho
   roztiahnutou plochou, aby ťuknutie naň viedlo na profil. */
.coach-card:hover .coach-foot .btn{background:var(--green-dark)}
.tag{display:inline-flex;align-items:center;padding:6px 12px;border-radius:999px;
  background:var(--green-soft);color:var(--green-dark);font-size:.8rem;font-weight:500}
.prazdno{padding:0 0 44px;color:var(--muted)}

.cities-block{margin-bottom:64px}
.cities-block h2{font-size:.76rem;text-transform:uppercase;letter-spacing:.12em;color:var(--muted);
  font-weight:600;margin-bottom:16px;line-height:1.4}
.cities-pills{display:flex;flex-wrap:wrap;gap:10px}
.city-pill{display:inline-flex;align-items:center;gap:7px;min-height:44px;padding:0 18px;border-radius:999px;
  background:var(--card);border:1px solid var(--line);font-size:.95rem;font-weight:500;
  transition:border-color .25s,color .25s}
.city-pill:hover{border-color:rgba(30,158,82,.35);color:var(--green-dark)}
.city-pill span{color:var(--muted);font-weight:400}

/* Krížový odkaz medzi trénermi a skupinami. Nie je to reklama na inú stránku,
   ale druhá polovica tej istej otázky: kto hľadá partiu, potrebuje aj trénera
   a naopak. Preto stojí na konci zoznamu, nie nad ním. */
.krizom{display:flex;align-items:center;gap:14px;margin-bottom:44px;padding:20px 22px;
  background:var(--card);border:1px solid var(--line);border-radius:var(--radius-lg);
  box-shadow:var(--shadow-soft);transition:transform .35s var(--ease),box-shadow .35s var(--ease)}
.krizom:hover{transform:translateY(-2px);box-shadow:var(--shadow-lift)}
.krizom .txt{flex:1 1 auto}
.krizom .txt b{display:block;font-weight:600;font-size:1.05rem;letter-spacing:-.02em}
.krizom .txt span{color:var(--muted);font-size:.94rem}
.krizom .sip{flex:0 0 40px;width:40px;height:40px;border-radius:50%;display:flex;
  align-items:center;justify-content:center;background:var(--green-soft);color:var(--green-dark)}
.krizom .sip svg{width:18px;height:18px}

/* Ako to funguje — tri kroky pod zoznamom. Kto sem príde z vyhľadávača, appku
   nemá a nevie, čo sa stane po kliknutí na „Pozri si profil". Tri vety to
   povedia skôr, než sa spýta. Číslo je súčasťou karty, nie ozdoba pred ňou. */
.kroky{margin-bottom:64px}
.kroky h2{font-size:1.45rem;margin-bottom:18px}
.kroky ol{list-style:none;margin:0;padding:0;display:grid;gap:14px;counter-reset:krok}
.kroky li{background:var(--card);border:1px solid var(--line);border-radius:var(--radius-lg);
  box-shadow:var(--shadow-soft);padding:22px 24px 24px}
.kroky li::before{counter-increment:krok;content:counter(krok);
  display:flex;align-items:center;justify-content:center;width:34px;height:34px;
  border-radius:50%;background:var(--ink);color:#fff;
  font-weight:700;font-size:.95rem;margin-bottom:14px;font-variant-numeric:tabular-nums}
.kroky b{display:block;font-size:1.06rem;font-weight:600;letter-spacing:-.02em}
.kroky p{color:var(--muted);font-size:.94rem;margin-top:6px}

.cta-dark{background:var(--ink);color:#fff;border-radius:var(--radius-xl);
  padding:34px 26px;display:flex;flex-direction:column;gap:22px;
  margin-bottom:64px;position:relative;overflow:hidden}
/* Žiara značky: tyrkysovo-zelená vpravo hore, modrá vľavo dole — ten istý
   materiál ako úvod hlavnej stránky. */
.cta-dark::after{content:"";position:absolute;width:520px;height:520px;right:-200px;top:-230px;
  border-radius:50%;background:radial-gradient(circle,rgba(53,214,196,.22),rgba(81,224,65,.1) 40%,transparent 66%);pointer-events:none}
.cta-dark::before{content:"";position:absolute;width:420px;height:420px;left:-180px;bottom:-260px;
  border-radius:50%;background:radial-gradient(circle,rgba(19,120,237,.28),transparent 66%);pointer-events:none}
.cta-dark-text{max-width:34rem;position:relative}
.cta-dark-text h2{color:#fff;font-size:1.7rem}
.cta-dark-text .lead{color:rgba(255,255,255,.72);margin-top:12px}
.cta-dark-actions{display:grid;gap:10px;flex:0 0 auto;position:relative}
/* Druhá, tichšia veta pod výzvou — pre toho, kto na stránku prišiel s inou
   otázkou (tréner na zozname trénerov, peniaze na zozname partií). */
.cta-dark-note{color:rgba(255,255,255,.72);font-size:.92rem;margin-top:14px;position:relative}

@media (min-width:900px){
  .sec-head{padding:44px 0 40px}
  .sec-head .lead{margin-top:18px}
  .filters{padding:20px 24px;margin-bottom:32px;gap:16px}
  .frow{grid-template-columns:5.5rem 1fr;align-items:center;gap:12px}
  .fchips{flex-wrap:wrap;overflow:visible;margin:0;padding:0}
  .grid-coaches{grid-template-columns:repeat(3,1fr);gap:24px}
  .kroky{margin-bottom:80px}
  .kroky h2{font-size:1.7rem;margin-bottom:22px}
  .kroky ol{grid-template-columns:repeat(3,1fr);gap:20px}
  .cta-dark{flex-direction:row;align-items:center;justify-content:space-between;gap:40px;
    padding:64px 72px;margin-bottom:80px}
  .cta-dark-text h2{font-size:2.2rem}
  .cta-dark-actions{display:flex;gap:12px}
  .cities-block{margin-bottom:96px}
}`;

/** Tri kroky pod zoznamom: `kroky` sú trojice [nadpis, veta]. */
function akoToFunguje(kroky) {
  return `<section class="kroky">
    <h2>Ako to funguje</h2>
    <ol>
      ${kroky.map(([nadpis, veta]) => `<li><b>${esc(nadpis)}</b><p>${esc(veta)}</p></li>`).join('\n      ')}
    </ol>
  </section>`;
}

/** Odkaz z jedného zoznamu do druhého — jedna karta, jedna veta, šípka. */
function krizovyOdkaz(href, nadpis, popis) {
  return `<a class="krizom" href="${href}">
    <span class="txt"><b>${esc(nadpis)}</b><span>${esc(popis)}</span></span>
    <span class="sip" aria-hidden="true">${IKONA.sipka}</span>
  </a>`;
}

/** Iniciály do kruhu namiesto fotky: prvé písmená najviac dvoch slov mena. */
function inicialy(meno) {
  const slova = String(meno || '').trim().split(/\s+/).filter((w) => /^\p{L}/u.test(w) && !/\.$/.test(w) || /^\p{L}\.$/u.test(w));
  const pismena = (slova.length ? slova : [String(meno || '?')]).slice(0, 2).map((w) => [...w][0].toLocaleUpperCase('sk'));
  return pismena.join('');
}

function kartaTrenera(coach) {
  const cur = coach.currency === 'CZK' ? 'CZK' : 'EUR';
  const sportyKodmi = sportyOf(coach);
  const c = cennik(coach, sportyKodmi);
  const rating = Number(coach.avg_rating) || 0;
  const pocetH = Number(coach.review_count) || 0;
  const url = `/t/${coach.slug}/`;
  const maFotku = !!coach.fotoSubor;
  const tagy = (coach.specializations || []).map((s) => ZAMERANIE[s]).filter(Boolean).slice(0, 3);
  // Šport stojí na karte VŽDY: appka má 42 športov a „tréner" bez športu nič
  // nehovorí (kedysi sa tenis ako jediný šport nevypisoval). Je to text nad
  // menom, nie štítky — pri piatich športoch by z nich bola polovica karty.
  const sportyText = sportyKodmi.map((k) => SPORT_NAZOV[k]).filter(Boolean).join(' · ');

  const metaCasti = [];
  if (pocetH > 0 && rating > 0) metaCasti.push(`<span class="hv" aria-hidden="true">★</span> <b>${hodnotenie(rating)}</b> (${pocetH})`);
  // „NTC · Košice" — rovnaký tvar ako v appke (`miestoAMesto`).
  metaCasti.push(esc(miestoAMesto(coach)));

  // Triedenie a filter beží v prehliadači nad týmito atribútmi — bez servera
  // a bez toho, aby sa čokoľvek dopytovalo pri načítaní stránky.
  const data = [
    `data-overeny="${coach.verified ? '1' : '0'}"`,
    `data-hodnotenie="${rating.toFixed(2)}"`,
    `data-pocet="${pocetH}"`,
    `data-cena="${c.odCena.toFixed(2)}"`,
    `data-meno="${esc(coach.name)}"`,
  ].join(' ');

  return `<article class="coach-card" ${data}>
        <div class="coach-photo">
          ${maFotku
    ? `<img class="portret" src="${url}${coach.fotoSubor}" alt="" width="600" height="600" loading="lazy" decoding="async">`
    : `<span class="inic" aria-hidden="true">${esc(inicialy(coach.name))}</span>`}
          ${coach.verified ? `<span class="badge-verified">${IKONA.fajka}Overený ${SPORT_POSKYTOVATEL[sportyKodmi[0]] || 'tréner'}</span>` : ''}
        </div>
        <div class="coach-body">
          <p class="coach-sport">${esc(sportyText)}</p>
          <h3><a href="${url}">${esc(coach.name)}</a></h3>
          <p class="coach-meta">${metaCasti.join(' · ')}</p>
          ${tagy.length ? `<p class="coach-zameranie">${tagy.map((t) => esc(t)).join(' · ')}</p>` : ''}
          <div class="coach-foot">
            <div class="coach-price"><b>${c.lacnejsiePasmo ? 'od ' : ''}${suma(c.odCena, cur)}</b><span>${c.sluzba ? 'za úkon' : 'za hodinu'}</span></div>
            <span class="btn btn-green btn-sm" aria-hidden="true">Pozri profil</span>
          </div>
        </div>
      </article>`;
}

/**
 * Adresár — buď celý (`mesto === null`), alebo jedno mesto.
 *
 * `ostatneMesta` sú všetky mestá aj s počtami; na stránke mesta sa z nich to
 * aktuálne vynechá, aby odkaz neviedol sám na seba.
 */
function strankaZoznamu({ mesto, sport, coaches, ostatneMesta, sportyVScope, sportPocty, skupinyMesta }) {
  const jeMesto = !!mesto;
  const n = coaches.length;
  const sportSlug = sport ? SPORT_SLUG[sport] : null;
  const sportNazov = sport ? SPORT_NAZOV[sport] : null;
  const sportGenitiv = sport ? SPORT_GENITIV[sport] : null;
  // Predpona `/treneri/<sport>/…` sa drží aj pri odkazoch na iné mestá a pri
  // odchode z mesta — filter na šport sa tak neresetuje.
  const predpona = sportSlug ? `/treneri/${sportSlug}` : '/treneri';
  const url = jeMesto ? `${WEB_ORIGIN}${predpona}/${mesto.slug}/` : `${WEB_ORIGIN}${predpona}/`;
  const nadpis = sport
    ? (jeMesto ? `Tréneri ${sportGenitiv} — ${mesto.name}` : `Tréneri ${sportGenitiv}`)
    : (jeMesto ? `Tréneri — ${mesto.name}` : 'Tréneri');
  const title = sport
    ? (jeMesto ? `Tréneri ${sportGenitiv} ${mesto.name} | Matchball` : `Tréneri ${sportGenitiv} na Slovensku a v Česku | Matchball`)
    : (jeMesto ? `Tréneri ${mesto.name} | Matchball` : 'Tréneri na Slovensku a v Česku | Matchball');
  const popis = sport
    ? (jeMesto
      ? `${n} ${pocet(n, `tréner ${sportGenitiv}`, `tréneri ${sportGenitiv}`, `trénerov ${sportGenitiv}`)} v meste ${mesto.name}. Vyber si podľa hodnotenia a ceny, rezervuj termín v appke Matchball a plať kartou až po potvrdení.`
      : `Tréneri ${sportGenitiv}, ktorých si vieš rezervovať cez appku Matchball. Vyber si podľa mesta, hodnotenia a ceny — platíš kartou až po potvrdení termínu.`)
    : (jeMesto
      ? `${n} ${pocet(n, 'tréner', 'tréneri', 'trénerov')} v meste ${mesto.name}. Vyber si podľa hodnotenia a ceny, rezervuj termín v appke Matchball a plať kartou až po potvrdení.`
      : 'Tréneri, ktorých si vieš rezervovať cez appku Matchball. Vyber si podľa mesta, hodnotenia a ceny — platíš kartou až po potvrdení termínu.');

  // Veta pod nadpisom. Nie je to `popis`: ten je písaný pre výsledok vo
  // vyhľadávači (kľúčové slová, celá ponuka v jednej vete), kým tu už človek
  // na stránke stojí a potrebuje počuť svoju otázku a odpoveď na ňu.
  const koho = sport ? `trénera ${sportGenitiv}` : 'trénera';
  const uvod = n > 0
    ? (jeMesto
      ? `Hľadáš ${koho} v meste ${mesto.name}? Tu sú všetci, aj s cenníkom a hodnoteniami.`
      : `Hľadáš ${koho}? Vyber si mesto a pozri si cenník aj hodnotenia skôr, než niekomu napíšeš.`)
    : (jeMesto
      ? `V meste ${mesto.name} tu zatiaľ ${koho} nemáme. Pribúdajú — skús iné mesto nižšie.`
      : `Verejnú stránku tu zatiaľ ${koho} nemá. Prví pribúdajú, skús to o pár dní.`);

  const ld = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: nadpis,
    url,
    numberOfItems: n,
    itemListElement: coaches.map((c, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      url: `${WEB_ORIGIN}/t/${c.slug}/`,
      name: c.name,
    })),
  };

  const mestaPills = ostatneMesta
    .filter((m) => !jeMesto || m.slug !== mesto.slug)
    .map((m) => `<a class="city-pill" href="${predpona}/${m.slug}/">${esc(m.name)} <span>${m.count}</span></a>`)
    .join('\n        ');

  // ── Filter ──────────────────────────────────────────────────────────────
  // Čipy športov: len tie, čo majú v tomto rozsahu (meste alebo celkovo)
  // aspoň jedného trénera, každý s počtom. Riadok sa kreslí, keď je z čoho
  // vyberať (aspoň dva športy), alebo keď už na stránke športu stojíme —
  // vtedy musí byť cesta späť na „Všetky". Jediný šport bez výberu NIE JE
  // filter a nekreslí sa: šport je napísaný na karte trénera.
  const pocetSportu = (k) => (sportPocty && sportPocty.get(k)) || 0;
  const vsetciVRozsahu = (sportPocty && sportPocty.get('*')) || n;
  const cip = (href, text, pocetN, aktivny, ikona = '') =>
    `<a class="fpill" href="${href}"${aktivny ? ' aria-current="true"' : ''}>${ikona}${esc(text)}${pocetN ? ` <span class="n">${pocetN}</span>` : ''}</a>`;
  const riadokSportov = (sportyVScope.length >= 2 || sport)
    ? `<div class="frow">
      <span class="flabel" id="f-sport">Šport</span>
      <div class="fchips" role="group" aria-labelledby="f-sport">
        ${[
      cip(jeMesto ? `/treneri/${mesto.slug}/` : '/treneri/', 'Všetky', vsetciVRozsahu, !sport),
      ...sportyVScope.map((k) => cip(
        jeMesto ? `/treneri/${SPORT_SLUG[k]}/${mesto.slug}/` : `/treneri/${SPORT_SLUG[k]}/`,
        SPORT_NAZOV[k], pocetSportu(k), sport === k, ikonaPreSport(k))),
    ].join('\n        ')}
      </div>
    </div>`
    : '';
  // Čipy miest: mestá, kde v tomto rozsahu (šport alebo všetko) niekto je.
  // Rovnaké pravidlo — aspoň dve mestá, alebo už v meste stojíme.
  const vsetciVoVsetkychMestach = ostatneMesta.reduce((acc, m) => acc + m.count, 0);
  const riadokMiest = (ostatneMesta.length >= 2 || jeMesto)
    ? `<div class="frow">
      <span class="flabel" id="f-mesto">Mesto</span>
      <div class="fchips" role="group" aria-labelledby="f-mesto">
        ${[
      cip(`${predpona}/`, 'Všetky', vsetciVoVsetkychMestach, !jeMesto),
      ...ostatneMesta.map((m) => cip(`${predpona}/${m.slug}/`, m.name, m.count, jeMesto && m.slug === mesto.slug)),
    ].join('\n        ')}
      </div>
    </div>`
    : '';
  // Nástroje: prepínač „Len overení" má zmysel, len keď niečo skryje a niečo
  // nechá; zoradenie až od dvoch kariet.
  const overenych = coaches.filter((c) => c.verified).length;
  const maPrepinac = overenych > 0 && overenych < n;
  const maZoradenie = n >= 2;
  const riadokNastrojov = (maPrepinac || maZoradenie)
    ? `<div class="ftools">
      ${maPrepinac ? '<button class="fpill" type="button" id="len-overeni" aria-pressed="false"><span class="switch" aria-hidden="true"></span>Len overení</button>' : ''}
      ${maZoradenie ? `<label class="sort-wrap"><span class="sl">Zoradiť</span>
        <select id="zoradenie" aria-label="Zoradiť">
          <option value="odporucane">Odporúčané</option>
          <option value="hodnotenie">Podľa hodnotenia</option>
          <option value="cena">Od najlacnejších</option>
          <option value="meno">Podľa mena</option>
        </select>
      </label>` : ''}
    </div>`
    : '';
  const filter = (riadokSportov || riadokMiest || riadokNastrojov)
    ? `<div class="filters">
    ${[riadokSportov, riadokMiest, riadokNastrojov].filter(Boolean).join('\n    ')}
  </div>`
    : '';
  // Čo je práve vybrané, slovom — pod filtrom pri počte výsledkov.
  const vyber = [sportNazov, jeMesto ? mesto.name : null].filter(Boolean).join(' · ');

  // Drobčeky sú na každej stránke zoznamu, aj na tej najvyššej: kto prišiel
  // z vyhľadávača, má vidieť, kde na webe stojí, a mať cestu domov.
  const sep = '<span class="sep" aria-hidden="true">›</span>';
  const crumbCasti = ['<a href="/">Matchball</a>', sep];
  crumbCasti.push(sport || jeMesto ? '<a href="/treneri/">Tréneri</a>' : '<span class="now" aria-current="page">Tréneri</span>');
  if (sport) {
    crumbCasti.push(sep);
    crumbCasti.push(jeMesto
      ? `<a href="/treneri/${sportSlug}/">${esc(sportNazov)}</a>`
      : `<span class="now" aria-current="page">${esc(sportNazov)}</span>`);
  }
  if (jeMesto) {
    crumbCasti.push(sep);
    crumbCasti.push(`<span class="now" aria-current="page">${esc(mesto.name)}</span>`);
  }

  // Prázdny stav: zoznam bez trénerov povie prečo a ponúkne cestu ďalej.
  const prazdny = `<section class="empty">
    <h2>${sport || jeMesto ? 'V tomto výbere zatiaľ nikto nie je' : 'Prví tréneri práve pribúdajú'}</h2>
    <p>Verejnú stránku dostane tréner, ktorého sme schválili a ktorý má v profile fotku alebo pár viet o sebe. Trénuješ? Založ si profil v appke a buď tu medzi prvými.</p>
    <div class="row">
      ${sport || jeMesto ? '<a class="btn btn-dark" href="/treneri/">Všetci tréneri</a>' : ''}
      <a class="btn btn-green" href="/stiahnut/">Stiahnuť appku</a>
    </div>
  </section>`;

  return `<!doctype html>
<html lang="sk">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(popis)}">
<link rel="canonical" href="${url}">
${FAVICONY}
<meta property="og:type" content="website">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${esc(nadpis)} | Matchball">
<meta property="og:description" content="${esc(popis)}">
<meta property="og:image" content="${OG_OBRAZOK}">
<meta property="og:locale" content="sk_SK">
<meta name="twitter:card" content="summary_large_image">
${PISMO}
<style>
${CSS_ZAKLAD}
${CSS_ZOZNAM}
</style>
<script type="application/ld+json">${json(ld)}</script>
<script src="/m.js" defer></script>
</head>
<body>
<a class="skip" href="#obsah">Preskočiť na obsah</a>
${hlavicka('treneri')}

<main id="obsah" class="wrap">
  <nav class="crumbs" aria-label="Drobčeková navigácia">
    ${crumbCasti.join('\n    ')}
  </nav>
  <header class="sec-head">
    <p class="eyebrow">Tréneri</p>
    <h1>${esc(nadpis)}</h1>
    <p class="lead">${esc(uvod)}</p>
  </header>

  ${n > 0 ? `${filter}

  <p class="pocet-vysledkov"><span id="pocet-vysledkov">${n} ${pocet(n, 'tréner', 'tréneri', 'trénerov')}</span>${vyber ? ` · ${esc(vyber)}` : ''}</p>

  <div class="grid-coaches" id="mriezka">
      ${coaches.map(kartaTrenera).join('\n      ')}
  </div>
  <p class="prazdno" id="ziadne" hidden>V tomto výbere nikto nie je. Skús vypnúť „Len overení“.</p>`
    : prazdny}

  ${n > 0 ? akoToFunguje([
    ['Vyber si trénera', 'Pozri si šport, mesto, cenník aj hodnotenia. Všetko vidíš hneď tu, bez appky.'],
    ['Pošli žiadosť o termín', 'V appke vyberieš deň, čas a počet hráčov. Trvá to minútu.'],
    ['Tréner potvrdí', 'Dozvieš sa to hneď. Platíš kartou, QR kódom alebo v hotovosti.'],
  ]) : ''}

  ${mestaPills && !riadokMiest ? `<section class="cities-block">
    <h2>Mestá</h2>
    <div class="cities-pills">
        ${mestaPills}
    </div>
  </section>` : ''}

  ${krizovyOdkaz(
    jeMesto && skupinyMesta?.has(mesto.slug) ? `/skupiny/${mesto.slug}/` : '/skupiny/',
    jeMesto ? `Hľadáš partiu? Pozri si partie v meste ${mesto.name}` : 'Hľadáš partiu, nie trénera?',
    'Partie hrávajú pravidelne a berú nových hráčov.',
  )}

  <section class="cta-dark">
    <div class="cta-dark-text">
      <h2>Rezervuj si tréning.</h2>
      <p class="lead">Stiahni si Matchball, vyber termín a zaplať až po tom, čo ho tréner potvrdí.</p>
      <p class="cta-dark-note">Trénuješ? Založ si v appke profil a pridaj fotku alebo pár viet o sebe. Po schválení ti verejná stránka vznikne sama.</p>
    </div>
    <div class="cta-dark-actions">
      <a class="btn btn-lime" href="${APP_STORE}">${IKONA.apple}Stiahnuť pre iPhone</a>
      <a class="btn btn-ghost" href="${PLAY_STORE}">${IKONA.play}Stiahnuť pre Android</a>
    </div>
  </section>
</main>

${PATICKA}
${n > 0 ? `<script>\n${SKRIPT_ZOZNAMU}\n</script>` : ''}
</body>
</html>
`;
}

/**
 * Filter a zoradenie bez servera. Karty sú už v HTML (kvôli indexovaniu),
 * skript len mení ich poradie a viditeľnosť podľa `data-` atribútov.
 *
 * „Odporúčané“ je pôvodné poradie z generátora (overení, hodnotenie, počet,
 * meno) — drží sa v `data-poradie`, aby sa dalo vrátiť po inom zoradení.
 */
const SKRIPT_ZOZNAMU = `(function(){
  'use strict';
  var mriezka = document.getElementById('mriezka');
  if (!mriezka) return;
  var karty = [].slice.call(mriezka.children);
  var prepinac = document.getElementById('len-overeni');
  var vyber = document.getElementById('zoradenie');
  var pocetEl = document.getElementById('pocet-vysledkov');
  var ziadneEl = document.getElementById('ziadne');

  karty.forEach(function(k, i){ k.dataset.poradie = String(i); });

  function num(k, kluc){ return parseFloat(k.dataset[kluc]) || 0; }

  var poradia = {
    odporucane: function(a, b){ return num(a,'poradie') - num(b,'poradie'); },
    hodnotenie: function(a, b){
      return (num(b,'hodnotenie') - num(a,'hodnotenie'))
        || (num(b,'pocet') - num(a,'pocet'))
        || a.dataset.meno.localeCompare(b.dataset.meno, 'sk');
    },
    cena: function(a, b){
      return (num(a,'cena') - num(b,'cena'))
        || a.dataset.meno.localeCompare(b.dataset.meno, 'sk');
    },
    meno: function(a, b){ return a.dataset.meno.localeCompare(b.dataset.meno, 'sk'); }
  };

  function sklonuj(n){
    if (n === 1) return '1 tréner';
    if (n >= 2 && n <= 4) return n + ' tréneri';
    return n + ' trénerov';
  }

  function prekresli(){
    var lenOvereni = !!prepinac && prepinac.getAttribute('aria-pressed') === 'true';
    var vidno = 0;
    karty.forEach(function(k){
      var ok = !lenOvereni || k.dataset.overeny === '1';
      k.hidden = !ok;
      if (ok) vidno++;
    });
    var zoradene = karty.slice().sort((vyber && poradia[vyber.value]) || poradia.odporucane);
    zoradene.forEach(function(k){ mriezka.appendChild(k); });
    pocetEl.textContent = sklonuj(vidno);
    ziadneEl.hidden = vidno > 0;
  }

  // Prepínač aj zoradenie sú na stránke len vtedy, keď majú čo robiť.
  if (prepinac) prepinac.addEventListener('click', function(){
    prepinac.setAttribute('aria-pressed', prepinac.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
    prekresli();
  });
  if (vyber) vyber.addEventListener('change', prekresli);
})();`;

// ═══════════════════════════════════════════════════════════════════════════
//  Skupiny — CSS a HTML
//
//  Zoznam sparingových skupín podľa miest. Skupina NEMÁ vlastnú stránku:
//  RPC (349) o nej vydáva len upútavku a bez fotky, pravidiel a členov by
//  samostatná stránka nemala čím byť. Kto sa chce pridať, potrebuje appku —
//  a tam ho pošle spoločná výzva dole na stránke.
// ═══════════════════════════════════════════════════════════════════════════

const CSS_SKUPINY = `.city-groups{margin-bottom:44px}
.city-groups h2{display:flex;align-items:baseline;flex-wrap:wrap;gap:10px;font-size:1.45rem;
  margin-bottom:18px}
.city-groups h2 span{font-size:.92rem;font-weight:500;color:var(--muted);letter-spacing:0}
.grid-groups{display:grid;grid-template-columns:repeat(auto-fill,minmax(272px,1fr));gap:20px}
.grid-groups.solo{margin-bottom:44px}
.group-card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius-lg);
  box-shadow:var(--shadow-soft);padding:20px 22px 22px;display:flex;flex-direction:column;
  transition:transform .35s var(--ease),box-shadow .35s var(--ease)}
.group-card:hover{transform:translateY(-3px);box-shadow:var(--shadow-lift)}
.group-sport{font-size:.78rem;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:var(--green);
  line-height:1.45;margin-bottom:12px}
.city-groups[hidden]{display:none}
.group-head{display:flex;align-items:center;gap:14px}
.group-head h3{overflow-wrap:anywhere}
.group-avatar{width:58px;height:58px;flex:0 0 58px;border-radius:50%;object-fit:cover;
  background:var(--green-soft);border:2px solid #fff;box-shadow:0 8px 20px -10px rgba(7,26,19,.4)}
.group-avatar.znak{object-fit:cover}
.group-when{margin-top:5px;color:var(--muted);font-size:.9rem}
.group-desc{margin-top:13px;color:var(--muted);font-size:.94rem;line-height:1.5}
.group-org{display:flex;align-items:center;gap:8px;margin-top:15px;color:var(--muted);font-size:.88rem}
.group-org img{width:24px;height:24px;flex:0 0 24px;border-radius:50%;object-fit:cover}
.group-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;
  margin-top:auto;padding-top:16px;border-top:1px solid var(--line)}
.group-card>:nth-last-child(2){margin-bottom:18px}
.group-spots b{font-size:1.2rem;font-weight:700;color:var(--green);letter-spacing:-.02em;
  white-space:nowrap;font-variant-numeric:tabular-nums}
.group-spots span{display:block;color:var(--muted);font-size:.82rem;margin-top:1px}

@media (min-width:900px){
  .city-groups{margin-bottom:64px}
  .city-groups h2{font-size:1.7rem;margin-bottom:22px}
  .grid-groups{grid-template-columns:repeat(3,1fr);gap:24px}
  .grid-groups.solo{margin-bottom:64px}
}`;

// Kde sa hrá (416, pravidlo prepísané 417). Miesto partie, ak ho má; inak miesto
// najbližšieho termínu; inak nič. Presne to isté pravidlo má appka
// (`utils/groupPlace.ts`), aby karta na webe a karta v Hľadať nemohli povedať dve
// rôzne veci.
//
// Prepínač „Miesto sa mení" (416) zanikol 21. 9. 2026 a s ním aj text „Mení sa ·
// najbližšie…": kto stojí pred rozhodnutím „pridám sa?", potrebuje vedieť KDE, nie
// akým pravidlom to vyšlo. Výnimka na jednom termíne partiu nepresťahuje — miesto
// termínu hovorí len za partiu, ktorá svoje nemá.
//
// Mapu web nekreslí a súradnice zámerne nedostáva (371), takže tu je len riadok
// karty — jedna veta o mieste, nič viac.
function miestoText(g) {
  const hala = (g.venue || '').trim();
  if (hala) return hala;
  return (g.next_venue || '').trim() || null;
}

function kartaSkupiny(g) {
  // Fotka partie má prednosť pred maskotom (346, na web 407); bez nej maskot
  // partie, bez maskota postavička organizátora — presne ako v appke.
  const foto = g.fotoSubor ? `/skupiny/foto/${g.fotoSubor}` : null;
  const maskot = avatarSubor(g.avatar_id) || avatarSubor(g.organizer_avatar);
  // Organizátor: jeho fotka, keď ju v appke preferuje (299, na web 408),
  // inak jeho maskot — to isté pravidlo, akým sa kreslí v appke.
  const organizator = (g.orgFotoSubor ? `/skupiny/foto/${g.orgFotoSubor}` : null)
    || avatarSubor(g.organizer_avatar);
  const kedy = kedyText(g.recurrence);
  const miesto = [miestoText(g), kedy].filter(Boolean).map((s) => esc(s)).join(' · ');
  // Počet ČLENOV, nie „1 z 8 miest": do skupiny sa pridá, kto chce, kapacita
  // platí až na jednotlivý termín (Martin, 9. 9.). Kapacita termínu je
  // v podtitulku, aby bolo jasné, koľkí sa na jedno stretnutie zmestia.
  const clenov = Number(g.members_count) || 0;
  const miest = Number(g.capacity) || 0;
  const clenovSlovo = clenov === 1 ? 'člen' : (clenov >= 2 && clenov <= 4 ? 'členovia' : 'členov');

  return `<article class="group-card" data-sport="${esc(g.sport)}">
        <p class="group-sport">${esc(SPORT_NAZOV[g.sport] || '')} · ${esc(urovenText(g.level_min, g.level_max))}</p>
        <div class="group-head">
          ${foto
    ? `<img class="group-avatar" src="${foto}" alt="" width="224" height="224" loading="lazy">`
    : maskot
      ? `<img class="group-avatar" src="${maskot}" alt="" width="224" height="224" loading="lazy">`
      : `<img class="group-avatar znak" src="${ZASTUPNA_FOTKA}" alt="" width="512" height="512" loading="lazy">`}
          <div>
            <h3>${esc(g.name)}</h3>
            ${miesto ? `<p class="group-when">${miesto}</p>` : ''}
          </div>
        </div>
        ${g.description ? `<p class="group-desc">${esc(g.description)}</p>` : ''}
        ${g.organizer_first_name ? `<p class="group-org">${organizator
    ? `<img src="${organizator}" alt="" width="224" height="224" loading="lazy">` : ''}Organizuje ${esc(g.organizer_first_name)}</p>` : ''}
        <div class="group-foot">
          <div class="group-spots"><b>${clenov} ${clenovSlovo}</b><span>${miest > 0 ? `na termín ${miest} miest` : 'pridá sa, kto chce'}</span></div>
          <a class="btn btn-green btn-sm" href="#pridat-sa">Pridať sa</a>
        </div>
      </article>`;
}

/**
 * Zoznam skupín — buď celý (`mesto === null`), alebo jedno mesto.
 *
 * `mestaPodla` je zoznam miest so skupinami (na celej stránke sa z neho
 * skladajú sekcie, na stránke mesta slúži už len na dlaždice „Ďalšie mestá").
 * `maTrenerov` hovorí, či pre toto mesto existuje `treneri/<mesto>/` — bez
 * toho by krížový odkaz viedol na 404.
 */
function strankaSkupin({ mesto, mestaPodla, maTrenerov }) {
  const jeMesto = !!mesto;
  const skupiny = jeMesto
    ? (mestaPodla.find((m) => m.slug === mesto.slug)?.skupiny ?? [])
    : mestaPodla.flatMap((m) => m.skupiny);
  const n = skupiny.length;
  const url = jeMesto ? `${WEB_ORIGIN}/skupiny/${mesto.slug}/` : `${WEB_ORIGIN}/skupiny/`;
  // Nadpis hovorí to isté slovo ako appka, hlavička aj pätička: partia.
  // `title` a `description` nižšie držia aj „sparingové skupiny" — to je
  // to, čo ľudia píšu do vyhľadávača, a stránka o ten nález prísť nemá.
  const nadpis = jeMesto ? `Partie — ${mesto.name}` : 'Partie';
  const title = jeMesto
    ? `Sparingové skupiny ${mesto.name} | Matchball`
    : 'Sparingové skupiny na Slovensku a v Česku | Matchball';
  const popis = n > 0
    ? (jeMesto
      ? `${pocetSkupin(n)} v meste ${mesto.name}, ${n === 1
        ? 'ktorá hráva pravidelne a berie nových hráčov'
        : 'ktoré hrávajú pravidelne a berú nových hráčov'}. Pozri si deň, čas a úroveň — pridáš sa v appke Matchball.`
      : 'Sparingové skupiny podľa miest: partie, ktoré hrávajú pravidelne a hľadajú ďalších hráčov. Pozri si deň, čas a úroveň — pridáš sa v appke Matchball.')
    : (jeMesto
      ? `V meste ${mesto.name} zatiaľ žiadna verejná skupina nie je. Prvé skupiny vznikajú v appke Matchball.`
      : 'Sparingové skupiny sú partie, ktoré hrávajú pravidelne a berú nových hráčov. Prvé skupiny vznikajú v appke Matchball.');

  // Ako pri trénerov: `popis` patrí vyhľadávaču (aj slovom „sparingové
  // skupiny", ktoré ľudia hľadajú), `uvod` človeku, ktorý už na stránke stojí.
  const uvod = n > 0
    ? (jeMesto
      ? `Hľadáš partiu v meste ${mesto.name}? Tieto hrávajú pravidelne a berú nových. Deň, čas aj úroveň vidíš vopred.`
      : 'Hľadáš partiu na šport? Tieto hrávajú pravidelne a berú nových hráčov. Vyber si mesto a pozri sa, kedy hrajú.')
    : (jeMesto
      ? `V meste ${mesto.name} zatiaľ partiu nemáme. Založ svoju v appke a nechaj ju nájsť ďalších hráčov.`
      : 'Partie tu zatiaľ len vznikajú. Založ svoju v appke a nechaj ju nájsť ďalších hráčov.');

  // Skupina nemá vlastnú adresu, takže položkou zoznamu je jej najbližší
  // termín — `SportsEvent` je jediný typ, ktorý o dni, mieste a kapacite vie
  // povedať pravdu. Bez termínu je to `SportsTeam` (nižšie). `url` ukazuje na
  // zoznam mesta, kde skupina naozaj stojí.
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: nadpis,
    url,
    numberOfItems: n,
    itemListElement: skupiny.map((g, i) => {
      const ev = {
        '@type': 'SportsEvent',
        name: g.name,
        url: `${WEB_ORIGIN}/skupiny/${g.mestoSlug}/`,
        eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
        location: {
          '@type': 'Place',
          // Meno miesta najbližšieho termínu, keď ho partia má vlastné (416):
          // `SportsEvent` je JEDEN termín, nie partia, takže mu patrí miesto
          // toho termínu. Bez neho ostáva hala partie a nakoniec mesto.
          name: g.next_venue || g.venue || g.city,
          address: { '@type': 'PostalAddress', addressLocality: g.city },
        },
      };
      if (g.organizer_first_name) ev.organizer = { '@type': 'Person', name: g.organizer_first_name };
      // Udalosť bez dátumu Google odmieta („Chýbajúce pole startDate“, Search
      // Console 20. 10. 2026). Partia bez naplánovaného termínu preto nie je
      // `SportsEvent`, ale `SportsTeam` — tím, ktorý hrá, len zatiaľ nevie kedy.
      if (!g.next_starts_at) {
        const tim = { '@type': 'SportsTeam', name: g.name, url: ev.url, location: ev.location };
        if (SPORT_NAZOV[g.sport]) tim.sport = SPORT_NAZOV[g.sport];
        if (ev.organizer) tim.founder = ev.organizer;
        return { '@type': 'ListItem', position: i + 1, item: tim };
      }
      ev.startDate = g.next_starts_at;
      // Koniec z dĺžky pravidelného termínu (recurrence start/end v minútach),
      // keď ju partia má — Google ho odporúča.
      const r = g.recurrence;
      const dlzka = r && Number.isFinite(Number(r.end_min)) && Number.isFinite(Number(r.start_min))
        ? Number(r.end_min) - Number(r.start_min) : 0;
      const zaciatok = Date.parse(g.next_starts_at);
      if (dlzka > 0 && Number.isFinite(zaciatok)) ev.endDate = new Date(zaciatok + dlzka * 60_000).toISOString();
      ev.eventStatus = 'https://schema.org/EventScheduled';
      if (SPORT_NAZOV[g.sport]) ev.sport = SPORT_NAZOV[g.sport];
      if (Number(g.capacity) > 0) ev.maximumAttendeeCapacity = Number(g.capacity);
      return { '@type': 'ListItem', position: i + 1, item: ev };
    }),
  };

  // Len na stránke mesta. Na celom zozname stoja tie isté mestá o kus vyššie
  // ako nadpisy sekcií a dlaždice pod nimi by boli to isté dvakrát.
  const mestaPills = jeMesto
    ? mestaPodla
      .filter((m) => m.slug !== mesto.slug)
      .map((m) => `<a class="city-pill" href="/skupiny/${m.slug}/">${esc(m.name)} <span>${m.skupiny.length}</span></a>`)
      .join('\n        ')
    : '';

  // Filter športu — až keď je z čoho vyberať (aspoň dva športy v rozsahu).
  // Partia nemá vlastnú stránku ani podstránku športu, takže tu filter beží
  // v prehliadači nad \`data-sport\`: čipy sú tlačidlá, nie odkazy.
  const sportyTu = SPORT_ORDER.filter((k) => skupiny.some((g) => g.sport === k));
  const filter = sportyTu.length >= 2
    ? `<div class="filters">
    <div class="frow">
      <span class="flabel" id="f-sport">Šport</span>
      <div class="fchips" role="group" aria-labelledby="f-sport" id="filter-sport">
        <button class="fpill" type="button" data-sport="" aria-current="true">Všetky <span class="n">${n}</span></button>
        ${sportyTu.map((k) => `<button class="fpill" type="button" data-sport="${k}">${ikonaPreSport(k)}${esc(SPORT_NAZOV[k])} <span class="n">${skupiny.filter((g) => g.sport === k).length}</span></button>`).join('\n        ')}
      </div>
    </div>
  </div>`
    : '';

  const prazdny = `<section class="empty">
    <h2>${jeMesto ? `V meste ${esc(mesto.name)} zatiaľ partia nie je` : 'Prvé partie práve vznikajú'}</h2>
    <p>Partiu si založíš v appke za minútu: názov, šport, kedy hrávate. Pozveš, s kým hrávaš, a ďalší si ťa nájdu sami.</p>
    <div class="row">
      ${jeMesto ? '<a class="btn btn-dark" href="/skupiny/">Všetky partie</a>' : ''}
      <a class="btn btn-green" href="/stiahnut/">Stiahnuť appku</a>
    </div>
  </section>`;

  const sekcie = jeMesto
    ? `<div class="grid-groups solo">
      ${skupiny.map(kartaSkupiny).join('\n      ')}
  </div>`
    : mestaPodla.map((m) => `<section class="city-groups">
    <h2>${esc(m.name)} <span>${pocetSkupin(m.skupiny.length)}</span></h2>
    <div class="grid-groups">
      ${m.skupiny.map(kartaSkupiny).join('\n      ')}
    </div>
  </section>`).join('\n\n  ');

  return `<!doctype html>
<html lang="sk">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(popis)}">
<link rel="canonical" href="${url}">
${FAVICONY}
<meta property="og:type" content="website">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${esc(nadpis)} | Matchball">
<meta property="og:description" content="${esc(popis)}">
<meta property="og:image" content="${OG_OBRAZOK}">
<meta property="og:locale" content="sk_SK">
<meta name="twitter:card" content="summary_large_image">
${PISMO}
<style>
${CSS_ZAKLAD}
${CSS_ZOZNAM}
${CSS_SKUPINY}
</style>
<script type="application/ld+json">${json(ld)}</script>
<script src="/m.js" defer></script>
</head>
<body>
<a class="skip" href="#obsah">Preskočiť na obsah</a>
${hlavicka('skupiny')}

<main id="obsah" class="wrap">
  <nav class="crumbs" aria-label="Drobčeková navigácia">
    <a href="/">Matchball</a>
    <span class="sep" aria-hidden="true">›</span>
    ${jeMesto ? `<a href="/skupiny/">Partie</a>
    <span class="sep" aria-hidden="true">›</span>
    <span class="now" aria-current="page">${esc(mesto.name)}</span>` : '<span class="now" aria-current="page">Partie</span>'}
  </nav>
  <header class="sec-head">
    <p class="eyebrow">Partie</p>
    <h1>${esc(nadpis)}</h1>
    <p class="lead">${esc(uvod)}</p>
  </header>

  ${n > 0 ? `${filter}
  ${sekcie}` : prazdny}

  ${n > 0 ? akoToFunguje([
    ['Nájdi partiu', 'Pozri si deň, čas a úroveň. Hraj tam, kde ti to sadne.'],
    ['Požiadaj o členstvo', 'Organizátor žiadosť prijme a si v partii aj v jej chate.'],
    ['Hrajte', 'Kurt zaplatí jeden, ostatní mu pošlú svoje podiely cez QR ešte v šatni.'],
  ]) : ''}

  ${mestaPills ? `<section class="cities-block">
    <h2>Ďalšie mestá</h2>
    <div class="cities-pills">
        ${mestaPills}
    </div>
  </section>` : ''}

  ${krizovyOdkaz(
    jeMesto && maTrenerov ? `/treneri/${mesto.slug}/` : '/treneri/',
    jeMesto ? `Chceš sa zlepšiť? Pozri si trénerov v meste ${mesto.name}` : 'Chceš sa zlepšiť?',
    'Tréner ti ukáže, čo v hre opraviť. Termín si rezervuješ v appke.',
  )}

  <section class="cta-dark" id="pridat-sa">
    <div class="cta-dark-text">
      <h2>${n > 0 ? 'Pridaj sa k partii.' : 'Založ prvú partiu.'}</h2>
      <p class="lead">${n > 0
    ? 'Otvor v appke Hľadať › Partie, pošli žiadosť o členstvo a hraj.'
    : 'Otvor v appke Partie, založ novú a pozvi, s kým hrávaš. Ďalší si ťa nájdu sami.'}</p>
      <p class="cta-dark-note">Cez Matchball pri sparingu neprejde ani cent — o peniazoch sa partia dohodne sama.</p>
    </div>
    <div class="cta-dark-actions">
      <a class="btn btn-lime" href="${APP_STORE}">${IKONA.apple}Stiahnuť pre iPhone</a>
      <a class="btn btn-ghost" href="${PLAY_STORE}">${IKONA.play}Stiahnuť pre Android</a>
    </div>
  </section>
</main>

${PATICKA}
${filter ? `<script>\n${SKRIPT_SKUPIN}\n</script>` : ''}
</body>
</html>
`;
}

/** Filter športu na zozname partií: skryje karty iného športu a prázdne mestá. */
const SKRIPT_SKUPIN = `(function(){
  'use strict';
  var lista = document.getElementById('filter-sport');
  if (!lista) return;
  var cipy = [].slice.call(lista.querySelectorAll('.fpill'));
  var karty = [].slice.call(document.querySelectorAll('.group-card'));
  var sekcie = [].slice.call(document.querySelectorAll('.city-groups'));
  lista.addEventListener('click', function(e){
    var cip = e.target.closest('.fpill');
    if (!cip) return;
    var sport = cip.getAttribute('data-sport');
    cipy.forEach(function(c){
      if (c === cip) c.setAttribute('aria-current', 'true'); else c.removeAttribute('aria-current');
    });
    karty.forEach(function(k){ k.hidden = !!sport && k.getAttribute('data-sport') !== sport; });
    sekcie.forEach(function(s){ s.hidden = !s.querySelector('.group-card:not([hidden])'); });
  });
})();`;

// ═══════════════════════════════════════════════════════════════════════════
//  Mestá — jedna stránka na mesto (`mesta/<mesto>/`) a ich zoznam (`mesta/`)
//
//  Martin, 17. 10. 2026: stránky „šport + mesto" už sú (`treneri/<šport>/<mesto>/`),
//  ale pri deviatich trénerov majú väčšinou po jednom človeku a Google také tenké
//  stránky neukazuje. Stránka mesta spojí všetko, čo v meste je — trénerov,
//  partie, chat mesta a športy — a odpovie na otázky, ktoré ľudia píšu do
//  vyhľadávača („koľko stojí tréner v Košiciach"). Rastie sama, ako pribúdajú
//  tréneri a partie; nové mesto vznikne pri prvom trénerovi alebo partii.
// ═══════════════════════════════════════════════════════════════════════════

/** „v Košiciach" — šiesty pád miest, kde Matchball je; inak „v meste X". */
const V_MESTE = {
  'bratislava': 'v Bratislave', 'kosice': 'v Košiciach', 'presov': 'v Prešove', 'zilina': 'v Žiline',
  'nitra': 'v Nitre', 'banska-bystrica': 'v Banskej Bystrici', 'trnava': 'v Trnave', 'trencin': 'v Trenčíne',
  'martin': 'v Martine', 'poprad': 'v Poprade', 'prievidza': 'v Prievidzi', 'zvolen': 'vo Zvolene',
  'povazska-bystrica': 'v Považskej Bystrici', 'michalovce': 'v Michalovciach', 'nove-zamky': 'v Nových Zámkoch',
  'spisska-nova-ves': 'v Spišskej Novej Vsi', 'komarno': 'v Komárne', 'humenne': 'v Humennom',
  'levice': 'v Leviciach', 'bardejov': 'v Bardejove', 'liptovsky-mikulas': 'v Liptovskom Mikuláši',
  'ruzomberok': 'v Ružomberku', 'piestany': 'v Piešťanoch', 'topolcany': 'v Topoľčanoch',
  'trebisov': 'v Trebišove', 'cadca': 'v Čadci', 'dubnica-nad-vahom': 'v Dubnici nad Váhom',
  'rimavska-sobota': 'v Rimavskej Sobote', 'partizanske': 'v Partizánskom', 'vranov-nad-toplou': 'vo Vranove nad Topľou',
  'senec': 'v Senci', 'pezinok': 'v Pezinku', 'malacky': 'v Malackách', 'kezmarok': 'v Kežmarku',
  'stara-lubovna': 'v Starej Ľubovni', 'roznava': 'v Rožňave', 'sabinov': 'v Sabinove', 'svidnik': 'vo Svidníku',
  'snina': 'v Snine', 'levoca': 'v Levoči', 'spisske-vlachy': 'v Spišských Vlachoch', 'gelnica': 'v Gelnici',
  'moldava-nad-bodvou': 'v Moldave nad Bodvou', 'krompachy': 'v Krompachoch', 'stropkov': 'v Stropkove',
  'praha': 'v Prahe', 'brno': 'v Brne', 'ostrava': 'v Ostrave', 'olomouc': 'v Olomouci', 'plzen': 'v Plzni',
};

function vMeste(mesto) {
  return V_MESTE[mesto.slug] || `v meste ${mesto.name}`;
}

// ── Miesto trénera — prepis `src/utils/coachPlace.ts` z appky ──────────────
//
// „<miesto> · <mesto>": „NTC · Košice", „Dojo Fit · Poprad". Mesto zo stĺpca
// `city`, z textu miesta sa vyhodí, aby nebolo dvakrát („Košice · Košic").
// Pri zmene v appke treba prepísať aj toto.

function normMiesto(s) {
  return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}
function bezInterpunkcie(s) {
  return s.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}
function toIsteMesto(text, mesto) {
  if (!text || !mesto) return false;
  if (text === mesto) return true;
  if (text.length >= 4 && mesto.startsWith(text) && mesto.length - text.length <= 2) return true;
  const limit = mesto.length >= 6 ? 2 : 1;
  return Math.abs(text.length - mesto.length) <= limit && levenshtein(text, mesto) <= limit;
}
function bezMestaVCasti(cast, slovaMesta) {
  const slova = cast.split(/\s+/).filter(Boolean);
  const n = slovaMesta.length;
  const mesto = slovaMesta.join(' ');
  for (let i = 0; i + n <= slova.length; i++) {
    const okno = slova.slice(i, i + n).map((w) => normMiesto(bezInterpunkcie(w))).join(' ');
    if (toIsteMesto(okno, mesto)) return [...slova.slice(0, i), ...slova.slice(i + n)].join(' ');
  }
  return cast;
}
function orezOddelovace(s) {
  return s.replace(/^[\s\-–—/·.,:;]+|[\s\-–—/·,:;]+$/g, '').trim();
}

/** Len miesto bez mesta („NTC"), alebo null, keď tréner napísal len mesto. */
function miestoTrenera(coach) {
  const p = String(coach.training_location || '').replace(/\s+/g, ' ').trim();
  const c = String(coach.city || '').replace(/\s+/g, ' ').trim();
  if (!p) return null;
  if (!c) return p;
  if (toIsteMesto(normMiesto(p), normMiesto(c))) return null;
  const slovaMesta = normMiesto(c).split(' ');
  const casti = p.split(',').map((cast) => orezOddelovace(bezMestaVCasti(cast.trim(), slovaMesta))).filter(Boolean);
  return casti.length ? casti.join(', ') : null;
}

/** „NTC · Košice", alebo len „Košice". */
function miestoAMesto(coach) {
  const m = miestoTrenera(coach);
  return m ? `${m} · ${coach.city}` : String(coach.city || '');
}

const CSS_MESTO = `.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:0 0 40px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:var(--radius-md);padding:14px 16px;
  box-shadow:var(--shadow-soft)}
.stat b{display:block;font-size:1.6rem;font-weight:800;letter-spacing:-.03em;line-height:1.1;font-variant-numeric:tabular-nums}
.stat span{color:var(--muted);font-size:.86rem}
.blok{margin-bottom:48px}
.blok-head{display:flex;justify-content:space-between;align-items:baseline;gap:16px;margin-bottom:18px;flex-wrap:wrap}
.blok-head h2{font-size:1.45rem}
.blok-head a{color:var(--green);font-weight:600;white-space:nowrap}
.blok .grid-coaches,.blok .grid-groups{margin-bottom:0}
.chat-mesta{background:var(--ink);color:var(--on-dark);border-radius:var(--radius-xl);padding:30px 24px;
  margin-bottom:48px;position:relative;overflow:hidden;display:grid;gap:22px}
.chat-mesta::after{content:"";position:absolute;width:360px;height:360px;right:-150px;top:-170px;border-radius:50%;
  background:var(--grad-on-dark);opacity:.16;filter:blur(40px)}
.chat-mesta>*{position:relative;z-index:1}
.chat-mesta .eyebrow{color:var(--lime)}
.chat-mesta h2{color:#fff}
.chat-mesta p{color:var(--on-dark-muted);margin-top:10px}
.chat-mesta .btn{margin-top:20px}
.chat-mesta ul{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.chat-mesta li{display:flex;gap:12px;align-items:flex-start;background:var(--ink-3);border-radius:var(--radius-md);
  padding:13px 15px;color:var(--on-dark);font-size:.95rem;line-height:1.45}
.chat-mesta li svg{width:20px;height:20px;flex:0 0 20px;color:var(--lime);margin-top:1px}
.sporty-mesta{display:flex;flex-wrap:wrap;gap:10px}
.faq{display:grid;gap:10px}
.faq details{background:var(--card);border:1px solid var(--line);border-radius:var(--radius-md);padding:16px 20px}
.faq summary{font-weight:600;cursor:pointer;list-style:none;display:flex;justify-content:space-between;gap:12px}
.faq summary::-webkit-details-marker{display:none}
.faq summary::after{content:"+";color:var(--green);font-weight:700}
.faq details[open] summary::after{content:"–"}
.faq details p{color:var(--muted);margin-top:10px}
.mesta-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:16px;margin-bottom:48px}
.mesto-karta{display:block;background:var(--card);border:1px solid var(--line);border-radius:var(--radius-lg);
  padding:20px 22px;box-shadow:var(--shadow-soft);transition:transform .35s var(--ease),box-shadow .35s var(--ease)}
.mesto-karta:hover{transform:translateY(-3px);box-shadow:var(--shadow-lift)}
.mesto-karta h3{font-size:1.3rem}
.mesto-karta p{color:var(--muted);margin-top:6px;font-size:.94rem}
.mesto-karta .sp{color:var(--green);font-weight:600;font-size:.86rem;margin-top:12px}

@media (min-width:900px){
  .stats{gap:16px;margin-bottom:56px}
  .stat{padding:18px 22px}
  .stat b{font-size:2rem}
  .stat span{font-size:.95rem}
  .blok{margin-bottom:64px}
  .blok-head h2{font-size:1.8rem}
  .chat-mesta{grid-template-columns:1.3fr 1fr;align-items:center;padding:40px 44px;margin-bottom:64px}
  .mesta-grid{gap:20px;margin-bottom:64px}
}`;

/** Spodná výzva s obchodmi — `#pridat-sa`, lebo tam vedie „Pridať sa" z karty partie. */
function vyzvaStiahnut(nadpis, veta) {
  return `<section class="cta-dark" id="pridat-sa">
    <div class="cta-dark-text">
      <h2>${esc(nadpis)}</h2>
      <p class="lead">${esc(veta)}</p>
    </div>
    <div class="cta-dark-actions">
      <a class="btn btn-lime" href="${APP_STORE}">${IKONA.apple}Stiahnuť pre iPhone</a>
      <a class="btn btn-ghost" href="${PLAY_STORE}">${IKONA.play}Stiahnuť pre Android</a>
    </div>
  </section>`;
}

/** Hlava dokumentu spoločná pre nové stránky (mestá, pre trénerov). */
function hlavaDokumentu({ title, popis, url, ogNadpis, css, ld }) {
  return `<!doctype html>
<html lang="sk">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(popis)}">
<link rel="canonical" href="${url}">
${FAVICONY}
<meta property="og:type" content="website">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${esc(ogNadpis)} | Matchball">
<meta property="og:description" content="${esc(popis)}">
<meta property="og:image" content="${OG_OBRAZOK}">
<meta property="og:locale" content="sk_SK">
<meta name="twitter:card" content="summary_large_image">
${PISMO}
<style>
${CSS_ZAKLAD}
${css}
</style>
${(Array.isArray(ld) ? ld : [ld]).filter(Boolean).map((x) => `<script type="application/ld+json">${json(x)}</script>`).join('\n')}
<script src="/m.js" defer></script>
</head>`;
}

function faqHtml(otazky) {
  return `<div class="faq">
      ${otazky.map(([q, a], i) => `<details${i === 0 ? ' open' : ''}><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('\n      ')}
    </div>`;
}

function faqLd(otazky) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: otazky.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })),
  };
}

/** Rozpätie cien trénerov v meste („18 až 25 €"), alebo null. */
function rozpatieCien(coaches) {
  const ceny = coaches
    .filter((c) => !jeSluzba(sportyOf(c)))
    .map((c) => ({ cena: cennik(c, sportyOf(c)).odCena, cur: c.currency === 'CZK' ? 'CZK' : 'EUR' }))
    .filter((x) => Number.isFinite(x.cena) && x.cena > 0);
  if (!ceny.length) return null;
  const cur = ceny[0].cur;
  const zMeny = ceny.filter((x) => x.cur === cur).map((x) => x.cena);
  const min = Math.min(...zMeny);
  const max = Math.max(...zMeny);
  return min === max ? suma(min, cur) : `${suma(min, cur).replace(/\s*(€|Kč|CZK)$/, '')} až ${suma(max, cur)}`;
}

function strankaMesta({ mesto, coaches, skupiny, maChat }) {
  const url = `${WEB_ORIGIN}/mesta/${mesto.slug}/`;
  const kde = vMeste(mesto);
  const nT = coaches.length;
  const nS = skupiny.length;
  const sportyKody = SPORT_ORDER.filter((k) => coaches.some((c) => c.sports.includes(k)) || skupiny.some((g) => g.sport === k));
  const nSp = sportyKody.length;
  const nadpis = `Šport ${kde}`;
  const title = `Šport ${kde}: tréneri a partie | Matchball`;
  const casti = [];
  if (nT) casti.push(`${nT} ${pocet(nT, 'tréner', 'tréneri', 'trénerov')}`);
  if (nS) casti.push(pocetSkupin(nS));
  const popis = `${casti.join(' a ')} ${kde}${nSp ? ` — ${sportyKody.slice(0, 4).map((k) => SPORT_NAZOV[k].toLowerCase()).join(', ')}${nSp > 4 ? ' a ďalšie' : ''}` : ''}. Nájdi trénera, partiu alebo ľudí na šport v appke Matchball, zadarmo.`;

  const ceny = rozpatieCien(coaches);
  const otazky = [];
  if (ceny) otazky.push([`Koľko stojí tréner ${kde}?`, `Tréneri na Matchballe ${kde} berú ${ceny} za hodinu. Pri balíčku tréningov môže tréner dať zľavu. Platíš priamo trénerovi QR prevodom alebo v hotovosti, prípadne kartou v appke.`]);
  otazky.push([`Ako nájdem ${kde} niekoho na šport?`, `Stiahni si Matchball, vyber šport a mesto. Uvidíš trénerov, partie aj ľudí, ktorí hrajú to isté${maChat ? `, a môžeš napísať do chatu ${mesto.name}` : ''}. Všetko je zadarmo.`]);
  otazky.push(['Môžem založiť vlastnú partiu?', `Áno. V appke ťukni na Zorganizuj, vyber šport, miesto a čas. Kto sa chce pridať, pošle žiadosť a ty ho prijmeš.`]);

  const sep = '<span class="sep" aria-hidden="true">›</span>';
  const statky = [
    nT ? `<div class="stat"><b>${nT}</b><span>${pocet(nT, 'tréner', 'tréneri', 'trénerov')}</span></div>` : '',
    nS ? `<div class="stat"><b>${nS}</b><span>${pocet(nS, 'partia', 'partie', 'partií')}</span></div>` : '',
    nSp ? `<div class="stat"><b>${nSp}</b><span>${pocet(nSp, 'šport', 'športy', 'športov')}</span></div>` : '',
  ].filter(Boolean);

  const chat = maChat
    ? `<section class="chat-mesta">
    <div>
      <p class="eyebrow">Chat ${esc(mesto.name)}</p>
      <h2>Hľadáš, s kým si zahrať?</h2>
      <p>V appke je chat pre celé mesto. Napíš, čo hráš a kedy máš čas, a ľudia ${esc(kde)} sa ti ozvú.</p>
      <a class="btn btn-lime" href="#pridat-sa">Pridaj sa do chatu</a>
    </div>
    <ul>
      <li>${IKONA.sprava}<span>Napíš, aký šport hľadáš a kedy môžeš.</span></li>
      <li>${IKONA.kalendar}<span>Organizátor partie oznámi termín jedným ťuknutím.</span></li>
      <li>${IKONA.fajka}<span>Upozornenia si zapneš, len keď chceš.</span></li>
    </ul>
  </section>`
    : `<section class="chat-mesta">
    <div>
      <p class="eyebrow">Chat ${esc(mesto.name)}</p>
      <h2>Chat mesta sa otvorí pri piatich ľuďoch</h2>
      <p>Keď bude ${esc(kde)} v appke päť ľudí, vznikne chat pre celé mesto. Pozvi kamarátov, s ktorými hrávaš.</p>
      <a class="btn btn-lime" href="#pridat-sa">Stiahnuť appku</a>
    </div>
  </section>`;

  const sportOdkaz = (k) => {
    const href = coaches.some((c) => c.sports.includes(k))
      ? `/treneri/${SPORT_SLUG[k]}/${mesto.slug}/`
      : `/skupiny/${mesto.slug}/`;
    return `<a class="fpill" href="${href}">${ikonaPreSport(k)}${esc(SPORT_NAZOV[k])}</a>`;
  };

  const ld = [
    {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: nadpis,
      url,
      about: { '@type': 'City', name: mesto.name },
      hasPart: [
        ...coaches.map((c) => ({ '@type': 'WebPage', url: `${WEB_ORIGIN}/t/${c.slug}/`, name: c.name })),
      ],
    },
    faqLd(otazky),
  ];

  return `${hlavaDokumentu({ title, popis, url, ogNadpis: nadpis, css: `${CSS_ZOZNAM}\n${CSS_SKUPINY}\n${CSS_MESTO}`, ld })}
<body>
<a class="skip" href="#obsah">Preskočiť na obsah</a>
${hlavicka('mesta')}

<main id="obsah" class="wrap">
  <nav class="crumbs" aria-label="Drobčeková navigácia">
    <a href="/">Matchball</a>
    ${sep}
    <a href="/mesta/">Mestá</a>
    ${sep}
    <span class="now" aria-current="page">${esc(mesto.name)}</span>
  </nav>
  <header class="sec-head">
    <p class="eyebrow">${esc(mesto.name)}</p>
    <h1>${esc(nadpis)}</h1>
    <p class="lead">Tréneri, partie a ľudia, s ktorými si zahráš. Všetko ${esc(kde)} na jednom mieste.</p>
  </header>

  ${statky.length ? `<div class="stats">
    ${statky.join('\n    ')}
  </div>` : ''}

  ${nT ? `<section class="blok">
    <div class="blok-head"><h2>Tréneri ${esc(kde)}</h2><a href="/treneri/${mesto.slug}/">${nT > 3 ? `Všetkých ${nT}` : 'Zoznam'} →</a></div>
    <div class="grid-coaches">
      ${coaches.slice(0, 3).map(kartaTrenera).join('\n      ')}
    </div>
  </section>` : ''}

  ${nS ? `<section class="blok">
    <div class="blok-head"><h2>Partie ${esc(kde)}</h2><a href="/skupiny/${mesto.slug}/">${nS > 3 ? `Všetky ${nS}` : 'Zoznam'} →</a></div>
    <div class="grid-groups">
      ${skupiny.slice(0, 3).map(kartaSkupiny).join('\n      ')}
    </div>
  </section>` : ''}

  ${chat}

  ${nSp >= 2 ? `<section class="blok">
    <div class="blok-head"><h2>Podľa športu</h2></div>
    <div class="sporty-mesta">
      ${sportyKody.map(sportOdkaz).join('\n      ')}
    </div>
  </section>` : ''}

  <section class="blok">
    <div class="blok-head"><h2>Časté otázky</h2></div>
    ${faqHtml(otazky)}
  </section>

  ${vyzvaStiahnut('Zahraj si ešte tento týždeň.', 'Matchball je zadarmo pre hráčov aj trénerov. Stiahni si ho a nájdi, s kým si zahráš.')}
</main>

${PATICKA}
</body>
</html>
`;
}

function strankaZoznamuMiest(mestaHub) {
  const url = `${WEB_ORIGIN}/mesta/`;
  const nadpis = 'Mestá';
  const popis = `Tréneri a partie podľa miest: ${mestaHub.slice(0, 5).map((m) => m.name).join(', ')}${mestaHub.length > 5 ? ' a ďalšie' : ''}. Nájdi, s kým si zahráš, v appke Matchball.`;
  const karta = (m) => {
    const casti = [];
    if (m.coaches.length) casti.push(`${m.coaches.length} ${pocet(m.coaches.length, 'tréner', 'tréneri', 'trénerov')}`);
    if (m.skupiny.length) casti.push(pocetSkupin(m.skupiny.length));
    const sporty = SPORT_ORDER.filter((k) => m.coaches.some((c) => c.sports.includes(k)) || m.skupiny.some((g) => g.sport === k));
    return `<a class="mesto-karta" href="/mesta/${m.slug}/">
      <h3>${esc(m.name)}</h3>
      <p>${esc(casti.join(' · '))}</p>
      ${sporty.length ? `<p class="sp">${esc(sporty.slice(0, 3).map((k) => SPORT_NAZOV[k]).join(' · '))}${sporty.length > 3 ? ` a ${sporty.length - 3} ďalšie` : ''}</p>` : ''}
    </a>`;
  };
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: nadpis,
    url,
    numberOfItems: mestaHub.length,
    itemListElement: mestaHub.map((m, i) => ({ '@type': 'ListItem', position: i + 1, url: `${WEB_ORIGIN}/mesta/${m.slug}/`, name: m.name })),
  };
  return `${hlavaDokumentu({ title: 'Šport podľa miest: tréneri a partie | Matchball', popis, url, ogNadpis: nadpis, css: `${CSS_ZOZNAM}\n${CSS_MESTO}`, ld })}
<body>
<a class="skip" href="#obsah">Preskočiť na obsah</a>
${hlavicka('mesta')}

<main id="obsah" class="wrap">
  <nav class="crumbs" aria-label="Drobčeková navigácia">
    <a href="/">Matchball</a>
    <span class="sep" aria-hidden="true">›</span>
    <span class="now" aria-current="page">Mestá</span>
  </nav>
  <header class="sec-head">
    <p class="eyebrow">Mestá</p>
    <h1>Šport vo tvojom meste</h1>
    <p class="lead">Vyber si mesto a pozri sa, kto tam trénuje a ktoré partie hrajú. Tvoje mesto tu nie je? Pribudne s prvým trénerom alebo partiou.</p>
  </header>

  <div class="mesta-grid">
    ${mestaHub.map(karta).join('\n    ')}
  </div>

  ${vyzvaStiahnut('Založ prvú partiu vo svojom meste.', 'V appke za minútu: šport, miesto a čas. Ďalší ťa nájdu sami.')}
</main>

${PATICKA}
</body>
</html>
`;
}

// ═══════════════════════════════════════════════════════════════════════════
//  Pre trénerov — `pre-trenerov/`
//
//  Kam vedie „Pre trénerov" v hlavičke (predtým sekcia hlavnej stránky). Peniaze
//  v poradí, v akom ich tréneri naozaj prijímajú (Martin, 17. 10. 2026): väčšina
//  hráčov platí trénerovi priamo — QR prevodom alebo v hotovosti, bez poplatku.
//  Poplatok za službu (5 % + 0,30 €) platí len hráč, ktorý chce platiť kartou,
//  Apple Pay či Google Pay; tréner dostane celú svoju cenu aj vtedy.
// ═══════════════════════════════════════════════════════════════════════════

const CSS_PRE_TRENEROV = `.hero-t{display:grid;gap:28px;padding:10px 0 48px}
.hero-t .lead{margin-top:16px}
.hero-t .row{display:flex;flex-wrap:wrap;gap:10px;margin-top:24px}
.btn-light{background:#fff;color:var(--fg);border:1.5px solid var(--line)}
.btn-light:hover{border-color:rgba(30,158,82,.35)}
.telefon{background:var(--ink);border-radius:36px;padding:12px;box-shadow:var(--shadow-lift);width:100%;max-width:300px;justify-self:center}
.telefon .scr{background:var(--paper);border-radius:26px;padding:16px 14px;display:grid;gap:9px}
.telefon .r{background:#fff;border:1px solid var(--line);border-radius:14px;padding:10px 12px;font-size:.86rem;line-height:1.35}
.telefon .r b{display:block;font-weight:600}
.telefon .r span{color:var(--muted)}
.telefon .r.z{background:var(--green);border-color:var(--green);color:#fff}
.telefon .r.z span{color:#E9F5ED}
.vyhody{display:grid;gap:14px}
.vyhoda{background:var(--card);border:1px solid var(--line);border-radius:var(--radius-lg);padding:22px;box-shadow:var(--shadow-soft)}
.vyhoda .ik{width:44px;height:44px;border-radius:14px;background:var(--green-soft);color:var(--green);display:grid;place-items:center;margin-bottom:14px}
.vyhoda .ik svg{width:22px;height:22px}
.vyhoda p{color:var(--muted);margin-top:8px;font-size:.95rem}
.platby{background:var(--ink);color:var(--on-dark);border-radius:var(--radius-xl);padding:30px 24px;margin-bottom:48px;
  display:grid;gap:22px;position:relative;overflow:hidden}
.platby::after{content:"";position:absolute;width:360px;height:360px;right:-150px;top:-170px;border-radius:50%;
  background:var(--grad-on-dark);opacity:.16;filter:blur(40px)}
.platby>*{position:relative;z-index:1}
.platby .eyebrow{color:var(--lime)}
.platby .velka{font-size:clamp(3rem,10vw,4.6rem);font-weight:800;line-height:1;letter-spacing:-.04em;
  background:var(--grad-on-dark);-webkit-background-clip:text;background-clip:text;color:transparent}
.platby .pod{color:var(--on-dark-muted);margin-top:10px}
.platby h2{color:#fff}
.platby ul{list-style:none;margin:14px 0 0;padding:0;display:grid;gap:12px}
.platby li{display:flex;gap:12px;align-items:flex-start;line-height:1.45}
.platby li svg{width:20px;height:20px;flex:0 0 20px;color:var(--lime);margin-top:2px}
.platby li span{color:var(--on-dark-muted)}
.platby li b{color:#fff;font-weight:600}

@media (min-width:900px){
  .hero-t{grid-template-columns:1.25fr 1fr;align-items:center;gap:40px;padding-bottom:64px}
  .vyhody{grid-template-columns:repeat(3,1fr);gap:20px}
  .platby{grid-template-columns:1fr 1.5fr;align-items:center;padding:44px 48px;margin-bottom:64px}
}`;

function strankaPreTrenerov({ pocetTrenerov, pocetMiest }) {
  const url = `${WEB_ORIGIN}/pre-trenerov/`;
  const nadpis = 'Noví klienti bez provízie';
  const popis = 'Trénuješ? Matchball ti nájde nových klientov zadarmo: profil v appke aj na webe, rezervácie bez písania, platby QR, v hotovosti alebo kartou. Žiadny mesačný poplatok ani provízia.';
  const otazky = [
    ['Koľko ma to stojí?', 'Nič. Matchball si od teba neberie mesačný poplatok ani províziu. Hráči ti väčšinou platia priamo, QR prevodom alebo v hotovosti. Ak chce hráč platiť kartou, Apple Pay alebo Google Pay, zaplatí poplatok za službu on a ty dostaneš celú svoju cenu.'],
    ['Kedy mi prídu peniaze za platbu kartou?', 'Platba kartou ti príde na účet do týždňa po odohratom tréningu. Výplaty si zapneš v appke cez Stripe. QR prevod a hotovosť idú rovno tebe.'],
    ['Musím mať licenciu?', 'Nie. Trénovať môžeš aj bez nej. S licenciou alebo certifikátom dostaneš značku Overený tréner.'],
    ['Môžem trénovať skupiny?', 'Áno. Nastavíš cenu pre 1, 2, 3 aj viac ľudí a každý zaplatí svoj podiel.'],
    ['Musím mať nastavené výplaty?', 'Nie. Bez nich prijímaš QR prevod a hotovosť. S výplatami ti hráči môžu zaplatiť kartou priamo v appke a kúpiť si balíček tréningov.'],
  ];
  const ld = [
    { '@context': 'https://schema.org', '@type': 'WebPage', name: 'Pre trénerov', url, description: popis },
    faqLd(otazky),
  ];
  const kde = pocetTrenerov > 0 && pocetMiest > 1
    ? `Tréneri na Matchballe sú už v ${pocetMiest} mestách.`
    : '';

  return `${hlavaDokumentu({ title: 'Pre trénerov: noví klienti bez provízie | Matchball', popis, url, ogNadpis: 'Pre trénerov', css: `${CSS_ZOZNAM}\n${CSS_MESTO}\n${CSS_PRE_TRENEROV}`, ld })}
<body>
<a class="skip" href="#obsah">Preskočiť na obsah</a>
${hlavicka('pre-trenerov')}

<main id="obsah" class="wrap">
  <nav class="crumbs" aria-label="Drobčeková navigácia">
    <a href="/">Matchball</a>
    <span class="sep" aria-hidden="true">›</span>
    <span class="now" aria-current="page">Pre trénerov</span>
  </nav>

  <section class="hero-t">
    <div>
      <p class="eyebrow">Pre trénerov</p>
      <h1>${esc(nadpis)}</h1>
      <p class="lead">Hráči ťa nájdu v appke aj na Google a rezervujú si termín bez písania. Platia ti priamo, alebo kartou v appke. ${esc(kde)}</p>
      <div class="row">
        <a class="btn btn-green" href="#pridat-sa">Začni zadarmo</a>
        <a class="btn btn-light" href="/treneri/">Pozri trénerov</a>
      </div>
    </div>
    <div class="telefon" aria-hidden="true"><div class="scr">
      <div class="r z"><b>Nová rezervácia</b><span>Tenis · sobota 9:00</span></div>
      <div class="r"><b>Platba</b><span>QR prevod · priamo tebe</span></div>
      <div class="r"><b>Balíček 10 tréningov</b><span>so zľavou, ktorú určíš ty</span></div>
      <div class="r"><b>Hodnotenie po tréningu</b><span>Hráči ťa odporučia ďalším</span></div>
    </div></div>
  </section>

  <section class="blok">
    <div class="blok-head"><h2>Čo ti Matchball dá</h2></div>
    <div class="vyhody">
      <div class="vyhoda"><div class="ik">${IKONA.pin}</div><h3>Nájdu ťa</h3><p>Profil v appke a vlastná stránka na webe s cenníkom. Odkaz si dáš do bia na Instagrame.</p></div>
      <div class="vyhoda"><div class="ik">${IKONA.kalendar}</div><h3>Rezervácie bez písania</h3><p>Hráč vidí tvoje voľné časy a rezervuje sám. Pripomienky a zrušenia rieši appka.</p></div>
      <div class="vyhoda"><div class="ik">${IKONA.sprava}</div><h3>Stáli hráči</h3><p>V Mojich hráčoch vidíš, kto s tebou trénuje. Píšete si v appke a pozveš ich na ďalší termín.</p></div>
    </div>
  </section>

  <section class="kroky">
    <h2>Ako začať</h2>
    <ol>
      <li><b>Vyplň profil</b><p>Šport, cena, kde trénuješ a kedy máš čas. Zaberie to 5 minút.</p></li>
      <li><b>Over sa</b><p>Nahraj licenciu alebo certifikát a dostaneš značku Overený tréner. Nie je to povinné.</p></li>
      <li><b>Prijímaj rezervácie</b><p>Hráči z tvojho mesta ťa uvidia v appke aj na webe.</p></li>
    </ol>
  </section>

  <section class="platby">
    <div>
      <p class="eyebrow">Koľko to stojí</p>
      <div class="velka">0 €</div>
      <p class="pod">Žiadny mesačný poplatok ani provízia.</p>
    </div>
    <div>
      <h2>Ako ti hráči zaplatia</h2>
      <ul>
        <li>${IKONA.fajka}<span><b>QR prevodom alebo v hotovosti.</b> Peniaze idú rovno tebe, bez poplatku. Takto platí väčšina hráčov.</span></li>
        <li>${IKONA.fajka}<span><b>Kartou, Apple Pay alebo Google Pay v appke</b>, ak hráč chce. Poplatok za službu (5 % + 0,30 €) platí hráč, ty dostaneš celú svoju cenu.</span></li>
        <li>${IKONA.fajka}<span><b>Balíčky tréningov</b> si hráč kúpi vopred. Zľavu na balíček určíš ty.</span></li>
      </ul>
    </div>
  </section>

  <section class="blok">
    <div class="blok-head"><h2>Časté otázky</h2></div>
    ${faqHtml(otazky)}
  </section>

  ${vyzvaStiahnut('Pridaj sa k trénerom na Matchballe.', 'Stiahni si appku, prepni sa na trénera a vyplň profil. Je to zadarmo.')}
</main>

${PATICKA}
</body>
</html>
`;
}

/**
 * `404.html` — GitHub Pages ju servíruje pri každej neexistujúcej adrese.
 * Najčastejší prípad je `/t/<slug>`: tréner dal odkaz hneď po schválení, ale
 * stránka vznikne až v nočnom behu. Kto má appku, toho univerzálny odkaz pustí
 * rovno do nej; ostatní dostanú vysvetlenie a obchody, nie chybu.
 *
 * Servíruje sa na ľubovoľnej hĺbke adresy, preto sú všetky odkazy absolútne
 * (`/…`) a stránka sa nepíše do indexu (noindex, bez canonical).
 */
function stranka404() {
  const popis = 'Tréner je už v appke Matchball. Jeho stránka na webe sa ešte pripravuje.';
  const css = `.nf{max-width:640px;margin:0 auto;padding:56px 0 72px;text-align:center}
.nf-ico{width:76px;height:76px;margin:0 auto 22px;border-radius:50%;background:var(--green-soft);color:var(--green);
  display:flex;align-items:center;justify-content:center}
.nf-ico svg{width:34px;height:34px}
.nf h1{font-size:clamp(1.8rem,5.5vw,2.6rem);line-height:1.12;letter-spacing:-.02em;margin:0 0 14px;color:var(--fg)}
.nf .lead{color:var(--muted);font-size:1.06rem;line-height:1.55;margin:0 auto 28px;max-width:30rem}
.nf .row{display:flex;flex-direction:column;gap:12px;align-items:stretch;max-width:340px;margin:0 auto}
.nf .btn-dark{background:var(--ink);color:#fff}
.nf .zpet{display:inline-block;margin-top:26px;color:var(--green-dark);font-weight:600;text-decoration:none}
.nf .zpet:hover{text-decoration:underline}
@media(min-width:640px){.nf{padding:88px 0 104px}.nf .row{flex-direction:row;max-width:none;justify-content:center}}`;
  const hlava = hlavaDokumentu({ title: 'Tréner je už v appke | Matchball', popis, url: `${WEB_ORIGIN}/`, ogNadpis: 'Tréner je už v appke', css, ld: null })
    .replace(/<link rel="canonical"[^>]*>\n/, '<meta name="robots" content="noindex">\n')
    .replace(/<meta property="og:url"[^>]*>\n/, '');
  return `${hlava}
<body>
<a class="skip" href="#obsah">Preskočiť na obsah</a>
${hlavicka('treneri')}

<main id="obsah" class="wrap">
  <section class="nf">
    <div class="nf-ico" aria-hidden="true">${IKONA.fajka}</div>
    <h1>Tréner je už v appke Matchball</h1>
    <p class="lead">Jeho stránka na webe sa ešte pripravuje. V appke ho nájdeš hneď, vidíš voľné časy a rezervuješ jedným ťukom.</p>
    <div class="row">
      <a class="btn btn-green" href="${APP_STORE}">${IKONA.apple}Stiahnuť pre iPhone</a>
      <a class="btn btn-dark" href="${PLAY_STORE}">${IKONA.play}Stiahnuť pre Android</a>
    </div>
    <a class="zpet" href="/treneri/">Pozrieť ostatných trénerov</a>
  </section>
</main>

${PATICKA}
</body>
</html>
`;
}

// ═══════════════════════════════════════════════════════════════════════════
//  Dáta
// ═══════════════════════════════════════════════════════════════════════════

async function nacitajZoSupabase(url, key) {
  const res = await fetch(`${url.replace(/\/+$/, '')}/rest/v1/rpc/public_coach_pages`, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  if (!res.ok) {
    throw new Error(`RPC public_coach_pages zlyhalo: HTTP ${res.status} — ${(await res.text()).slice(0, 400)}`);
  }
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('RPC public_coach_pages nevrátilo pole.');
  return data;
}

/**
 * Verejné sparingové skupiny (migrácia 349).
 *
 * Na rozdiel od trénerov sa chyba NEVYHADZUJE: kým 349 nie je na produkcii,
 * RPC neexistuje a PostgREST vráti 404. Stránky trénerov s tým nemajú nič
 * spoločné a nočný beh nesmie padnúť na tom, že jedna funkcia ešte nie je
 * nasadená — vtedy vznikne prázdna stránka skupín a v logu je dôvod.
 */
async function nacitajSkupiny(url, key) {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/rest/v1/rpc/public_sparring_groups`, {
      method: 'POST',
      headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!res.ok) {
      console.warn(`  ! RPC public_sparring_groups: HTTP ${res.status} — ${(await res.text()).slice(0, 200)}`);
      console.warn('    Stránka skupín bude prázdna (čaká sa na migráciu 349 na produkcii).');
      return [];
    }
    const data = await res.json();
    if (!Array.isArray(data)) {
      console.warn('  ! RPC public_sparring_groups nevrátilo pole — stránka skupín bude prázdna.');
      return [];
    }
    return data;
  } catch (e) {
    console.warn(`  ! RPC public_sparring_groups zlyhalo: ${e && e.message ? e.message : e}`);
    console.warn('    Stránka skupín bude prázdna.');
    return [];
  }
}

/**
 * Mestá, ktoré majú v appke chat (`conversations.kind = 'community'`,
 * `community_key = 'city:<kľúč>'`; vzniká pri piatich ľuďoch, migrácia 502).
 * Číta sa kľúč a počet členov — žiadne správy ani mená. Pri chybe sa stránka mesta
 * vygeneruje s textom „chat sa otvorí pri piatich ľuďoch", beh nepadne.
 */
async function nacitajChatyMiest(url, key) {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/rest/v1/conversations?kind=eq.community&select=community_key,conversation_members(count)`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    if (!res.ok) {
      console.warn(`  ! chaty miest: HTTP ${res.status} — stránky miest budú bez chatu`);
      return new Map();
    }
    const data = await res.json();
    // Mesto → počet ľudí v chate (súhrnné číslo, žiadne mená).
    return new Map((Array.isArray(data) ? data : [])
      .filter((r) => String(r.community_key || '').startsWith('city:'))
      .map((r) => [slugify(String(r.community_key).slice(5)), Number(r.conversation_members?.[0]?.count) || 0]));
  } catch (e) {
    console.warn(`  ! chaty miest zlyhali: ${e && e.message ? e.message : e}`);
    return new Map();
  }
}

/**
 * Fotka z privátneho bucketu. Sťahuje sa len vtedy, keď súbor chýba alebo je
 * starší než `updated_at` trénera — nočný beh inak vytiahne desiatky megabajtov
 * za nič.
 */
async function stiahniFotku({ url, key, photoPath, cielovySubor, updatedAt }) {
  if (!photoPath) return false;
  const cas = Date.parse(updatedAt || '');
  if (fs.existsSync(cielovySubor)) {
    const st = fs.statSync(cielovySubor);
    if (!Number.isFinite(cas) || st.mtimeMs >= cas) return true;
  }
  const cesta = String(photoPath).split('/').map(encodeURIComponent).join('/');
  const res = await fetch(`${url.replace(/\/+$/, '')}/storage/v1/object/${BUCKET}/${cesta}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  if (!res.ok) {
    console.warn(`  ! fotka ${photoPath}: HTTP ${res.status} — použije sa zástupný znak`);
    return fs.existsSync(cielovySubor);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0) return fs.existsSync(cielovySubor);
  fs.mkdirSync(path.dirname(cielovySubor), { recursive: true });
  fs.writeFileSync(cielovySubor, buf);
  return true;
}

// ═══════════════════════════════════════════════════════════════════════════
//  Zápis
// ═══════════════════════════════════════════════════════════════════════════

/** Zapisuje len pri zmene — Action tak nerobí commit z nezmenených súborov. */
function zapis(relativna, obsah) {
  const cielovaCesta = path.join(ROOT, relativna);
  fs.mkdirSync(path.dirname(cielovaCesta), { recursive: true });
  if (fs.existsSync(cielovaCesta) && fs.readFileSync(cielovaCesta, 'utf8') === obsah) return false;
  fs.writeFileSync(cielovaCesta, obsah);
  return true;
}

/**
 * Dlaždice miest na hlavnej stránke.
 *
 * `index.html` je ručne písaná stránka a generátor jej NEPREPISUJE nič okrem
 * dvoch blokov medzi značkami — mestá sa inak menia každú noc a ručne
 * dopisované by boli zastarané prv, než by ich niekto opravil. Keď značky
 * v súbore nie sú (niekto ich pri úprave vyhodil), beh sa nezastaví: napíše
 * o tom a nechá stránku tak, ako je.
 */
function dopisMestaDoIndexu(bloky) {
  const cesta = path.join(ROOT, 'index.html');
  if (!fs.existsSync(cesta)) {
    console.warn('  ! index.html neexistuje — dlaždice miest sa nedoplnili.');
    return false;
  }
  const povodne = fs.readFileSync(cesta, 'utf8');
  let html = povodne;
  for (const [meno, obsah] of Object.entries(bloky)) {
    const re = new RegExp(`(<!-- ${meno}:start -->)[\\s\\S]*?(<!-- ${meno}:end -->)`);
    if (!re.test(html)) {
      console.warn(`  ! index.html nemá značky ${meno}:start/end — dlaždice miest sa nedoplnili.`);
      continue;
    }
    html = html.replace(re, `$1\n${obsah}\n          $2`);
  }
  if (html === povodne) return false;
  fs.writeFileSync(cesta, html);
  return true;
}

/** Dlaždice miest do bloku na hlavnej stránke; bez miest zostane veta. */
function dlaziceMiest(mesta, predpona, prazdneText) {
  if (!mesta.length) return `          <p class="next-note">${esc(prazdneText)}</p>`;
  return mesta
    .map((m) => `          <a class="city-chip" href="${predpona}${m.slug}/">${esc(m.name)} <span>${m.count}</span></a>`)
    .join('\n');
}

/**
 * Priečinky trénerov, ktorí v dátach už nie sú (stránku si vypli, účet zmizol).
 *
 * Maže sa VÝHRADNE vnútri `t/` a len priečinky, ktoré tam generátor sám
 * vyrobil — koreň repozitára obsahuje `legal/`, `auth/` a obrázky webu a
 * generátor nemá dôvod siahnuť na čokoľvek z toho.
 */
function zmazStareStranky(zive) {
  const tDir = path.join(ROOT, 't');
  if (!fs.existsSync(tDir)) return [];
  const zmazane = [];
  for (const meno of fs.readdirSync(tDir).sort()) {
    const p = path.join(tDir, meno);
    if (!fs.statSync(p).isDirectory()) continue;
    if (zive.has(meno)) continue;
    fs.rmSync(p, { recursive: true, force: true });
    zmazane.push(meno);
  }
  return zmazane;
}

/**
 * Zmaže podpriečinky `dir`, ktoré nie sú v `zive` — použité na `treneri/`
 * (mestá aj adresáre športov ležia na tej istej úrovni) aj na `treneri/<sport>/`
 * (mestá toho športu).
 */
function zmazNezive(dir, zive) {
  if (!fs.existsSync(dir)) return [];
  const zmazane = [];
  for (const meno of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, meno);
    if (!fs.statSync(p).isDirectory()) continue;
    if (zive.has(meno)) continue;
    fs.rmSync(p, { recursive: true, force: true });
    zmazane.push(meno);
  }
  return zmazane;
}

/**
 * Obrázok do správy pre jedného trénera → `t/<slug>/og.jpg`.
 * Zapisuje len pri zmene (rovnako ako `zapis`), nech Action nerobí commity
 * z nezmenených súborov. Vráti názov súboru, alebo null, keď sa nepodarilo.
 */
async function ogProTrenera(vyrobOg, coach) {
  const cur = coach.currency === 'CZK' ? 'CZK' : 'EUR';
  const kody = sportyOf(coach);
  const sluzba = jeSluzba(kody);
  const c = cennik(coach, kody);
  const rating = Number(coach.avg_rating) || 0;
  const maHodnotenie = (Number(coach.review_count) || 0) > 0 && rating > 0;
  const poskytovatel = SPORT_POSKYTOVATEL[kody[0]] || 'tréner';
  const cinnost = sluzba
    ? spojSpojkou(kody.map((k) => SPORT_NAZOV[k]))
    : `Tréner ${spojSpojkou(kody.map((k) => SPORT_GENITIV[k]))}`;
  const fotoCesta = coach.fotoSubor ? path.join(ROOT, 't', coach.slug, coach.fotoSubor) : null;
  const pipeline = await vyrobOg({
    meno: coach.name,
    podtitul: `${cinnost} · ${coach.city}`,
    cena: `${c.lacnejsiePasmo ? 'od ' : ''}${suma(c.odCena, cur)}${sluzba ? '' : ' / h'}`,
    hodnotenie: maHodnotenie ? hodnotenie(rating) : '',
    overeny: !!coach.verified,
    nazovPoskytovatela: velkePismeno(poskytovatel),
    inicialy: inicialy(coach.name),
    fotoCesta,
  });
  const buf = await pipeline.jpeg({ quality: 84, chromaSubsampling: '4:4:4' }).toBuffer();
  const ciel = path.join(ROOT, 't', coach.slug, 'og.jpg');
  if (!fs.existsSync(ciel) || !fs.readFileSync(ciel).equals(buf)) {
    fs.mkdirSync(path.dirname(ciel), { recursive: true });
    fs.writeFileSync(ciel, buf);
  }
  return { subor: 'og.jpg', pipeline };
}

// ═══════════════════════════════════════════════════════════════════════════
//  Hlavný beh
// ═══════════════════════════════════════════════════════════════════════════

function argHodnota(meno) {
  const i = process.argv.indexOf(meno);
  return i > -1 ? process.argv[i + 1] : undefined;
}

async function main() {
  const fixture = argHodnota('--fixture');
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;

  // Druhá fixtúra je nepovinná: skupiny majú vlastné RPC, tak majú aj vlastnú
  // skúšobnú dávku. Bez nej sa `--fixture` chová ako doteraz — stránka partií
  // vyjde prázdna.
  const fixtureSkupiny = argHodnota('--fixture-skupiny');

  let treneri;
  let skupinySurove = [];
  let chatyMiest = new Map();
  if (fixture) {
    console.log(`Fixture: ${fixture}`);
    treneri = JSON.parse(fs.readFileSync(path.resolve(fixture), 'utf8'));
    if (fixtureSkupiny) {
      console.log(`Fixture skupín: ${fixtureSkupiny}`);
      skupinySurove = JSON.parse(fs.readFileSync(path.resolve(fixtureSkupiny), 'utf8'));
    }
  } else {
    if (!url || !key) {
      console.error('Chýba SUPABASE_URL alebo SUPABASE_SERVICE_KEY (alebo použi --fixture <súbor>).');
      process.exit(1);
    }
    treneri = await nacitajZoSupabase(url, key);
    skupinySurove = await nacitajSkupiny(url, key);
    chatyMiest = await nacitajChatyMiest(url, key);
  }

  // Bez slugu niet adresy; bez mena a mesta niet čo ukázať.
  const platni = treneri.filter((c) => c && c.slug && /^[a-z0-9][a-z0-9-]*$/.test(String(c.slug)) && c.name && c.city);
  const preskocene = treneri.length - platni.length;
  if (preskocene > 0) console.warn(`Preskočených ${preskocene} trénerov bez slugu / mena / mesta.`);

  // Bez `sports` (starí tréneri spred migrácie 336, alebo neznáme kódy) je
  // jediný šport tenis — `sportyOf` túto normalizáciu robí pri každom čítaní,
  // tu sa dorába len samotné pole na objekte, nech ho vidí aj `coach.sports`.
  for (const c of platni) c.sports = sportyOf(c);

  // Deterministické poradie: overení hore, potom hodnotenie, počet hodnotení
  // a nakoniec meno. `localeCompare` s pevným locale, nie podľa prostredia.
  const zorad = (a, b) =>
    (b.verified ? 1 : 0) - (a.verified ? 1 : 0)
    || (Number(b.avg_rating) || 0) - (Number(a.avg_rating) || 0)
    || (Number(b.review_count) || 0) - (Number(a.review_count) || 0)
    || String(a.name).localeCompare(String(b.name), 'sk')
    || String(a.slug).localeCompare(String(b.slug), 'sk');
  platni.sort(zorad);

  // ── Fotky ────────────────────────────────────────────────────────────────
  for (const coach of platni) {
    const dir = path.join(ROOT, 't', coach.slug);
    coach.fotoSubor = null;
    if (coach.photo_path && !fixture) {
      const ok = await stiahniFotku({
        url, key, photoPath: coach.photo_path,
        cielovySubor: path.join(dir, 'foto.jpg'),
        updatedAt: coach.updated_at,
      });
      if (ok) coach.fotoSubor = 'foto.jpg';
    } else if (coach.photo_path && fixture) {
      // Pri fixture sa nesťahuje; ak fotka na disku je (z predošlého behu), použije sa.
      if (fs.existsSync(path.join(dir, 'foto.jpg'))) coach.fotoSubor = 'foto.jpg';
    }

    const reviews = Array.isArray(coach.reviews) ? coach.reviews.slice(0, 6) : [];
    coach.reviews = reviews;
    for (let i = 0; i < reviews.length; i++) {
      const r = reviews[i];
      r.fotoSubor = null;
      const meno = `r${i + 1}.jpg`;
      if (r.photo_path && !fixture) {
        const ok = await stiahniFotku({
          url, key, photoPath: r.photo_path,
          cielovySubor: path.join(dir, meno),
          updatedAt: coach.updated_at,
        });
        if (ok) r.fotoSubor = meno;
      } else if (r.photo_path && fixture && fs.existsSync(path.join(dir, meno))) {
        r.fotoSubor = meno;
      }
    }
  }

  // ── Obrázky do správy ────────────────────────────────────────────────────
  // `sharp` je jediná závislosť. Keď chýba (nespravený `npm ci`), stránky sa
  // vygenerujú ako doteraz — og:image je potom fotka, alebo logo.
  let vyrobOg = null;
  try {
    ({ vyrobOg } = await import('./og-obrazok.mjs'));
  } catch (e) {
    console.warn(`! sharp nie je k dispozícii, obrázky do správy sa nerobia: ${e.message.split('\n')[0]}`);
  }
  const ukazkaDir = argHodnota('--og-ukazka');
  const ukazkySFotkou = { s: false, bez: false };
  if (vyrobOg) {
    for (const coach of platni) {
      coach.ogSubor = null;
      try {
        const og = await ogProTrenera(vyrobOg, coach);
        coach.ogSubor = og.subor;
        // Ukážky pre návrh: prvý tréner s fotkou a prvý bez nej, ako PNG.
        const kluc = coach.fotoSubor ? 's' : 'bez';
        if (ukazkaDir && !ukazkySFotkou[kluc]) {
          ukazkySFotkou[kluc] = true;
          fs.mkdirSync(path.resolve(ukazkaDir), { recursive: true });
          await og.pipeline.png().toFile(path.resolve(ukazkaDir, `og-ukazka-${coach.slug}.png`));
        }
      } catch (e) {
        console.warn(`  ! og obrázok ${coach.slug}: ${e.message}`);
      }
    }
  }

  // ── Mestá ────────────────────────────────────────────────────────────────
  const mestaMap = new Map();
  for (const coach of platni) {
    const slug = slugify(coach.city_key || coach.city);
    if (!slug) continue;
    coach.mestoSlug = slug;
    if (!mestaMap.has(slug)) mestaMap.set(slug, { slug, name: coach.city, coaches: [] });
    mestaMap.get(slug).coaches.push(coach);
  }
  const mesta = [...mestaMap.values()]
    .map((m) => ({ ...m, count: m.coaches.length }))
    .filter((m) => m.count > 0)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'sk'));

  // Športy prítomné v jednotlivých mestách a celkovo — pre chipy vo filtri
  // a pre to, ktoré `treneri/<sport>/` stránky vôbec dáva zmysel generovať.
  const sportyPoMeste = new Map();
  for (const coach of platni) {
    if (!sportyPoMeste.has(coach.mestoSlug)) sportyPoMeste.set(coach.mestoSlug, new Set());
    for (const s of coach.sports) sportyPoMeste.get(coach.mestoSlug).add(s);
  }
  const sportyGlobalne = SPORT_ORDER.filter((s) => platni.some((c) => c.sports.includes(s)));
  // Počty pri čipoch športov: koľko trénerov má šport v danom rozsahu
  // (všetci, alebo jedno mesto). Kľúč '*' je počet všetkých v rozsahu.
  const pocetPodlaSportu = (zoznam) => {
    const m = new Map([['*', zoznam.length]]);
    for (const c of zoznam) for (const sp of c.sports) m.set(sp, (m.get(sp) || 0) + 1);
    return m;
  };
  const poctyGlobalne = pocetPodlaSportu(platni);

  // Tréneri a mestá pre každý šport — `treneri/<sport>/` a `treneri/<sport>/<mesto>/`.
  const sportMestaMap = new Map(); // sport -> Map(citySlug -> {slug, name, coaches})
  for (const coach of platni) {
    for (const s of coach.sports) {
      if (!sportMestaMap.has(s)) sportMestaMap.set(s, new Map());
      const m = sportMestaMap.get(s);
      if (!m.has(coach.mestoSlug)) m.set(coach.mestoSlug, { slug: coach.mestoSlug, name: coach.city, coaches: [] });
      m.get(coach.mestoSlug).coaches.push(coach);
    }
  }

  // ── Skupiny ──────────────────────────────────────────────────────────────
  //
  // Bez mesta a názvu niet čo ukázať; bez `city_key` by skupina nemala kam
  // patriť. Sport, ktorý generátor nepozná, sa berie ako tenis — rovnaká
  // úvaha ako pri trénerovi bez `sports`.
  const skupiny = skupinySurove.filter((g) => g && g.name && g.city && slugify(g.city_key || g.city));

  // ── Fotky partií ───────────────────────────────────────────────────────
  // Rovnaký sťahovač ako pri trénerovi: privátne vedierko, len keď je súbor
  // na disku starší než záznam. Ukladá sa pod id partie, nie pod názov — názov
  // sa mení, id nie, a starý súbor by inak zostal ležať.
  for (const g of skupiny) {
    g.fotoSubor = null;
    if (!g.photo_path) continue;
    const subor = `${g.id}.jpg`;
    const ciel = path.join(ROOT, 'skupiny', 'foto', subor);
    if (fixture) {
      if (fs.existsSync(ciel)) g.fotoSubor = subor;
      continue;
    }
    const ok = await stiahniFotku({ url, key, photoPath: g.photo_path, cielovySubor: ciel, updatedAt: g.updated_at });
    if (ok) g.fotoSubor = subor;
  }
  // Fotka organizátora — pod jeho id s predponou, nech sa nepletie s fotkou
  // partie a nech ju viac partií jedného človeka stiahne len raz.
  for (const g of skupiny) {
    g.orgFotoSubor = null;
    if (!g.organizer_photo_path || !g.organizer_id) continue;
    const subor = `org-${g.organizer_id}.jpg`;
    const ciel = path.join(ROOT, 'skupiny', 'foto', subor);
    if (fixture) {
      if (fs.existsSync(ciel)) g.orgFotoSubor = subor;
      continue;
    }
    const ok = await stiahniFotku({ url, key, photoPath: g.organizer_photo_path, cielovySubor: ciel, updatedAt: g.organizer_photo_updated_at });
    if (ok) g.orgFotoSubor = subor;
  }
  const preskoceneSkupiny = skupinySurove.length - skupiny.length;
  if (preskoceneSkupiny > 0) console.warn(`Preskočených ${preskoceneSkupiny} skupín bez mena alebo mesta.`);
  for (const g of skupiny) {
    g.mestoSlug = slugify(g.city_key || g.city);
    if (!SPORT_NAZOV[g.sport]) g.sport = 'tennis';
  }

  const skupinyMestaMap = new Map();
  for (const g of skupiny) {
    if (!skupinyMestaMap.has(g.mestoSlug)) {
      skupinyMestaMap.set(g.mestoSlug, { slug: g.mestoSlug, name: g.city, skupiny: [] });
    }
    skupinyMestaMap.get(g.mestoSlug).skupiny.push(g);
  }
  // Poradie ako v RPC (349): najbližší termín hore, skupina bez termínu na
  // koniec, pri zhode podľa názvu. Mestá podľa počtu skupín, potom abecedne —
  // rovnako ako pri trénerov.
  const casTerminu = (g) => {
    const t = Date.parse(g.next_starts_at || '');
    return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
  };
  for (const m of skupinyMestaMap.values()) {
    m.skupiny.sort((a, b) =>
      casTerminu(a) - casTerminu(b) || String(a.name).localeCompare(String(b.name), 'sk'));
  }
  const mestaSkupin = [...skupinyMestaMap.values()]
    .sort((a, b) => b.skupiny.length - a.skupiny.length || a.name.localeCompare(b.name, 'sk'));
  const mestaSoSkupinami = new Set(mestaSkupin.map((m) => m.slug));
  const mestaSTrenermi = new Set(mesta.map((m) => m.slug));

  // ── Generovanie ──────────────────────────────────────────────────────────
  const ctx = { appStore: APP_STORE, playStore: PLAY_STORE };
  let zmenene = 0;
  const zive = new Set(platni.map((c) => c.slug));

  for (const coach of platni) {
    if (zapis(path.join('t', coach.slug, 'index.html'), strankaTrenera(coach, ctx))) zmenene++;
  }

  const vsetkyMesta = mesta.map(({ slug, name, count }) => ({ slug, name, count }));
  if (zapis(path.join('treneri', 'index.html'),
    strankaZoznamu({
      mesto: null, sport: null, coaches: platni, ostatneMesta: vsetkyMesta,
      sportyVScope: sportyGlobalne, sportPocty: poctyGlobalne, skupinyMesta: mestaSoSkupinami,
    }))) zmenene++;

  for (const m of mesta) {
    const sportyMesta = SPORT_ORDER.filter((s) => sportyPoMeste.get(m.slug)?.has(s));
    if (zapis(path.join('treneri', m.slug, 'index.html'),
      strankaZoznamu({
        mesto: m, sport: null, coaches: m.coaches, ostatneMesta: vsetkyMesta,
        sportyVScope: sportyMesta, sportPocty: pocetPodlaSportu(m.coaches), skupinyMesta: mestaSoSkupinami,
      }))) zmenene++;
  }

  // Adresáre podľa športu — len tie, kde je aspoň jeden tréner.
  const sportyStranky = []; // { sport, slug, mesta: [{slug,name,count}] } — pre sitemapu a upratovanie
  for (const sport of sportyGlobalne) {
    const cityMap = sportMestaMap.get(sport);
    const sportCoaches = platni.filter((c) => c.sports.includes(sport));
    const sportMesta = [...cityMap.values()]
      .map((m) => ({ ...m, count: m.coaches.length }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'sk'));
    const sportSlug = SPORT_SLUG[sport];
    sportyStranky.push({ sport, slug: sportSlug, mesta: sportMesta.map(({ slug, name, count }) => ({ slug, name, count })) });

    if (zapis(path.join('treneri', sportSlug, 'index.html'),
      strankaZoznamu({
        mesto: null, sport, coaches: sportCoaches,
        ostatneMesta: sportMesta.map(({ slug, name, count }) => ({ slug, name, count })),
        sportyVScope: sportyGlobalne, sportPocty: poctyGlobalne, skupinyMesta: mestaSoSkupinami,
      }))) zmenene++;

    for (const m of sportMesta) {
      const sportyVMesteScope = SPORT_ORDER.filter((s) => sportyPoMeste.get(m.slug)?.has(s));
      if (zapis(path.join('treneri', sportSlug, m.slug, 'index.html'),
        strankaZoznamu({
          mesto: m, sport, coaches: m.coaches,
          ostatneMesta: sportMesta.map(({ slug, name, count }) => ({ slug, name, count })),
          sportyVScope: sportyVMesteScope,
          sportPocty: pocetPodlaSportu(mestaMap.get(m.slug)?.coaches ?? m.coaches),
          skupinyMesta: mestaSoSkupinami,
        }))) zmenene++;
    }
  }

  // Skupiny. Stránka `skupiny/` vzniká VŽDY, aj keď skupina zatiaľ nie je
  // žiadna: odkazuje na ňu hlavička, pätička aj hlavná stránka a 404 by z toho
  // spravila chybu webu, nie prázdny zoznam.
  if (zapis(path.join('skupiny', 'index.html'),
    strankaSkupin({ mesto: null, mestaPodla: mestaSkupin, maTrenerov: false }))) zmenene++;

  for (const m of mestaSkupin) {
    if (zapis(path.join('skupiny', m.slug, 'index.html'),
      strankaSkupin({
        mesto: { slug: m.slug, name: m.name },
        mestaPodla: mestaSkupin,
        maTrenerov: mestaSTrenermi.has(m.slug),
      }))) zmenene++;
  }

  // ── Mestá ────────────────────────────────────────────────────────────────
  // Stránka mesta vzniká tam, kde je aspoň jeden tréner alebo jedna partia.
  const hubMap = new Map();
  for (const m of mesta) hubMap.set(m.slug, { slug: m.slug, name: m.name, coaches: m.coaches, skupiny: [] });
  for (const m of mestaSkupin) {
    if (!hubMap.has(m.slug)) hubMap.set(m.slug, { slug: m.slug, name: m.name, coaches: [], skupiny: [] });
    hubMap.get(m.slug).skupiny = m.skupiny;
  }
  const mestaHub = [...hubMap.values()]
    .sort((a, b) => (b.coaches.length + b.skupiny.length) - (a.coaches.length + a.skupiny.length)
      || a.name.localeCompare(b.name, 'sk'));
  for (const m of mestaHub) {
    if (zapis(path.join('mesta', m.slug, 'index.html'),
      strankaMesta({ mesto: m, coaches: m.coaches, skupiny: m.skupiny, maChat: chatyMiest.has(m.slug) }))) zmenene++;
  }
  if (zapis(path.join('mesta', 'index.html'), strankaZoznamuMiest(mestaHub))) zmenene++;
  if (zapis('404.html', stranka404())) zmenene++;
  if (zapis(path.join('pre-trenerov', 'index.html'),
    strankaPreTrenerov({ pocetTrenerov: platni.length, pocetMiest: mesta.length }))) zmenene++;

  // ── Sitemap ──────────────────────────────────────────────────────────────
  const den = (iso) => {
    const t = Date.parse(iso || '');
    return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
  };
  const najnovsi = platni.reduce((acc, c) => {
    const d = den(c.updated_at);
    return d && (!acc || d > acc) ? d : acc;
  }, null);
  // Skupiny majú vlastný `lastmod`: keď pribudne skupina, stránka trénerov sa
  // nezmenila a naopak. `created_at` je jediný dátum, ktorý RPC vydáva.
  const najnovsiaSkupina = skupiny.reduce((acc, g) => {
    const d = den(g.created_at);
    return d && (!acc || d > acc) ? d : acc;
  }, null);
  const polozka = (loc, lastmod, priority) =>
    `  <url>\n    <loc>${loc}</loc>\n${lastmod ? `    <lastmod>${lastmod}</lastmod>\n` : ''}    <priority>${priority}</priority>\n  </url>`;
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${[
    polozka(`${WEB_ORIGIN}/`, najnovsi, '1.0'),
    polozka(`${WEB_ORIGIN}/treneri/`, najnovsi, '0.9'),
    polozka(`${WEB_ORIGIN}/mesta/`, najnovsi, '0.9'),
    ...mestaHub.map((m) => polozka(`${WEB_ORIGIN}/mesta/${m.slug}/`, najnovsi, '0.9')),
    polozka(`${WEB_ORIGIN}/pre-trenerov/`, najnovsi, '0.8'),
    // Univerzálna stránka na stiahnutie. Statická, takže `lastmod` má taký istý
    // ako domovská — iný dátum by generátor nemal odkiaľ vziať.
    polozka(`${WEB_ORIGIN}/stiahnut/`, najnovsi, '0.8'),
    // Stránka s propagačným videom (odkaz z mailov a príspevkov). Tiež
    // statická, takže dátum má z toho istého zdroja.
    polozka(`${WEB_ORIGIN}/video/`, najnovsi, '0.7'),
    ...mesta.map((m) => polozka(`${WEB_ORIGIN}/treneri/${m.slug}/`, najnovsi, '0.8')),
    ...sportyStranky.map((s) => polozka(`${WEB_ORIGIN}/treneri/${s.slug}/`, najnovsi, '0.75')),
    ...sportyStranky.flatMap((s) => s.mesta.map((m) =>
      polozka(`${WEB_ORIGIN}/treneri/${s.slug}/${m.slug}/`, najnovsi, '0.7'))),
    polozka(`${WEB_ORIGIN}/skupiny/`, najnovsiaSkupina || najnovsi, '0.8'),
    ...mestaSkupin.map((m) => polozka(`${WEB_ORIGIN}/skupiny/${m.slug}/`, najnovsiaSkupina || najnovsi, '0.7')),
    ...platni.map((c) => polozka(`${WEB_ORIGIN}/t/${c.slug}/`, den(c.updated_at), '0.7')),
  ].join('\n')}
</urlset>
`;
  if (zapis('sitemap.xml', sitemap)) zmenene++;

  // ── GitHub Pages a hlboké odkazy ─────────────────────────────────────────
  // Bez `.nojekyll` Jekyll priečinky začínajúce bodkou nepublikuje a
  // `.well-known/` by na webe vôbec nebolo — hlboké odkazy by tíško nefungovali.
  if (zapis('.nojekyll', '')) zmenene++;

  // Hlboké odkazy, ktoré má otvárať APPKA. `/stiahnut/` a `/` tu zámerne nie sú:
  // tie majú zostať na webe — kto ich otvorí, appku ešte len hľadá.
  // Cesty: profil trénera, pozvánka (`/i/`), pozvánka do partie (`/g/`).
  const aasa = {
    applinks: { apps: [], details: [{ appID: APPLE_APP_ID, paths: ['/t/*', '/i/*', '/g/*'] }] },
  };
  if (zapis(path.join('.well-known', 'apple-app-site-association'), `${JSON.stringify(aasa, null, 2)}\n`)) zmenene++;

  // Odtlačok podpisového kľúča sa dá získať len z EAS (`eas credentials`) —
  // do repa ho generátor nemá odkiaľ vziať, preto placeholder. Kým tam je
  // „DOPLNIT", Android hlboké odkazy na `/t/*` neoveria a otvoria sa v prehliadači.
  // Súbor musí zostať čistým Digital Asset Links statementom — overovač Googlu
  // cudzie kľúče neznáša, takže poznámka je v README a vo výpise, nie tu.
  const assetlinks = [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: ANDROID_PACKAGE,
      sha256_cert_fingerprints: ['DOPLNIT'],
    },
  }];
  if (zapis(path.join('.well-known', 'assetlinks.json'), `${JSON.stringify(assetlinks, null, 2)}\n`)) zmenene++;

  // ── Upratovanie ──────────────────────────────────────────────────────────
  const zmazaniTreneri = zmazStareStranky(zive);
  // `treneri/` obsahuje mestá aj adresáre športov na tej istej úrovni —
  // priečinok, ktorý nie je ani jedno z toho (šport bez trénera, mesto bez
  // trénera), sa zmaže tu; podmestá vnútri žijúcich športov sa upracú zvlášť.
  const ziveVTreneri = new Set([...mesta.map((m) => m.slug), ...sportyStranky.map((s) => s.slug)]);
  const zmazaneMesta = zmazNezive(path.join(ROOT, 'treneri'), ziveVTreneri);
  for (const s of sportyStranky) {
    const zmazane = zmazNezive(path.join(ROOT, 'treneri', s.slug), new Set(s.mesta.map((m) => m.slug)));
    zmazaneMesta.push(...zmazane.map((m) => `${s.slug}/${m}`));
  }

  const zmazaneHuby = zmazNezive(path.join(ROOT, 'mesta'), new Set(mestaHub.map((m) => m.slug)));
  zmazaneMesta.push(...zmazaneHuby.map((m) => `mesta/${m}`));

  // `foto/` nie je mesto: sú v ňom fotky partií (pod id). Upratovanie by ho
  // zmazalo hneď po stiahnutí — stalo sa 20. 9. 2026, karta odkazovala na
  // súbor, ktorý na webe nebol.
  const zmazaneMestaSkupin = zmazNezive(path.join(ROOT, 'skupiny'), new Set([...mestaSoSkupinami, 'foto']));
  // Fotky partií, ktoré už nie sú verejné, nech neležia na webe donekonečna.
  const fotoDir = path.join(ROOT, 'skupiny', 'foto');
  if (fs.existsSync(fotoDir)) {
    const zive = new Set([
      ...skupiny.filter((g) => g.fotoSubor).map((g) => g.fotoSubor),
      ...skupiny.filter((g) => g.orgFotoSubor).map((g) => g.orgFotoSubor),
    ]);
    for (const f of fs.readdirSync(fotoDir)) {
      if (!zive.has(f)) fs.rmSync(path.join(fotoDir, f), { force: true });
    }
    if (fs.readdirSync(fotoDir).length === 0) fs.rmdirSync(fotoDir);
  }

  // ── Dlaždice miest na hlavnej stránke ────────────────────────────────────
  // Zoznamy športov na hlavnej stránke — z katalógu appky, nech sa nerozídu
  // (17. 10. 2026 tam chýbali venčenie, turistika a paintball).
  const FARBA_KATEGORIE = { racket: '#1E9E52', team: '#1378ED', fitness: '#51E041', individual: '#F5B700', health: '#C2334B' };
  const zoznamySportov = SPORT_KATALOG.categories.slice().sort((a, b) => a.sort - b.sort).map((k, i) =>
    `      <div class="sport-list" id="sporty-${i}" hidden><span class="dot" style="background:${FARBA_KATEGORIE[k.code] || '#1E9E52'}"></span><b>${esc(k.sk)}</b>${
      SPORT_ORDER.filter((s) => SPORT_KATEGORIA[s] === k.code).map((s) => `<span class="sport-item">${esc(SPORT_NAZOV[s])}</span>`).join('')}</div>`).join('\n');
  // Chat mesta vedie na stránku mesta — mesto bez nej (chat bez trénera aj
  // partie) sa nevypisuje, odkaz by viedol na 404.
  const chatyNaIndex = mestaHub.filter((m) => chatyMiest.has(m.slug))
    .map((m) => ({ slug: m.slug, name: m.name, count: chatyMiest.get(m.slug) }))
    .sort((a, b) => b.count - a.count);

  if (dopisMestaDoIndexu({
    'sporty-zoznam': zoznamySportov,
    'mesta-chaty': dlaziceMiest(
      chatyNaIndex,
      '/mesta/',
      'Prvý chat mesta sa otvorí, keď vás v meste bude päť.',
    ),
    'mesta-treneri': dlaziceMiest(
      mesta.map(({ slug, name, count }) => ({ slug, name, count })),
      '/treneri/',
      'Mestá pribúdajú, ako sa tréneri pridávajú.',
    ),
    'mesta-skupiny': dlaziceMiest(
      mestaSkupin.map((m) => ({ slug: m.slug, name: m.name, count: m.skupiny.length })),
      '/skupiny/',
      'Prvé skupiny vznikajú v appke.',
    ),
  })) zmenene++;

  console.log(`Tréneri: ${platni.length} · mestá: ${mesta.length} · zapísaných súborov: ${zmenene}`);
  console.log(`Skupiny: ${skupiny.length} · mestá so skupinami: ${mestaSkupin.length}`);
  console.log(`Stránky miest: ${mestaHub.map((m) => m.slug).join(', ')} · s chatom: ${[...chatyMiest.keys()].join(', ') || '—'}`);
  if (zmazaniTreneri.length) console.log(`Zmazané stránky trénerov: ${zmazaniTreneri.join(', ')}`);
  if (zmazaneMesta.length) console.log(`Zmazané stránky miest: ${zmazaneMesta.join(', ')}`);
  if (zmazaneMestaSkupin.length) console.log(`Zmazané stránky miest so skupinami: ${zmazaneMestaSkupin.join(', ')}`);
  const bezOdtlacku = fs.readFileSync(path.join(ROOT, '.well-known', 'assetlinks.json'), 'utf8').includes('DOPLNIT');
  if (bezOdtlacku) {
    console.log('POZOR: .well-known/assetlinks.json má placeholder "DOPLNIT" — doplň SHA-256 odtlačok z `eas credentials`, inak Android hlboké odkazy neoverí.');
  }
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
