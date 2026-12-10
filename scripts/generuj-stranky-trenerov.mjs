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
//  robí to isté. Od 26. 11. 2026 sa kartou cez Matchball neplatí vôbec
//  (migrácia 611), takže toto číslo je presne suma, ktorú hráč trénerovi dá.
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

// Platba kartou cez Matchball je od 26. 11. 2026 vypnutá (appka
// `PLATBA_KARTOU = false`, server migrácia 611). Hráč platí trénerovi priamo,
// QR prevodom alebo v hotovosti — preto tu už nie je poplatok za kartu ani
// veta o ňom. Keby sa karta vrátila, vzorec patrí z `pricing.ts`, nie odhadom.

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

// „Koho učí", jazyky tréningu a roky praxe appka od 29. 11. 2026 nezbiera ani
// neukazuje (návrh profilu `profil-navrh.html`) — web ich preto nevypisuje.
// Kurt: na profile appky stojí len veta „Cena je za trénera. Kurt si dohodnete
// s trénerom." (sk.json `court.price_note`), a to len pri športe, kde sa
// za miesto platí (`rent_kind !== 'none'`, `hasVenueFee` v utils/sports.ts).
// Uložené `court_fee_mode` (v cene / zvlášť) sa hráčovi neukazuje.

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

// Platí sa pri športe za miesto (kurt, hala, ihrisko)? Rovnaké pravidlo ako
// `hasVenueFee` v appke: `rent_kind` z katalógu nie je 'none'.
const SPORT_PLATI_MIESTO = Object.fromEntries(SPORT_KATALOG.sports.map((s) => [s.code, (s.rent_kind || 'none') !== 'none']));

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

// Emoji v texte trénera („💪= Fitness Centrá 🏀=E-Škola") web nevypisuje —
// DESIGN.md: žiadne emoji. Znak + jeho modifikátory (výber variantu, farba
// pleti, spojovač, kláves) a hneď za ním „=" či „:", ktoré slúžili ako legenda.
const EMOJI_RE = /(?:\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}])+\s*[=:]?/gu;

/**
 * Jednoriadkový text (miesto trénera) bez emoji. Emoji uprostred často
 * oddeľovalo dve miesta, preto sa na jeho mieste nechá čiarka — „Fitness
 * Centrá, E-Škola" — okrem prípadu, keď tam čiarka už je alebo veta
 * pokračuje malým písmenom.
 */
function bezEmoji(s) {
  const kusy = String(s ?? '').split(EMOJI_RE).map((k) => k.replace(/\s+/g, ' ').trim()).filter(Boolean);
  return kusy.reduce((acc, k) => {
    if (!acc) return k;
    if (/[,;.!?·\-–]$/.test(acc) || /^[,;.!?·\-–]/.test(k) || /^\p{Ll}/u.test(k)) return `${acc} ${k}`.replace(/\s+([,;.!?])/g, '$1');
    return `${acc}, ${k}`;
  }, '');
}

/** Viacriadkový text (bio) bez emoji — riadky ostávajú, medzery sa upracú. */
function bezEmojiOdsek(s) {
  return String(s ?? '')
    .split('\n')
    .map((r) => r.replace(EMOJI_RE, ' ').replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Najviac toľko športov stojí na profile v nadpise a v štítkoch a na karte
// v zozname. Tréner s 24 športmi inak zaberie celú prvú obrazovku.
const MAX_SPORTOV = 3;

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
 * Skupina smie hrávať VIACKRÁT DO TÝŽDŇA (417, Martin 21. 9. 2026) — dni sú
 * v `weekdays`. `weekday` v tom istom objekte drží prvý z nich a je tu ako
 * záloha: skupina zapísaná pred 417 pole nemá vôbec. Čas stojí RAZ, lebo rozvrh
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
  return `${n} ${pocet(n, 'skupina', 'skupiny', 'skupín')}`;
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
    + `<path fill="#181918" d="${parts.join('')}"></path></svg>`;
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
const FAVICONY = `<link rel="icon" href="/favicon.ico?v=2612" sizes="48x48">
<link rel="icon" type="image/png" sizes="32x32" href="/icon-32.png?v=2612">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png?v=2612">
<link rel="apple-touch-icon" sizes="180x180" href="/icon-180.png?v=2612">
<meta name="theme-color" content="#0E8533">`;

// Náhľad odkazu. Jeden obrázok pre celý web — ten istý, aký má hlavná stránka.
// (Stránka trénera si ho prepíše jeho fotkou; kto fotku nemá, dostane tento.)
const OG_OBRAZOK = `${WEB_ORIGIN}/og.jpg?v=2612`;
// Rozmery obrázka do správy pre trénera — pozri `scripts/og-obrazok.mjs`.
const OG_SIRKA = 1200;
const OG_VYSKA = 630;

// Zástupná fotka sa od 29. 11. 2026 nepoužíva: bez fotky sú iniciály na mätovom
// kruhu (tréner, recenzent) alebo ikona športu (skupina), ako v appke.
// `avatar-zastupny*.webp` ostali v repe len pre staré odkazy zvonka.

const PISMO = `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Sora:wght@400;600;700;800&display=swap" rel="stylesheet">`;

/**
 * Lišta. Presne tie isté odkazy v tom istom poradí ako na domovskej stránke —
 * menu sa pri prechode na Trénerov či Skupiny nesmie meniť (Martin, 11. 9.).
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
  const akt = (co) => (co === kde ? ' aria-current="page"' : '');
  return `<div class="nav-shell">
  <nav class="nav" id="nav" aria-label="Hlavná navigácia">
    <a class="brand" href="/">
      <img class="mark" src="/logo.webp?v=2612" alt="" width="192" height="192">
      <span>Matchball</span>
    </a>
    <div class="nav-links">
      <a href="/mesta/"${akt('mesta')}>Mestá</a>
      <a href="/treneri/"${akt('treneri')}>Tréneri</a>
      <a href="/skupiny/"${akt('skupiny')}>Skupiny</a>
      <a href="/pre-trenerov/"${akt('pre-trenerov')}>Pre trénerov</a>
    </div>
    <a class="btn btn-sm nav-cta" href="/stiahnut/">Stiahnuť</a>
    <button class="nav-burger" id="burger" type="button" aria-label="Menu" aria-expanded="false" aria-controls="mobileMenu"><span></span></button>
  </nav>
</div>
<div class="mobile-menu" id="mobileMenu">
  <a href="/mesta/"${akt('mesta')}>Mestá</a>
  <a href="/treneri/"${akt('treneri')}>Tréneri</a>
  <a href="/skupiny/"${akt('skupiny')}>Skupiny</a>
  <a href="/pre-trenerov/"${akt('pre-trenerov')}>Pre trénerov</a>
  <a class="btn btn-brand" href="/stiahnut/">Stiahnuť appku</a>
</div>
<script>
(function(){
  var b=document.getElementById('burger'),m=document.getElementById('mobileMenu');
  if(!b||!m)return;
  function zavri(){b.setAttribute('aria-expanded','false');m.classList.remove('open');}
  b.addEventListener('click',function(){
    var o=!m.classList.contains('open');
    m.classList.toggle('open',o);b.setAttribute('aria-expanded',String(o));
    if(o)m.querySelector('a').focus();
  });
  m.addEventListener('click',function(e){if(e.target.closest('a'))zavri();});
  document.addEventListener('keydown',function(e){if(e.key==='Escape'&&m.classList.contains('open')){zavri();b.focus();}});
})();
</script>`;
}

const PATICKA = `<footer id="kontakt">
  <div class="wrap">
    <div class="foot-grid">
      <div>
        <a class="brand" href="/">
          <img class="mark" src="/logo.webp?v=2612" alt="" width="192" height="192" loading="lazy" decoding="async">
          <span>Matchball</span>
        </a>
        <p class="foot-slogan">Šport nás spája. My spájame vás.</p>
        <p class="foot-about">Spoluhráči, skupiny a tréneri v tvojom meste. Viac ako 40 športov a služieb, zadarmo pre hráčov aj trénerov.</p>
      </div>
      <div>
        <h3 class="foot-h">Stránka</h3>
        <div class="foot-links">
          <a href="/#spoluhraci">Spoluhráči</a>
          <a href="/#skupiny">Skupiny</a>
          <a href="/#trenerom">Pre trénerov</a>
          <a href="/#darceky">Darčeky</a>
          <a href="/treneri/">Tréneri</a>
          <a href="/video/">Video</a>
        </div>
      </div>
      <div>
        <h3 class="foot-h">Zoznamy a kontakt</h3>
        <div class="foot-links">
          <a href="/treneri/">Tréneri podľa miest</a>
          <a href="/skupiny/">Skupiny podľa miest</a>
          <a href="/stiahnut/">Stiahnuť appku</a>
          <a href="/legal/privacy.html">Ochrana osobných údajov</a>
          <a href="/legal/terms.html">Podmienky používania</a>
          <a href="mailto:support@matchballapp.com">support@matchballapp.com</a>
        </div>
      </div>
    </div>
    <div class="foot-bottom">
      <span>Matchball, Martin Mucha, Košice, Slovensko, IČO&nbsp;57&nbsp;799&nbsp;032</span>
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
  /* Tokeny ako v DESIGN.md a na hlavnej stránke (index.html). */
  --brand:#0E8533; --on-brand:#FFFFFF; --brand-text:#0B7A2D; --mint:#E3F5E8;
  --bg:#F4F5F4; --surface:#FFFFFF; --surface-alt:#EEF0EE; --line:#DFE2DF;
  --ink:#181818; --muted:#4A4D4A; --gold:#F5B700; --night:#181918;
  --r-chip:12px; --r-card:24px; --r-big:40px; --r-phone:44px;
  --max:1200px; --pad:clamp(20px,4vw,40px);
  color-scheme:light;
}
@media (prefers-color-scheme:dark){
  :root{
    --brand-text:#4ADE80; --mint:#1E3326; --bg:#181918; --surface:#232523;
    --surface-alt:#2B2D2B; --line:#343734; --ink:#FFFFFF; --muted:#B9BDB9; --gold:#FFD34D;
    color-scheme:dark;
  }
}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-behavior:smooth;scroll-padding-top:88px}
body{margin:0;background:var(--bg);color:var(--ink);font:400 17px/1.6 Sora,system-ui,-apple-system,"Segoe UI",sans-serif;
  -webkit-font-smoothing:antialiased;display:flex;flex-direction:column;min-height:100vh}
img,svg{display:block;max-width:100%}
a{color:inherit;text-decoration:none}
button{font:inherit;color:inherit}
[hidden]{display:none!important}
:focus-visible{outline:3px solid var(--brand-text);outline-offset:3px;border-radius:6px}
.on-brand :focus-visible,.cta :focus-visible,.cta-dark :focus-visible,.platby :focus-visible{outline-color:#fff}
.wrap{max-width:var(--max);margin:0 auto;padding-left:var(--pad);padding-right:var(--pad);width:100%}
h1,h2,h3{margin:0;font-weight:800;letter-spacing:-.02em;text-wrap:balance}
h1{font-size:clamp(34px,5vw,56px);line-height:1.05;letter-spacing:-.03em}
h2{font-size:clamp(26px,3.2vw,36px);line-height:1.1}
h3{font-size:20px;line-height:1.25;font-weight:700;letter-spacing:-.01em}
p{margin:0;text-wrap:pretty}
.lead{font-size:19px;line-height:1.5;color:var(--muted);max-width:34em}
.skip{position:absolute;left:-999px;top:8px;background:var(--surface);color:var(--ink);padding:10px 16px;border-radius:12px;z-index:100}
.skip:focus{left:8px}

/* Tlačidlá — rovnaké ako na hlavnej stránke */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:10px;min-height:52px;padding:0 22px;border-radius:999px;
  font:600 16px/1 Sora,sans-serif;white-space:nowrap;text-decoration:none;border:2px solid transparent;cursor:pointer;
  transition:filter .15s,background .15s}
.btn:hover{filter:brightness(.93)}
.btn-brand{background:var(--brand);color:var(--on-brand)}
.btn-line{border-color:var(--line);color:var(--ink);background:transparent}
.btn-line:hover{background:var(--surface);filter:none}
.btn-sm{min-height:42px;padding:0 18px;font-size:15px}
.btn-store{background:#fff;color:#0A5C24}
.btn-store-2{border-color:rgba(255,255,255,.55);color:#fff}
.btn-store-2:hover{background:rgba(255,255,255,.12);filter:none}
.btn svg{width:19px;height:19px;flex:0 0 19px}

/* Hlavička — svetlá sklenená pilulka s obrysom, ako na hlavnej stránke */
.nav-shell{position:sticky;top:0;z-index:50;padding:12px var(--pad) 0}
.nav{max-width:var(--max);margin:0 auto;display:flex;align-items:center;gap:16px;padding:8px 8px 8px 14px;border-radius:999px;
  background:color-mix(in srgb,var(--surface) 88%,transparent);
  backdrop-filter:saturate(1.4) blur(14px);-webkit-backdrop-filter:saturate(1.4) blur(14px);border:1px solid var(--line)}
.brand{display:inline-flex;align-items:center;gap:10px;text-decoration:none;font-weight:800;font-size:18px;letter-spacing:-.01em;min-height:44px}
.brand .mark{width:34px;height:34px}
.nav-links{display:flex;gap:4px;margin-left:auto}
.nav-links a{padding:10px 14px;border-radius:999px;text-decoration:none;font-weight:600;font-size:15px;color:var(--muted)}
.nav-links a:hover,.nav-links a[aria-current="page"]{background:var(--surface-alt);color:var(--ink)}
.nav-cta{background:var(--brand);color:#fff}
.nav-burger{display:none;width:44px;height:44px;border-radius:999px;border:1px solid var(--line);background:var(--surface);cursor:pointer;position:relative}
.nav-burger span,.nav-burger span::before,.nav-burger span::after{position:absolute;left:13px;width:18px;height:2px;background:var(--ink);content:"";transition:transform .2s}
.nav-burger span{top:21px}.nav-burger span::before{top:-6px;left:0}.nav-burger span::after{top:6px;left:0}
.nav-burger[aria-expanded="true"] span{background:transparent}
.nav-burger[aria-expanded="true"] span::before{transform:translateY(6px) rotate(45deg)}
.nav-burger[aria-expanded="true"] span::after{transform:translateY(-6px) rotate(-45deg)}
.mobile-menu{display:none;position:fixed;top:76px;left:var(--pad);right:var(--pad);z-index:49;flex-direction:column;gap:4px;padding:12px;
  border-radius:var(--r-card);background:var(--surface);border:1px solid var(--line)}
.mobile-menu.open{display:flex}
.mobile-menu a{padding:14px 16px;border-radius:14px;text-decoration:none;font-weight:600}
.mobile-menu a:hover{background:var(--surface-alt)}
.mobile-menu a[aria-current="page"]{color:var(--brand-text)}
.mobile-menu .btn{justify-content:center;margin-top:6px;color:var(--on-brand)}
.mobile-menu .btn:hover{background:var(--brand)}
@media (max-width:860px){.nav-links{display:none}.nav-burger{display:block}.nav-cta{margin-left:auto}}

/* Drobčeková navigácia */
.crumbs{display:flex;align-items:center;flex-wrap:wrap;gap:2px 8px;color:var(--muted);font-size:14px;margin:8px 0 0}
.crumbs a{display:inline-flex;align-items:center;min-height:44px;text-decoration:underline;text-decoration-color:transparent;text-underline-offset:3px}
.crumbs a:hover{color:var(--brand-text);text-decoration-color:currentColor}
.crumbs .sep{opacity:.45}
.crumbs .now{color:var(--ink);font-weight:600}

/* Prázdny stav */
.empty{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-card);padding:32px 24px;margin-bottom:64px;text-align:center}
.empty h2{font-size:clamp(24px,3vw,30px)}
.empty p{color:var(--muted);margin:10px auto 0;max-width:34rem}
.empty .row{display:flex;flex-wrap:wrap;justify-content:center;gap:10px;margin-top:22px}

/* Pätička — tmavá v oboch režimoch */
footer{margin-top:auto;background:var(--night);color:#F1F2F1;padding:64px 0 40px}
footer .brand{color:#fff}
.foot-grid{display:grid;grid-template-columns:1.4fr 1fr 1fr;gap:40px}
.foot-slogan{font-size:22px;font-weight:800;letter-spacing:-.02em;margin:18px 0 10px;line-height:1.25}
.foot-about{color:#B9BDB9;font-size:15px;max-width:30em}
.foot-h{font-size:15px;font-weight:700;margin-bottom:12px;color:#fff;letter-spacing:0;text-transform:none}
.foot-links{display:flex;flex-direction:column;gap:2px}
.foot-links a{color:#B9BDB9;text-decoration:none;font-size:15px;padding:6px 0;min-height:32px}
.foot-links a:hover{color:#fff}
footer :focus-visible{outline-color:#4ADE80}
.foot-bottom{margin-top:48px;padding-top:24px;border-top:1px solid rgba(255,255,255,.12);display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px;color:#8F948F;font-size:14px}

/* Zelená výzva — ten istý blok ako na hlavnej stránke (cta-card) */
.cta,.cta-dark{background:var(--brand);color:var(--on-brand);border-radius:var(--r-big)}
.cta h2,.cta-dark h2{color:#fff}
.cta .lead,.cta-dark .lead{color:#fff;opacity:.92}

@media (max-width:960px){.foot-grid{grid-template-columns:1fr}}
/* Na dotyk aspoň 44 px na odkaz (WCAG 2.5.8 / Apple HIG). */
@media (max-width:900px),(hover:none){.foot-links a{display:flex;align-items:center;min-height:44px;padding:0}}
@media (max-width:560px){body{font-size:16px}.lead{font-size:17px}}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*::before,*::after{transition-duration:.01ms!important;animation-duration:.01ms!important}}`;

// ═══════════════════════════════════════════════════════════════════════════
//  Stránka trénera — CSS
// ═══════════════════════════════════════════════════════════════════════════

const CSS_TRENER = `main{padding-bottom:64px}
.crumbs{margin:6px 0 16px}

/* Úvod. Na telefóne fotka a pod ňou meno, na počítači dvojstĺpec. Obal fotky
   sa pri 900 px zmení na display:contents, takže nadpis prejde do vedľajšieho
   stĺpca bez toho, aby bol v dokumente dvakrát. */
.hero{display:grid;gap:0}
.hero-photo{position:relative}
.hero-shot{position:relative;border-radius:var(--r-card);overflow:hidden;height:min(360px,86vw);background:var(--surface-alt)}
.hero-shot .foto{width:100%;height:100%;object-fit:cover;object-position:center 22%}
/* Bez fotky: iniciály na zelenom kruhu, ako v appke. */
.hero-shot.bez{height:220px;display:flex;align-items:center;justify-content:center;background:var(--mint)}
.hero-shot .inic{width:96px;height:96px;border-radius:50%;display:grid;place-items:center;
  background:var(--brand);color:var(--on-brand);font-size:2rem;font-weight:700;letter-spacing:-.02em}
.hero-cap{padding-top:20px}
.hero-cap h1{margin-bottom:6px}
.cinnost{color:var(--muted);font-size:17px;font-weight:600}
.meta{display:flex;align-items:center;flex-wrap:wrap;gap:9px;margin-top:10px;color:var(--muted);font-size:15px}
.meta .rate{display:inline-flex;align-items:center;gap:6px;color:var(--ink);font-weight:700}
.meta .rate svg{width:16px;height:16px;color:var(--brand-text)}
.meta .dot{width:4px;height:4px;border-radius:50%;background:var(--line)}
.club-line{display:flex;align-items:center;gap:8px;margin-top:16px;color:var(--muted);font-size:15px}
.club-line svg{width:16px;height:16px;flex:0 0 16px;color:var(--brand-text)}
.verified{display:inline-flex;align-items:center;gap:8px;padding:8px 15px 8px 11px;border-radius:999px;
  background:var(--mint);color:var(--brand-text);font-size:14px;font-weight:600;margin-top:16px}
.verified svg{width:16px;height:16px;flex:0 0 16px}
/* Ďalšie športy pri tréneroch s mnohými športami — zbalené za jeden štítok. */
.sporty-viac{flex:0 0 auto}
.sporty-viac[open]{flex-basis:100%}
.sporty-viac summary{list-style:none;cursor:pointer;padding:8px 15px;border-radius:999px;border:1px dashed var(--brand-text);
  color:var(--brand-text);font-size:15px;font-weight:600;min-height:40px;display:inline-flex;align-items:center}
.sporty-viac summary::-webkit-details-marker{display:none}
.sporty-viac[open] summary{display:none}
.actions{display:none;align-items:center;gap:12px;margin-top:26px}
.icon-btn{width:52px;height:52px;border-radius:50%;border:2px solid var(--line);background:transparent;
  display:grid;place-items:center;cursor:pointer;transition:filter .15s,background .15s}
.icon-btn svg{width:20px;height:20px}
.icon-btn:hover{background:var(--surface)}

.sec{margin-top:48px}
.bio{font-size:1rem;line-height:1.7;margin-top:14px;white-space:pre-line}
.sub{font-size:14px;font-weight:600;color:var(--muted);margin:28px 0 10px}
.pills{display:flex;flex-wrap:wrap;gap:8px}
.pill{padding:8px 15px;border-radius:999px;background:var(--surface);border:1px solid var(--line);font-size:15px;font-weight:600}
.pill-soft{background:var(--mint);border-color:transparent;color:var(--brand-text)}
.pill-sport{display:inline-flex;align-items:center;gap:6px}
.pill-sport svg{width:14px;height:14px;flex:0 0 14px}

.price{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-card);padding:24px 20px 20px;margin-top:16px}
.price h3{margin-bottom:2px;font-size:22px}
.price .cap{color:var(--muted);font-size:14px;margin-bottom:14px}
.prow{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 0}
.prow+.prow{border-top:1px solid var(--line)}
.prow .lab{font-weight:600;font-size:16px;line-height:1.35}
.prow .sub2{color:var(--muted);font-size:13px;line-height:1.4}
.prow .val{font-weight:800;font-size:1.06rem;letter-spacing:-.02em;text-align:right;white-space:nowrap;line-height:1.3;font-variant-numeric:tabular-nums}
.prow .val small{display:block;font-weight:600;font-size:13px;color:var(--muted);letter-spacing:0;line-height:1.35}
.price hr{border:0;border-top:1px solid var(--line);margin:14px 0 4px}
.band{display:flex;align-items:center;gap:12px;padding:10px 0}
.band .ico{width:36px;height:36px;flex:0 0 36px;border-radius:var(--r-chip);display:grid;place-items:center;background:var(--mint);color:var(--brand-text)}
.band .ico svg{width:18px;height:18px}
.band .t{font-weight:600;font-size:15px;line-height:1.3}
.band .h{color:var(--muted);font-size:13px;line-height:1.35}
.band .v{margin-left:auto;font-weight:800;font-size:15px;white-space:nowrap}
.price .btn{width:100%;margin-top:16px}
.price .foot{margin-top:10px;text-align:center;color:var(--muted);font-size:13px}

.rev-head .stars{display:flex;gap:3px;margin-bottom:10px;color:var(--brand-text)}
.rev-head .stars svg{width:19px;height:19px}
.rev-head .lead{margin-top:12px;font-size:16px}
.revs{display:grid;gap:14px;margin-top:20px}
.rev{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-card);padding:20px}
.rev .top{display:flex;align-items:center;gap:12px;margin-bottom:12px}
.rev .ava{width:44px;height:44px;flex:0 0 44px;border-radius:50%;object-fit:cover;background:var(--mint)}
.rev .ava.inic{display:grid;place-items:center;color:var(--brand-text);font-weight:700;font-size:15px}
.rev .who{font-weight:700;letter-spacing:-.01em;font-size:16px;line-height:1.3}
.rev .when{color:var(--muted);font-size:13px;line-height:1.35}
.rev .stars{display:flex;gap:2px;margin-left:auto;color:var(--brand-text)}
.rev .stars svg{width:14px;height:14px}
.rev .stars .off{color:var(--line)}
.rev p{font-size:16px;line-height:1.6}
.rev-more{margin-top:18px;display:inline-flex;align-items:center;gap:9px;color:var(--brand-text);
  font-weight:600;font-size:16px;background:none;border:0;padding:0;min-height:44px;cursor:pointer}
.rev-more:hover{text-decoration:underline;text-underline-offset:4px}
.rev-more svg{width:16px;height:16px}
.rev.viac{background:transparent;border-style:dashed}
.rev.viac h3{margin-bottom:8px}
.rev.viac p{color:var(--muted)}

/* Na telefóne ide cenník hneď za úvod — cena je to, podľa čoho sa človek rozhoduje,
   a v úvode už nie je (tá istá informácia nikdy dvakrát). */
.split{display:flex;flex-direction:column}
.split>.sec-cena{order:-1}
.cta{padding:36px 24px 32px;margin-top:48px;text-align:center}
.cta .row{display:grid;gap:10px;margin-top:22px}
.cta .row .btn{width:100%}
.qr{margin-top:24px}
.qr .box{width:152px;height:152px;margin:0 auto;background:#fff;border-radius:20px;padding:10px}
.qr .box svg{width:100%;height:100%}
.qr .cap{margin-top:10px;color:#fff;opacity:.9;font-size:14px}

/* Lepiaca lišta. Len na telefóne — na počítači tú istú dvojicu nesie úvod. */
.dock{position:fixed;left:0;right:0;bottom:0;z-index:40;background:color-mix(in srgb,var(--surface) 94%,transparent);
  backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-top:1px solid var(--line);
  padding:12px 20px calc(12px + env(safe-area-inset-bottom));display:flex;align-items:center;gap:10px}
.dock .btn-brand{flex:1}
.dock .msg{width:54px;height:54px;flex:0 0 54px;border-radius:50%;border:2px solid var(--line);
  background:transparent;display:grid;place-items:center;cursor:pointer;
  font-size:10px;font-weight:600;color:var(--muted);gap:1px;line-height:1}
.dock .msg svg{width:19px;height:19px;color:var(--ink)}
body{padding-bottom:92px}

@media (min-width:900px){
  body{padding-bottom:0}
  .dock{display:none}
  main{padding-bottom:96px}
  .crumbs{margin:24px 0 24px}
  .hero{grid-template-columns:440px 1fr;grid-template-rows:auto 1fr;gap:0 56px;padding-bottom:96px;align-items:start}
  .hero-photo{display:contents}
  .hero-shot{grid-column:1;grid-row:1 / span 2;height:440px;border-radius:var(--r-big)}
  .hero-shot.bez{height:440px}
  .hero-shot .inic{width:168px;height:168px;font-size:3.6rem}
  .hero-cap{grid-column:2;grid-row:1;padding-top:6px}
  .hero-cap h1{margin-bottom:10px}
  .cinnost{font-size:19px}
  .hero-body{grid-column:2;grid-row:2}
  .meta{font-size:17px;gap:12px}
  .meta .rate svg{width:19px;height:19px}
  .club-line{margin-top:12px;font-size:17px}
  .verified{font-size:15px;margin-top:20px}
  .actions{display:flex}
  .split{display:grid;grid-template-columns:1fr 396px;gap:56px;align-items:start;padding-bottom:96px}
  .split>.sec-cena{order:0}
  .sec{margin-top:0}
  .bio{font-size:1.06rem;margin-top:18px;max-width:34rem}
  .sub{margin:36px 0 12px}
  .price{padding:28px 28px 26px;margin-top:0}
  .price .cap{margin-bottom:20px}
  .prow{padding:13px 0}
  .band{padding:12px 0}
  .price .btn{margin-top:20px}
  .revs{grid-template-columns:repeat(3,1fr);gap:20px;margin-top:32px}
  .rev{padding:24px}
  .rev-head{display:flex;align-items:flex-end;justify-content:space-between;gap:24px}
  .rev-head .stars svg{width:22px;height:22px}
  .rev-head .lead{max-width:22rem;text-align:right;margin-top:0}
  .cta{margin-top:96px;padding:56px;display:grid;grid-template-columns:1fr auto;gap:56px;align-items:center;text-align:left}
  .cta h2{max-width:16ch}
  .cta .lead{margin-top:16px}
  .cta .row{display:flex;flex-wrap:wrap;gap:12px;margin-top:28px}
  .cta .row .btn{width:auto}
  .qr{margin-top:0}
  .qr .box{width:184px;height:184px;padding:12px}
  .qr .cap{margin-top:12px}
}
/* QR je pre toho, kto stránku číta na počítači. Na telefóne ho nemá čím naskenovať. */
@media (max-width:900px),(hover:none){.cta .qr{display:none}.cta{grid-template-columns:1fr}}

/* Okno „Otvoriť v appke" (počítač) a panel obchodu (telefón) */
.ov{position:fixed;inset:0;background:rgba(24,25,24,.55);display:none;align-items:center;justify-content:center;z-index:100;padding:20px}
.ov.on{display:flex}
.modal{position:relative;width:100%;max-width:520px;background:var(--surface);border-radius:var(--r-card);
  padding:36px 24px 30px;text-align:center;max-height:calc(100vh - 40px);overflow:auto}
.modal h3{font-size:1.4rem;margin-bottom:12px}
.modal .lead{font-size:16px;margin:0 auto 22px}
.modal .row{display:grid;gap:10px;justify-content:stretch}
.modal .qrs{margin:24px auto 0;width:152px;height:152px;background:#fff;border:1px solid var(--line);border-radius:16px;padding:10px}
.modal .qrs svg{width:100%;height:100%}
.modal .qcap{margin-top:10px;color:var(--muted);font-size:14px;word-break:break-all}
.x{position:absolute;top:14px;right:14px;width:44px;height:44px;border-radius:50%;border:1px solid var(--line);
  background:var(--surface);display:grid;place-items:center;cursor:pointer}
.x:hover{background:var(--surface-alt)}
.x svg{width:17px;height:17px}
@media (min-width:640px){
  .modal{padding:44px 44px 36px}
  .modal h3{font-size:1.6rem}
  .modal .row{display:flex;gap:12px;justify-content:center}
}
.toast{position:fixed;left:50%;bottom:104px;transform:translate(-50%,14px);z-index:120;
  background:var(--night);color:#fff;padding:13px 22px;border-radius:999px;font-size:15px;font-weight:600;
  display:flex;align-items:center;gap:10px;opacity:0;pointer-events:none;transition:opacity .2s,transform .2s;
  max-width:calc(100vw - 32px)}
.toast.on{opacity:1;transform:translate(-50%,0)}
.toast svg{width:18px;height:18px;flex:0 0 18px;color:#4ADE80}
@media (min-width:900px){.toast{bottom:48px}}`;

// ═══════════════════════════════════════════════════════════════════════════
//  Stránka trénera — HTML
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Cenník pre HRÁČA — v cenách TRÉNERA, presne ako ich ukazuje appka v zozname
 * aj na profile. `pricing`/`hourly_rate` je od 340 priamo cena trénera, takže
 * sa neprepočítava nič: toľko mu hráč dá QR prevodom či v hotovosti.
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

/** sk.json `court.price_note` — len pri športe, kde sa platí za miesto. */
function kurtText(sportyKodmi, slovo = 'Kurt') {
  if (!sportyKodmi.some((k) => SPORT_PLATI_MIESTO[k])) return '';
  return `Cena je za trénera. ${velkePismeno(slovo)} si dohodnete s trénerom.`;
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
  const fotka = coach.fotoSubor ? `/t/${coach.slug}/${coach.fotoSubor}` : null;
  const maFotku = !!coach.fotoSubor;
  const hodnotenia = Array.isArray(coach.reviews) ? coach.reviews : [];
  const pocetHodnoteni = Number(coach.review_count) || 0;
  const rating = Number(coach.avg_rating) || 0;
  const sportyKodmi = sportyKodmiSkoro;
  const sportNazvy = sportyKodmi.map((k) => SPORT_NAZOV[k]);
  // Kto to poskytuje — „tréner“ pri športe, „fyzioterapeut“/„masér“/… pri službe;
  // pri kombinácii sa berie prvý kód (rovnaké poradie ako inde).
  const poskytovatel = SPORT_POSKYTOVATEL[sportyKodmi[0]] || 'tréner';
  const miestoSlovo = miestoSlovoPre(sportyKodmi);
  const kurt = sluzba ? '' : kurtText(sportyKodmiSkoro, miestoSlovo);
  // Titulok a náhľad odkazu: najviac dva športy, inak má tréner s 24 športmi
  // titulok na 300 znakov a Google ho aj tak utne.
  const sportOznacenie = spojSpojkou(sportNazvy.slice(0, 2).map((n) => n.toLowerCase()));
  // Eyebrow a popisy: pri športe „Tréning tenisu“, pri službe stací názov
  // služby samotný — „Fyzioterapia“, nie „Tréning fyzioterapie“. Najviac tri
  // športy; zvyšok je v štítkoch pod „+N ďalších“.
  const prveKody = sportyKodmi.slice(0, MAX_SPORTOV);
  const cinnost = sluzba
    ? spojSpojkou(sportNazvy.slice(0, MAX_SPORTOV))
    : `Tréning ${spojSpojkou(prveKody.map((k) => SPORT_GENITIV[k]))}`;
  const miesto = miestoTrenera(coach);

  const title = `${coach.name} – ${sportOznacenie}, ${coach.city} | Matchball`;
  const popisCasti = [
    `${coach.name} — ${cinnost.toLowerCase()} v meste ${coach.city}.`,
    miesto ? `Kde: ${miestoAMesto(coach)}.` : '',
    `Cena ${c.lacnejsiePasmo ? 'od ' : ''}${suma(c.odCena, cur).replace('\u00a0', ' ')}${sluzba ? '' : ' za hodinu'}.`,
    `${sluzba ? 'Objednáš sa' : 'Tréning si rezervuješ'} v appke Matchball.`,
  ].filter(Boolean);
  const popis = popisCasti.join(' ').slice(0, 300);

  // JSON-LD. `AggregateRating` len keď sú hodnotenia — schéma ho bez `ratingCount`
  // odmieta a Google by stránku označil za chybnú.
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Person',
    name: coach.name,
    url,
    jobTitle: sluzba ? velkePismeno(poskytovatel) : `Tréner ${spojSpojkou(prveKody.map((k) => SPORT_GENITIV[k]))}`,
    address: { '@type': 'PostalAddress', addressLocality: coach.city, addressCountry: cur === 'CZK' ? 'CZ' : 'SK' },
    ...(maFotku ? { image: `${WEB_ORIGIN}${fotka}` } : {}),
    ...(coach.bio ? { description: String(coach.bio).slice(0, 600) } : {}),
    ...(miesto ? { workLocation: { '@type': 'Place', name: miesto } } : {}),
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

  // Úvod už nemá dlaždice s cenou a počtom tréningov: cena je v Cenníku
  // a počet tréningov v riadku pod menom — tá istá informácia nikdy dvakrát.
  // Z toho istého dôvodu zmizol blok „Kde trénujem“: zopakoval by riadok
  // s miestom v úvode a adresu navyše dáta nemajú (RPC vydáva len
  // `training_location`). Keď pribudne adresa, patrí sem.

  // Štítky športov len pri viacerých športoch (jeden šport je v nadpise).
  // Prvé tri sú vidno, zvyšok sa rozbalí z „+N ďalších“.
  const stitky = sportyKodmi.length > 1
    ? `<div class="pills" style="margin-top:14px">${prveKody.map((k) => sportPillHtml(k, 'pill pill-soft pill-sport')).join('')}${sportyKodmi.length > MAX_SPORTOV
      ? `<details class="sporty-viac"><summary>+${sportyKodmi.length - MAX_SPORTOV} ďalších</summary><div class="pills">${sportyKodmi.slice(MAX_SPORTOV).map((k) => sportPillHtml(k, 'pill pill-soft pill-sport')).join('')}</div></details>`
      : ''}</div>`
    : '';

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
      </div>
      <div class="hero-cap">
        <h1>${esc(coach.name)}</h1>
        <p class="cinnost">${esc(cinnost)}${miesto ? '' : ` · ${esc(coach.city)}`}</p>
        ${meta ? `<div class="meta">${meta}</div>` : ''}
      </div>
    </div>

    <div class="hero-body">
      ${miesto ? `<div class="club-line">${IKONA.pin}${esc(miestoAMesto(coach))}</div>` : ''}
      ${stitky}
      ${coach.verified ? `<div class="verified">${IKONA.fajka}Overený ${esc(poskytovatel)}</div>` : ''}
      <div class="actions">
        <button class="btn btn-brand" type="button" data-otvor="rezervovat">${IKONA.kalendar}${sluzba ? 'Objednaj sa' : 'Rezervuj tréning'}</button>
        <button class="btn btn-line" type="button" data-otvor="sprava">${IKONA.sprava}Napíš správu</button>
        <button class="icon-btn" type="button" id="zdielat" title="Zdieľať profil" aria-label="Zdieľať profil">${IKONA.zdielat}</button>
      </div>
    </div>
  </div>

  <div class="split">
    <div>
      ${coach.bio ? `<div class="sec"><h2>O mne</h2><p class="bio">${esc(coach.bio)}</p></div>` : ''}
      ${pracovnyCas ? `<p class="sub">${sluzba ? 'Kedy ordinujem' : 'Kedy trénujem'}</p><div class="pills"><span class="pill">${pracovnyCas}</span></div>` : ''}
    </div>

    <div class="sec sec-cena">
      <div class="price">
        <h3>Cenník</h3>
        <p class="cap">${sluzba ? 'za úkon' : 'za hodinu'}</p>
        ${c.riadky.map((r) => `<div class="prow">
          <div><div class="lab">${esc(r.lab)}</div><div class="sub2">${esc(r.sub)}</div></div>
          <div class="val">${r.val}${r.small ? `<small>${r.small}</small>` : ''}</div>
        </div>`).join('\n        ')}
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
          ${r.fotoSubor
    ? `<img class="ava" src="/t/${coach.slug}/${r.fotoSubor}" alt="" width="160" height="160" loading="lazy">`
    : `<span class="ava inic" aria-hidden="true">${esc(inicialy(menoRecenzenta(r.name)))}</span>`}
          <div><div class="who">${esc(menoRecenzenta(r.name))}</div><div class="when">${esc(mesiacRok(r.created_at))}</div></div>
          <div class="stars" aria-label="${Number(r.rating) || 0} z 5">${hviezdy(Number(r.rating) || 0)}</div>
        </div>
        ${r.comment ? `<p>„${esc(r.comment)}“</p>` : ''}
      </article>`).join('\n      ')}
      ${pocetHodnoteni > hodnotenia.length ? `<div class="rev viac">
        <h3>Zvyšných ${pocetHodnoteni - hodnotenia.length} ${pocet(pocetHodnoteni - hodnotenia.length, 'hodnotenie', 'hodnotenia', 'hodnotení')}</h3>
        <p>Celé vlákna aj s odpoveďami ${sluzba ? 'poskytovateľa' : 'trénera'} nájdeš v appke.</p>
        <button class="rev-more" type="button" data-otvor="hodnotenia">Pozri si všetkých ${pocetHodnoteni} v appke${IKONA.sipka}</button>
      </div>` : ''}
    </div>
  </section>` : ''}

  <section class="cta">
    <div>
      <h2>${sluzba ? 'Objednaj sa v appke' : 'Rezervuj tréning v appke'}</h2>
      <p class="lead">Stiahni si Matchball a vyber si termín, ktorý ti sedí.</p>
      <div class="row">
        <a class="btn btn-store" href="${ctx.appStore}">${IKONA.apple}Stiahnuť pre iPhone</a>
        <a class="btn btn-store-2" href="${ctx.playStore}">${IKONA.play}Stiahnuť pre Android</a>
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
  <button class="btn btn-brand" type="button" data-otvor="rezervovat">${IKONA.kalendar}${sluzba ? 'Objednaj sa' : 'Rezervuj tréning'}</button>
  <button class="msg" type="button" data-otvor="sprava" aria-label="Napíš správu">${IKONA.sprava}<span>Napíš</span></button>
</div>

<div class="ov" id="ov" role="dialog" aria-modal="true" aria-labelledby="ov-nadpis" aria-hidden="true">
  <div class="modal">
    <button class="x" type="button" id="ov-zavriet" aria-label="Zavrieť">${IKONA.zavriet}</button>
    <h3 id="ov-nadpis">Otvoriť v appke Matchball</h3>
    <p class="lead" id="ov-text">Naskenuj kód telefónom a profil sa otvorí v appke. Ak ju ešte nemáš, pôjdeš do obchodu.</p>
    <div class="row">
      <a class="btn btn-brand" href="${ctx.appStore}">${IKONA.apple}App Store</a>
      <a class="btn btn-line" href="${ctx.playStore}">${IKONA.play}Google Play</a>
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

const CSS_ZOZNAM = `/* Filter: riadky výberu (šport, mesto) a riadok nástrojov. Čipy sú odkazy na
   hotové podstránky, takže fungujú aj bez JavaScriptu. */
.filters{display:grid;gap:14px;padding:18px 18px 16px;background:var(--surface);border:1px solid var(--line);
  border-radius:var(--r-card);margin-bottom:24px}
.frow{display:grid;gap:8px;min-width:0}
.flabel{font-size:14px;font-weight:600;color:var(--muted)}
/* Na telefóne sa čipy nelámu do troch riadkov, ale posúvajú do strany. */
.fchips{display:flex;gap:8px;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch;margin:0 -18px;padding:2px 18px}
.fchips::-webkit-scrollbar{display:none}
.fpill{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:0 16px;border-radius:999px;
  background:var(--surface);border:1px solid var(--line);font:400 15px Sora,sans-serif;color:var(--ink);
  white-space:nowrap;cursor:pointer;flex:0 0 auto}
.fpill:hover{border-color:var(--brand-text)}
.fpill svg{width:15px;height:15px;flex:0 0 15px}
.fpill .n{font-size:14px;color:var(--muted);font-variant-numeric:tabular-nums}
.fpill[aria-current="true"],.fpill[aria-pressed="true"]{background:var(--mint);border-color:var(--brand-text);font-weight:600}
.switch{width:30px;height:18px;border-radius:999px;background:var(--line);position:relative;flex:0 0 30px}
.switch::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff}
.fpill[aria-pressed="true"] .switch{background:var(--brand)}
.fpill[aria-pressed="true"] .switch::after{transform:translateX(12px)}
.ftools{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.frow+.ftools{padding-top:14px;border-top:1px solid var(--line)}
.sort-wrap{display:inline-flex;align-items:center;gap:6px;min-height:44px;padding:0 8px 0 16px;border-radius:999px;
  background:var(--surface);border:1px solid var(--line);font-size:15px;margin-left:auto}
.sort-wrap select{font:inherit;border:0;background:transparent;min-height:42px;padding:8px 4px;border-radius:999px;
  cursor:pointer;color:var(--brand-text);font-weight:600}
@media (max-width:520px){.sort-wrap .sl{display:none}.sort-wrap{padding-left:10px}}
.pocet-vysledkov{color:var(--muted);font-size:15px;margin-bottom:18px;font-variant-numeric:tabular-nums}

/* Filter trénerov: lišta s dvoma výbermi (šport, mesto) a nástrojmi. Výber je
   natívny <select> v tvare pilulky — na telefóne ho otvorí systém, klávesnicou
   sa ovláda sám. Odkazy na všetky podstránky sú dole v <details>. */
.fbar{display:flex;flex-wrap:wrap;align-items:flex-end;gap:10px;margin-bottom:24px}
.fsel{position:relative;display:flex;flex-direction:column;justify-content:center;min-height:56px;min-width:0;
  padding:7px 44px 7px 20px;border-radius:999px;background:var(--surface);border:1px solid var(--line);cursor:pointer}
.fsel:hover{border-color:var(--brand-text)}
.fsel:focus-within{outline:3px solid var(--brand-text);outline-offset:3px}
.fsel .fl{font-size:12px;font-weight:600;color:var(--muted);line-height:1.2}
.fsel select{appearance:none;-webkit-appearance:none;border:0;background:transparent;font:600 16px Sora,sans-serif;
  color:var(--ink);padding:0;margin:0;cursor:pointer;min-width:0;max-width:100%;text-overflow:ellipsis;outline:none}
.fsel select option{font-weight:400;background:var(--surface);color:var(--ink)}
.fsel::after{content:"";position:absolute;right:20px;top:50%;width:8px;height:8px;margin-top:-6px;
  border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);transform:rotate(45deg);pointer-events:none}
.fbar .fpill{min-height:56px}
.fbar .sort-wrap{min-height:56px;margin-left:auto}
.fbar .sort-wrap select{min-height:54px}
.fbar-lenoverit{margin-left:auto}
@media (max-width:520px){
  .fsel{flex:1 1 calc(50% - 5px);min-width:0;padding-left:14px;padding-right:32px}
  .fsel::after{right:14px}
  .fsel select{width:100%;font-size:15px}
  .fbar .fpill,.fbar .sort-wrap{flex:1 1 calc(50% - 5px);min-width:0;justify-content:center;margin-left:0;padding-left:12px;padding-right:12px}
  .fbar .sort-wrap select{width:100%;min-width:0}
}
/* Všetky športy a mestá — tichý zoznam odkazov (pre vyhľadávače aj pre ľudí). */
.vsetky{margin-bottom:64px;border-top:1px solid var(--line)}
.vsetky summary{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:56px;cursor:pointer;
  list-style:none;font-weight:600;font-size:16px}
.vsetky summary::-webkit-details-marker{display:none}
.vsetky summary::after{content:"";width:8px;height:8px;border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);
  transform:rotate(45deg);margin:-4px 6px 0 0;flex:0 0 8px}
.vsetky[open] summary::after{transform:rotate(-135deg);margin-top:4px}
.vsetky summary:focus-visible{outline:3px solid var(--brand-text);outline-offset:3px;border-radius:12px}
.vsetky h3{font-size:14px;font-weight:600;color:var(--muted);margin:8px 0 10px}
.vsetky ul{list-style:none;margin:0 0 20px;padding:0;display:flex;flex-wrap:wrap;gap:4px 18px}
.vsetky li a{display:inline-flex;align-items:center;min-height:44px;color:var(--ink);font-size:15px;text-decoration:none}
.vsetky li a:hover{color:var(--brand-text);text-decoration:underline}
.vsetky li a[aria-current="true"]{color:var(--brand-text);font-weight:600}
.vsetky li span{color:var(--muted);margin-left:5px;font-variant-numeric:tabular-nums}

/* Karta trénera: fotka (alebo iniciály), šport, meno, miesto, cena. Celá karta
   je jeden odkaz: nadpis má roztiahnutú klikaciu plochu. Karta nemá tieň,
   oddeľuje ju plocha a obrys. */
.grid-coaches{display:grid;grid-template-columns:repeat(auto-fill,minmax(272px,1fr));gap:20px;margin-bottom:64px}
.coach-card{position:relative;background:var(--surface);border:1px solid var(--line);border-radius:var(--r-card);
  overflow:hidden;display:flex;flex-direction:column}
.coach-card:hover{border-color:var(--brand-text)}
.coach-photo{position:relative;aspect-ratio:3/2;overflow:hidden;background:var(--mint);display:flex;align-items:center;justify-content:center}
.coach-photo .portret{width:100%;height:100%;object-fit:cover;object-position:center 22%}
.coach-photo .inic{width:88px;height:88px;border-radius:50%;display:grid;place-items:center;
  background:var(--brand);color:var(--on-brand);font-size:1.8rem;font-weight:700;letter-spacing:-.02em}
/* „Overený“ je riadok pod menom, nie odznak na fotke — na logu klubu by ho prekryl. */
.coach-overeny{display:flex;align-items:center;gap:6px;margin-top:4px;color:var(--brand-text);font-size:14px;font-weight:600}
.coach-overeny svg{width:14px;height:14px;flex:0 0 14px}
.coach-body{padding:18px 22px 22px;display:flex;flex-direction:column;flex:1}
.coach-sport{font-size:14px;font-weight:600;color:var(--brand-text);line-height:1.45;margin-bottom:6px}
/* Meno je h2 na zozname trénerov a h3 pod nadpisom sekcie na stránke mesta. */
.coach-card :is(h2,h3){font-size:20px;line-height:1.25;font-weight:700;letter-spacing:-.01em}
.coach-card :is(h2,h3) a::after{content:"";position:absolute;inset:0;z-index:1}
.coach-card :is(h2,h3) a:focus-visible{outline:none}
.coach-card:has(:is(h2,h3) a:focus-visible){outline:3px solid var(--brand-text);outline-offset:3px}
.coach-meta{margin-top:6px;color:var(--muted);font-size:15px;line-height:1.5}
.coach-meta b{color:var(--ink);font-weight:600}
.coach-meta .hv{color:var(--brand-text)}
.coach-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:auto;padding-top:16px}
.coach-body>.coach-foot{border-top:1px solid var(--line)}
.coach-body>:nth-last-child(2){margin-bottom:18px}
.coach-price b{font-size:1.2rem;font-weight:800;color:var(--ink);letter-spacing:-.02em;white-space:nowrap;font-variant-numeric:tabular-nums}
.coach-price span{display:block;color:var(--muted);font-size:13px;margin-top:1px}
.coach-card:hover .coach-foot .btn{filter:brightness(.93)}
.prazdno{padding:0 0 44px;color:var(--muted)}

.cities-block{margin-bottom:64px}
.cities-block h2{font-size:22px;margin-bottom:16px}
.cities-pills{display:flex;flex-wrap:wrap;gap:8px}
/* Čip mesta — ako na hlavnej stránke */
.city-chip{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:0 16px;border-radius:var(--r-chip);
  background:var(--mint);text-decoration:none;font-weight:600;font-size:15px}
.city-chip span{color:var(--brand-text);font-weight:700}
.city-chip:hover{filter:brightness(.96)}

/* Krížový odkaz medzi trénermi a skupinami — druhá polovica tej istej otázky. */
.krizom{display:flex;align-items:center;gap:14px;margin-bottom:64px;padding:20px 22px;
  background:var(--surface);border:1px solid var(--line);border-radius:var(--r-card)}
.krizom:hover{border-color:var(--brand-text)}
.krizom .txt{flex:1 1 auto}
.krizom .txt b{display:block;font-weight:700;font-size:17px;letter-spacing:-.01em}
.krizom .txt span{color:var(--muted);font-size:15px}
.krizom .sip{flex:0 0 44px;width:44px;height:44px;border-radius:50%;display:flex;align-items:center;justify-content:center;
  background:var(--mint);color:var(--brand-text)}
.krizom .sip svg{width:18px;height:18px}

/* Ako to funguje — tri kroky pod zoznamom, bez číslovania. */
.kroky{margin-bottom:64px}
.kroky h2{margin-bottom:20px}
.kroky ol{list-style:none;margin:0;padding:0;display:grid;gap:12px}
.kroky li{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-card);padding:22px 24px 24px}
.kroky b{display:block;font-size:20px;font-weight:700;letter-spacing:-.01em;line-height:1.25}
.kroky p{color:var(--muted);font-size:16px;margin-top:8px}

/* Zelená výzva dole (rovnaká ako cta-card na hlavnej stránke) */
.cta-dark{padding:36px 24px;display:flex;flex-direction:column;gap:24px;margin-bottom:64px}
.cta-dark-text{max-width:34rem}
.cta-dark-text .lead{margin-top:12px}
.cta-dark-actions{display:grid;gap:10px;flex:0 0 auto}
.cta-dark-note{color:#fff;opacity:.92;font-size:15px;margin-top:14px}

@media (min-width:900px){
  .filters{padding:20px 24px;margin-bottom:32px;gap:16px}
  .fbar{margin-bottom:32px;gap:12px}
  .vsetky{margin-bottom:96px}
  .frow{grid-template-columns:5.5rem 1fr;align-items:center;gap:12px}
  .fchips{flex-wrap:wrap;overflow:visible;margin:0;padding:0}
  .grid-coaches{grid-template-columns:repeat(3,1fr);gap:24px;margin-bottom:96px}
  .kroky,.cities-block,.krizom{margin-bottom:96px}
  .kroky ol{grid-template-columns:repeat(3,1fr);gap:20px}
  .cta-dark{flex-direction:row;align-items:center;justify-content:space-between;gap:40px;padding:64px 72px;margin-bottom:96px}
  .cta-dark-actions{display:flex;gap:12px}
  .empty{padding:48px 40px;margin-bottom:96px}
}`;

// ═══════════════════════════════════════════════════════════════════════════
//  Hlavička zoznamu — zelený panel s jednou snímkou appky
//
//  Rovnaká tvár ako hlavná stránka (DESIGN.md): plocha `--brand`, polomer 40,
//  biely nadpis a jedna veta, vedľa skutočná snímka appky 2.0 v naklonenom
//  iPhone. Telefón vybieha za spodný okraj panela, na telefóne je menší
//  a orezaný. Používajú ju všetky zoznamy: tréneri, skupiny, mestá.
// ═══════════════════════════════════════════════════════════════════════════

const CSS_HLAVA_ZOZNAMU = `.lhead{display:grid;grid-template-columns:minmax(0,1fr);background:var(--brand);color:var(--on-brand);
  border-radius:var(--r-big);overflow:hidden;overflow:clip;isolation:isolate;margin:4px 0 32px}
.lhead-text{padding:36px 24px 4px;min-width:0}
.lhead h1{color:#fff;overflow-wrap:anywhere}
.lhead .lead{color:#fff;opacity:.94;margin-top:14px;max-width:26em}
.lhead-media{position:relative;display:flex;justify-content:center;align-items:flex-start;height:250px;padding:28px 20px 0;
  overflow:hidden;overflow:clip}
/* Telefón — ten istý komponent ako na hlavnej stránke (index.html .phone). */
.lhead .phone{position:relative;flex:none;width:min(220px,62%);background:#0A0B0A;border-radius:44px;padding:8px;
  box-shadow:0 0 0 1.5px #5E635E,0 0 0 3px #1B1D1B,-28px 44px 60px -18px rgba(0,22,8,.55),-6px 10px 18px -6px rgba(0,22,8,.35);
  transform:perspective(1800px) rotateY(-14deg) rotateX(5deg) rotate(6deg);transform-origin:50% 35%}
.lhead .phone img{display:block;width:100%;height:auto;border-radius:36px;background:#F5F5F5}
.lhead .phone::before{content:"";position:absolute;left:-4px;top:19%;width:3px;height:6%;border-radius:2px 0 0 2px;background:#2E312E}
.lhead .phone::after{content:"";position:absolute;right:-4px;top:26%;width:3px;height:10%;border-radius:0 2px 2px 0;background:#2E312E}
.lhead :focus-visible{outline-color:#fff}
@media (min-width:900px){
  .lhead{grid-template-columns:minmax(0,1.3fr) minmax(0,.7fr);margin:8px 0 48px}
  .lhead-text{padding:64px 0 64px 64px;align-self:center}
  .lhead .lead{margin-top:18px}
  .lhead-media{height:100%;min-height:340px;max-height:400px;padding-top:48px}
  .lhead .phone{width:min(250px,82%);border-radius:50px;padding:9px}
  .lhead .phone img{border-radius:41px}
}
@media (max-width:560px){.lhead{border-radius:32px}.lhead-text{padding:32px 22px 0}}`;

/**
 * Zelená hlavička zoznamu. `obrazok` je jedna z `img/v2-*.webp` (560 px šírka,
 * výška podľa snímky), `alt` hovorí, čo je na snímke — je to obsah, nie ozdoba.
 */
function hlavickaZoznamu({ nadpis, veta, obrazok, alt, vyska = 1217 }) {
  return `<header class="lhead">
    <div class="lhead-text">
      <h1>${esc(nadpis)}</h1>
      <p class="lead">${esc(veta)}</p>
    </div>
    <div class="lhead-media">
      <div class="phone"><img src="${obrazok}" alt="${esc(alt)}" width="560" height="${vyska}" decoding="async" fetchpriority="high"></div>
    </div>
  </header>`;
}

// Snímky appky pre jednotlivé zoznamy (alt ako na hlavnej stránke).
const SNIMKA_TRENERI = { obrazok: '/img/v2-trener.webp', alt: 'Appka: profil trénerky s hodnotením, voľnými časmi a tlačidlom Rezervovať' };
const SNIMKA_SKUPINY = { obrazok: '/img/v2-skupiny.webp', alt: 'Appka: zoznam skupín v meste s najbližším termínom a voľnými miestami' };
const SNIMKA_MESTA = { obrazok: '/img/v2-ludia.webp', alt: 'Appka: ľudia v tvojom okolí s fotkou, športom a tlačidlom Pridať' };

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

function kartaTrenera(coach, nadpisTag = 'h2') {
  const cur = coach.currency === 'CZK' ? 'CZK' : 'EUR';
  const sportyKodmi = sportyOf(coach);
  const c = cennik(coach, sportyKodmi);
  const rating = Number(coach.avg_rating) || 0;
  const pocetH = Number(coach.review_count) || 0;
  const url = `/t/${coach.slug}/`;
  const maFotku = !!coach.fotoSubor;
  // Šport stojí na karte VŽDY: appka má 42 športov a „tréner" bez športu nič
  // nehovorí (kedysi sa tenis ako jediný šport nevypisoval). Je to text nad
  // menom, nie štítky — pri piatich športoch by z nich bola polovica karty.
  // Najviac tri športy a „+N“ — pri 24 športoch by ich zoznam zabral pol karty.
  const sportyText = [
    ...sportyKodmi.slice(0, MAX_SPORTOV).map((k) => SPORT_NAZOV[k]).filter(Boolean),
    ...(sportyKodmi.length > MAX_SPORTOV ? [`+${sportyKodmi.length - MAX_SPORTOV}`] : []),
  ].join(' · ');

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
        </div>
        <div class="coach-body">
          <p class="coach-sport">${esc(sportyText)}</p>
          <${nadpisTag}><a href="${url}">${esc(coach.name)}</a></${nadpisTag}>
          ${coach.verified ? `<p class="coach-overeny">${IKONA.fajka}Overený ${SPORT_POSKYTOVATEL[sportyKodmi[0]] || 'tréner'}</p>` : ''}
          <p class="coach-meta">${metaCasti.join(' · ')}</p>
          <div class="coach-foot">
            <div class="coach-price"><b>${c.lacnejsiePasmo ? 'od ' : ''}${suma(c.odCena, cur)}</b><span>${c.sluzba ? 'za úkon' : 'za hodinu'}</span></div>
            <span class="btn btn-brand btn-sm" aria-hidden="true">Pozri profil</span>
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
    ? (jeMesto ? `Tréneri ${sportGenitiv} ${vMeste(mesto)}` : `Tréneri ${sportGenitiv}`)
    : (jeMesto ? `Tréneri ${vMeste(mesto)}` : 'Tréneri');
  const title = sport
    ? (jeMesto ? `Tréneri ${sportGenitiv} ${mesto.name} | Matchball` : `Tréneri ${sportGenitiv} na Slovensku a v Česku | Matchball`)
    : (jeMesto ? `Tréneri ${mesto.name} | Matchball` : 'Tréneri na Slovensku a v Česku | Matchball');
  const popis = sport
    ? (jeMesto
      ? `${n} ${pocet(n, `tréner ${sportGenitiv}`, `tréneri ${sportGenitiv}`, `trénerov ${sportGenitiv}`)} v meste ${mesto.name}. Pozri si profily a hodnotenia a rezervuj si termín v appke Matchball.`
      : `Tréneri ${sportGenitiv}, ktorých si vieš rezervovať cez appku Matchball. Vyber si podľa mesta a hodnotenia, rezervácia trvá minútu.`)
    : (jeMesto
      ? `${n} ${pocet(n, 'tréner', 'tréneri', 'trénerov')} v meste ${mesto.name}. Pozri si profily a hodnotenia a rezervuj si termín v appke Matchball.`
      : 'Tréneri, ktorých si vieš rezervovať cez appku Matchball. Vyber si podľa športu, mesta a hodnotenia, rezervácia trvá minútu.');

  // Veta pod nadpisom. Nie je to `popis`: ten je písaný pre výsledok vo
  // vyhľadávači (kľúčové slová, celá ponuka v jednej vete), kým tu už človek
  // na stránke stojí a potrebuje počuť svoju otázku a odpoveď na ňu.
  const koho = sport ? `trénera ${sportGenitiv}` : 'trénera';
  const uvod = n > 0
    ? (jeMesto
      ? `Vyber si ${koho} ${vMeste(mesto)}. Rezervácia v appke trvá minútu.`
      : (sport
        ? `Vyber si ${koho} podľa mesta. Rezervácia v appke trvá minútu.`
        : 'Vyber si trénera podľa športu a mesta. Rezervácia v appke trvá minútu.'))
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
    .map((m) => `<a class="city-chip" href="${predpona}/${m.slug}/">${esc(m.name)} <span>${m.count}</span></a>`)
    .join('\n        ');

  // ── Filter ──────────────────────────────────────────────────────────────
  // Čipy športov: len tie, čo majú v tomto rozsahu (meste alebo celkovo)
  // aspoň jedného trénera, každý s počtom. Riadok sa kreslí, keď je z čoho
  // vyberať (aspoň dva športy), alebo keď už na stránke športu stojíme —
  // vtedy musí byť cesta späť na „Všetky". Jediný šport bez výberu NIE JE
  // filter a nekreslí sa: šport je napísaný na karte trénera.
  const pocetSportu = (k) => (sportPocty && sportPocty.get(k)) || 0;
  const hrefSportu = (k) => (jeMesto ? `/treneri/${SPORT_SLUG[k]}/${mesto.slug}/` : `/treneri/${SPORT_SLUG[k]}/`);
  const hrefVsetkySporty = jeMesto ? `/treneri/${mesto.slug}/` : '/treneri/';
  const hrefMesta = (m) => `${predpona}/${m.slug}/`;
  // V možnostiach nie sú počty: pilulka by po výbere ukazovala „Tenis (4)“.
  // Počty sú v zbalenom zozname odkazov dole.
  const moznost = (href, text, vybrane) =>
    `<option value="${href}"${vybrane ? ' selected' : ''}>${esc(text)}</option>`;
  const vyberPill = (id, popisok, moznosti) =>
    `<label class="fsel" for="${id}"><span class="fl">${popisok}</span>
      <select id="${id}" data-nav>
        ${moznosti.join('\n        ')}
      </select></label>`;
  // Výber sa kreslí, keď je z čoho vyberať (aspoň dve možnosti), alebo keď už
  // na stránke športu / mesta stojíme — vtedy musí byť cesta späť na „Všetky“.
  const sportyVyber = (sport && !sportyVScope.includes(sport)) ? [...sportyVScope, sport] : sportyVScope;
  const vyberSportu = (sportyVScope.length >= 2 || sport)
    ? vyberPill('f-sport', 'Šport', [
      moznost(hrefVsetkySporty, 'Všetky športy', !sport),
      ...sportyVyber.map((k) => moznost(hrefSportu(k), SPORT_NAZOV[k], sport === k)),
    ])
    : '';
  const vyberMesta = (ostatneMesta.length >= 2 || jeMesto)
    ? vyberPill('f-mesto', 'Mesto', [
      moznost(`${predpona}/`, 'Všetky mestá', !jeMesto),
      ...ostatneMesta.map((m) => moznost(hrefMesta(m), m.name, jeMesto && m.slug === mesto.slug)),
    ])
    : '';
  // Nástroje: prepínač „Len overení“ má zmysel, len keď niečo skryje a niečo
  // nechá; zoradenie až od dvoch kariet.
  const overenych = coaches.filter((c) => c.verified).length;
  const maPrepinac = overenych > 0 && overenych < n;
  const maZoradenie = n >= 2;
  const nastroje = [
    maPrepinac ? '<button class="fpill" type="button" id="len-overeni" aria-pressed="false"><span class="switch" aria-hidden="true"></span>Len overení</button>' : '',
    maZoradenie ? `<label class="sort-wrap"><span class="sl">Zoradiť</span>
        <select id="zoradenie" aria-label="Zoradiť">
          <option value="odporucane">Odporúčané</option>
          <option value="hodnotenie">Podľa hodnotenia</option>
          <option value="cena">Od najlacnejších</option>
          <option value="meno">Podľa mena</option>
        </select>
      </label>` : '',
  ].filter(Boolean);
  const filter = (vyberSportu || vyberMesta || nastroje.length)
    ? `<div class="fbar" role="group" aria-label="Filter trénerov">
    ${[vyberSportu, vyberMesta, ...nastroje].filter(Boolean).join('\n    ')}
  </div>`
    : '';
  // Všetky odkazy na podstránky športov a miest — zbalené, ale v HTML, aby ich
  // našli vyhľadávače aj ten, komu nejde JavaScript.
  const odkazyZoznam = (polozky) => `<ul>${polozky.join('')}</ul>`;
  const odkazSportu = (k) => `<li><a href="${hrefSportu(k)}"${sport === k ? ' aria-current="true"' : ''}>${esc(SPORT_NAZOV[k])}${pocetSportu(k) ? `<span>${pocetSportu(k)}</span>` : ''}</a></li>`;
  const odkazMesta = (m) => `<li><a href="${hrefMesta(m)}"${jeMesto && m.slug === mesto.slug ? ' aria-current="true"' : ''}>${esc(m.name)}<span>${m.count}</span></a></li>`;
  const vsetkyOdkazy = (sportyVyber.length || ostatneMesta.length)
    ? `<details class="vsetky">
    <summary>Všetky športy a mestá</summary>
    ${sportyVyber.length ? `<h3>Športy</h3>\n    ${odkazyZoznam(sportyVyber.map(odkazSportu))}` : ''}
    ${ostatneMesta.length ? `<h3>Mestá</h3>\n    ${odkazyZoznam(ostatneMesta.map(odkazMesta))}` : ''}
  </details>`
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
      ${sport || jeMesto ? '<a class="btn btn-line" href="/treneri/">Všetci tréneri</a>' : ''}
      <a class="btn btn-brand" href="/stiahnut/">Stiahnuť appku</a>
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
${CSS_HLAVA_ZOZNAMU}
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
  ${hlavickaZoznamu({ nadpis, veta: uvod, ...SNIMKA_TRENERI })}

  ${n > 0 ? `${filter}

  <p class="pocet-vysledkov"><span id="pocet-vysledkov">${n} ${pocet(n, 'tréner', 'tréneri', 'trénerov')}</span>${vyber ? ` · ${esc(vyber)}` : ''}</p>

  <div class="grid-coaches" id="mriezka">
      ${coaches.map((c) => kartaTrenera(c, 'h2')).join('\n      ')}
  </div>
  <p class="prazdno" id="ziadne" hidden>V tomto výbere nikto nie je. Skús vypnúť „Len overení“.</p>`
    : prazdny}

  ${n > 0 ? akoToFunguje([
    ['Vyber si trénera', 'Pozri si šport, mesto aj hodnotenia. Všetko vidíš hneď tu, bez appky.'],
    ['Pošli žiadosť o termín', 'V appke vyberieš deň, čas a počet hráčov. Trvá to minútu.'],
    ['Tréner potvrdí', 'Odpoveď príde hneď a termín ti naskočí v kalendári.'],
  ]) : ''}

  ${mestaPills && !vyberMesta ? `<section class="cities-block">
    <h2>Mestá</h2>
    <div class="cities-pills">
        ${mestaPills}
    </div>
  </section>` : ''}

  ${n > 0 ? vsetkyOdkazy : ''}

  ${krizovyOdkaz(
    jeMesto && skupinyMesta?.has(mesto.slug) ? `/skupiny/${mesto.slug}/` : '/skupiny/',
    jeMesto ? `Hľadáš skupinu? Pozri si skupiny ${vMeste(mesto)}` : 'Hľadáš skupinu, nie trénera?',
    'Skupiny hrávajú pravidelne a berú nových hráčov.',
  )}

  <section class="cta-dark">
    <div class="cta-dark-text">
      <h2>Rezervuj si tréning.</h2>
      <p class="lead">Stiahni si Matchball a vyber si termín, ktorý ti sedí.</p>
      <p class="cta-dark-note">Trénuješ? Založ si v appke profil a pridaj fotku alebo pár viet o sebe. Po schválení ti verejná stránka vznikne sama.</p>
    </div>
    <div class="cta-dark-actions">
      <a class="btn btn-store" href="${APP_STORE}">${IKONA.apple}Stiahnuť pre iPhone</a>
      <a class="btn btn-store-2" href="${PLAY_STORE}">${IKONA.play}Stiahnuť pre Android</a>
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
 * „Odporúčané“ je pôvodné poradie z generátora (s fotkou, overení, hodnotenie, počet,
 * meno) — drží sa v `data-poradie`, aby sa dalo vrátiť po inom zoradení.
 */
const SKRIPT_ZOZNAMU = `(function(){
  'use strict';
  [].forEach.call(document.querySelectorAll('select[data-nav]'), function(sel){
    sel.addEventListener('change', function(){ window.location.href = sel.value; });
  });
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

const CSS_SKUPINY = `.city-groups{margin-bottom:64px}
.city-groups h2{display:flex;align-items:baseline;flex-wrap:wrap;gap:10px;margin-bottom:18px}
.city-groups h2 span{font-size:15px;font-weight:600;color:var(--muted);letter-spacing:0}
.grid-groups{display:grid;grid-template-columns:repeat(auto-fill,minmax(272px,1fr));gap:20px}
.grid-groups.solo{margin-bottom:64px}
.group-card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-card);padding:20px 22px 22px;
  display:flex;flex-direction:column}
.group-sport{font-size:14px;font-weight:600;color:var(--brand-text);line-height:1.45;margin-bottom:12px}
.city-groups[hidden]{display:none}
.group-head{display:flex;align-items:center;gap:14px}
.group-head :is(h2,h3){overflow-wrap:anywhere;font-size:20px;line-height:1.25;font-weight:700;letter-spacing:-.01em}
.group-avatar{width:58px;height:58px;flex:0 0 58px;border-radius:50%;object-fit:cover;background:var(--mint)}
.group-avatar.znak{display:grid;place-items:center;color:var(--brand-text)}
.group-avatar.znak svg{width:26px;height:26px}
.group-when{margin-top:5px;color:var(--muted);font-size:15px}
.group-desc{margin-top:13px;color:var(--muted);font-size:15px;line-height:1.5}
.group-org{display:flex;align-items:center;gap:8px;margin-top:15px;color:var(--muted);font-size:14px}
.group-org img{width:24px;height:24px;flex:0 0 24px;border-radius:50%;object-fit:cover}
.group-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:auto;padding-top:16px;border-top:1px solid var(--line)}
.group-card>:nth-last-child(2){margin-bottom:18px}
.group-spots b{font-size:1.1rem;font-weight:800;color:var(--ink);letter-spacing:-.02em;white-space:nowrap;font-variant-numeric:tabular-nums}
.group-spots span{display:block;color:var(--muted);font-size:13px;margin-top:1px}

@media (min-width:900px){
  .city-groups{margin-bottom:96px}
  .grid-groups{grid-template-columns:repeat(3,1fr);gap:24px}
  .grid-groups.solo{margin-bottom:96px}
}`;

// Kde sa hrá (416, pravidlo prepísané 417). Miesto skupiny, ak ho má; inak miesto
// najbližšieho termínu; inak nič. Presne to isté pravidlo má appka
// (`utils/groupPlace.ts`), aby karta na webe a karta v Hľadať nemohli povedať dve
// rôzne veci.
//
// Prepínač „Miesto sa mení" (416) zanikol 21. 9. 2026 a s ním aj text „Mení sa ·
// najbližšie…": kto stojí pred rozhodnutím „pridám sa?", potrebuje vedieť KDE, nie
// akým pravidlom to vyšlo. Výnimka na jednom termíne skupinu nepresťahuje — miesto
// termínu hovorí len za skupinu, ktorá svoje nemá.
//
// Mapu web nekreslí a súradnice zámerne nedostáva (371), takže tu je len riadok
// karty — jedna veta o mieste, nič viac.
function miestoText(g) {
  const hala = (g.venue || '').trim();
  if (hala) return hala;
  return (g.next_venue || '').trim() || null;
}

function kartaSkupiny(g, nadpisTag = 'h3') {
  // Fotka skupiny (407), bez nej ikona športu na mätovom kruhu. Maskoti
  // (avatary zo starej zbierky) sa od 26. 11. 2026 nikde neukazujú ako
  // náhrada fotky — v appke ani tu. Organizátor len so svojou fotkou (408).
  const foto = g.fotoSubor ? `/skupiny/foto/${g.fotoSubor}` : null;
  const organizator = g.orgFotoSubor ? `/skupiny/foto/${g.orgFotoSubor}` : null;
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
    : `<span class="group-avatar znak" aria-hidden="true">${ikonaPreSport(g.sport)}</span>`}
          <div>
            <${nadpisTag}>${esc(g.name)}</${nadpisTag}>
            ${miesto ? `<p class="group-when">${miesto}</p>` : ''}
          </div>
        </div>
        ${g.description ? `<p class="group-desc">${esc(g.description)}</p>` : ''}
        ${g.organizer_first_name ? `<p class="group-org">${organizator
    ? `<img src="${organizator}" alt="" width="224" height="224" loading="lazy">` : ''}Organizuje ${esc(g.organizer_first_name)}</p>` : ''}
        <div class="group-foot">
          <div class="group-spots"><b>${clenov} ${clenovSlovo}</b><span>${miest > 0 ? `na termín ${miest} miest` : 'pridá sa, kto chce'}</span></div>
          <a class="btn btn-brand btn-sm" href="#pridat-sa">Pridať sa</a>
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
  // Nadpis hovorí to isté slovo ako appka, hlavička aj pätička: skupina.
  // `title` a `description` nižšie držia aj „sparingové skupiny" — to je
  // to, čo ľudia píšu do vyhľadávača, a stránka o ten nález prísť nemá.
  const nadpis = jeMesto ? `Skupiny ${vMeste(mesto)}` : 'Skupiny';
  const title = jeMesto
    ? `Sparingové skupiny ${mesto.name} | Matchball`
    : 'Sparingové skupiny na Slovensku a v Česku | Matchball';
  const popis = n > 0
    ? (jeMesto
      ? `${pocetSkupin(n)} v meste ${mesto.name}, ${n === 1
        ? 'ktorá hráva pravidelne a berie nových hráčov'
        : 'ktoré hrávajú pravidelne a berú nových hráčov'}. Pozri si deň, čas a úroveň — pridáš sa v appke Matchball.`
      : 'Sparingové skupiny podľa miest: tie, ktoré hrávajú pravidelne a hľadajú ďalších hráčov. Pozri si deň, čas a úroveň — pridáš sa v appke Matchball.')
    : (jeMesto
      ? `V meste ${mesto.name} zatiaľ žiadna verejná skupina nie je. Prvé skupiny vznikajú v appke Matchball.`
      : 'Sparingové skupiny hrávajú pravidelne a berú nových hráčov. Prvé skupiny vznikajú v appke Matchball.');

  // Ako pri trénerov: `popis` patrí vyhľadávaču (aj slovom „sparingové
  // skupiny", ktoré ľudia hľadajú), `uvod` človeku, ktorý už na stránke stojí.
  const uvod = n > 0
    ? (jeMesto
      ? 'Hrávajú pravidelne a berú nových hráčov. Deň, čas aj úroveň vidíš vopred.'
      : 'Hrávajú pravidelne a berú nových hráčov. Vyber si mesto a pozri sa, kedy hrajú.')
    : (jeMesto
      ? `V meste ${mesto.name} zatiaľ skupinu nemáme. Založ svoju v appke a nechaj ju nájsť ďalších hráčov.`
      : 'Skupiny tu zatiaľ len vznikajú. Založ svoju v appke a nechaj ju nájsť ďalších hráčov.');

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
          // Meno miesta najbližšieho termínu, keď ho skupina má vlastné (416):
          // `SportsEvent` je JEDEN termín, nie skupina, takže mu patrí miesto
          // toho termínu. Bez neho ostáva hala skupiny a nakoniec mesto.
          name: g.next_venue || g.venue || g.city,
          address: { '@type': 'PostalAddress', addressLocality: g.city },
        },
      };
      if (g.organizer_first_name) ev.organizer = { '@type': 'Person', name: g.organizer_first_name };
      // Udalosť bez dátumu Google odmieta („Chýbajúce pole startDate“, Search
      // Console 20. 10. 2026). Skupina bez naplánovaného termínu preto nie je
      // `SportsEvent`, ale `SportsTeam` — tím, ktorý hrá, len zatiaľ nevie kedy.
      if (!g.next_starts_at) {
        const tim = { '@type': 'SportsTeam', name: g.name, url: ev.url, location: ev.location };
        if (SPORT_NAZOV[g.sport]) tim.sport = SPORT_NAZOV[g.sport];
        if (ev.organizer) tim.founder = ev.organizer;
        return { '@type': 'ListItem', position: i + 1, item: tim };
      }
      ev.startDate = g.next_starts_at;
      // Koniec z dĺžky pravidelného termínu (recurrence start/end v minútach),
      // keď ju skupina má — Google ho odporúča.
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
      .map((m) => `<a class="city-chip" href="/skupiny/${m.slug}/">${esc(m.name)} <span>${m.skupiny.length}</span></a>`)
      .join('\n        ')
    : '';

  // Filter športu — až keď je z čoho vyberať (aspoň dva športy v rozsahu).
  // Skupina nemá vlastnú stránku ani podstránku športu, takže tu filter beží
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
    <h2>${jeMesto ? `V meste ${esc(mesto.name)} zatiaľ skupina nie je` : 'Prvé skupiny práve vznikajú'}</h2>
    <p>Skupinu si založíš v appke za minútu: názov, šport, kedy hrávate. Pozveš, s kým hrávaš, a ďalší si ťa nájdu sami.</p>
    <div class="row">
      ${jeMesto ? '<a class="btn btn-line" href="/skupiny/">Všetky skupiny</a>' : ''}
      <a class="btn btn-brand" href="/stiahnut/">Stiahnuť appku</a>
    </div>
  </section>`;

  const sekcie = jeMesto
    ? `<div class="grid-groups solo">
      ${skupiny.map((g) => kartaSkupiny(g, 'h2')).join('\n      ')}
  </div>`
    : mestaPodla.map((m) => `<section class="city-groups">
    <h2>${esc(m.name)} <span>${pocetSkupin(m.skupiny.length)}</span></h2>
    <div class="grid-groups">
      ${m.skupiny.map((g) => kartaSkupiny(g, 'h3')).join('\n      ')}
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
${CSS_HLAVA_ZOZNAMU}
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
    ${jeMesto ? `<a href="/skupiny/">Skupiny</a>
    <span class="sep" aria-hidden="true">›</span>
    <span class="now" aria-current="page">${esc(mesto.name)}</span>` : '<span class="now" aria-current="page">Skupiny</span>'}
  </nav>
  ${hlavickaZoznamu({ nadpis, veta: uvod, ...SNIMKA_SKUPINY })}

  ${n > 0 ? `${filter}
  ${sekcie}` : prazdny}

  ${n > 0 ? akoToFunguje([
    ['Nájdi skupinu', 'Pozri si deň, čas a úroveň. Hraj tam, kde ti to sadne.'],
    ['Požiadaj o členstvo', 'Organizátor žiadosť prijme a si v skupine aj v jej chate.'],
    ['Hrajte', 'Termín aj chat máte v appke na jednom mieste.'],
  ]) : ''}

  ${mestaPills ? `<section class="cities-block">
    <h2>Ďalšie mestá</h2>
    <div class="cities-pills">
        ${mestaPills}
    </div>
  </section>` : ''}

  ${krizovyOdkaz(
    jeMesto && maTrenerov ? `/treneri/${mesto.slug}/` : '/treneri/',
    jeMesto ? `Chceš sa zlepšiť? Pozri si trénerov ${vMeste(mesto)}` : 'Chceš sa zlepšiť?',
    'Tréner ti ukáže, čo v hre opraviť. Termín si rezervuješ v appke.',
  )}

  <section class="cta-dark" id="pridat-sa">
    <div class="cta-dark-text">
      <h2>${n > 0 ? 'Pridaj sa ku skupine.' : 'Založ prvú skupinu.'}</h2>
      <p class="lead">${n > 0
    ? 'Otvor v appke Hľadať › Skupiny, pošli žiadosť o členstvo a hraj.'
    : 'Otvor v appke Skupiny, založ novú a pozvi, s kým hrávaš. Ďalší si ťa nájdu sami.'}</p>
      <p class="cta-dark-note">Pridať sa je zadarmo.</p>
    </div>
    <div class="cta-dark-actions">
      <a class="btn btn-store" href="${APP_STORE}">${IKONA.apple}Stiahnuť pre iPhone</a>
      <a class="btn btn-store-2" href="${PLAY_STORE}">${IKONA.play}Stiahnuť pre Android</a>
    </div>
  </section>
</main>

${PATICKA}
${filter ? `<script>\n${SKRIPT_SKUPIN}\n</script>` : ''}
</body>
</html>
`;
}

/** Filter športu na zozname skupín: skryje karty iného športu a prázdne mestá. */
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
//  skupiny, chat mesta a športy — a odpovie na otázky, ktoré ľudia píšu do
//  vyhľadávača („koľko stojí tréner v Košiciach"). Rastie sama, ako pribúdajú
//  tréneri a skupiny; nové mesto vznikne pri prvom trénerovi alebo skupine.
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
  if (!c) return bezEmoji(p) || null;
  if (toIsteMesto(normMiesto(p), normMiesto(c))) return null;
  const slovaMesta = normMiesto(c).split(' ');
  const casti = bezEmoji(p).split(',').map((cast) => orezOddelovace(bezMestaVCasti(cast.trim(), slovaMesta))).filter(Boolean);
  return casti.length ? casti.join(', ') : null;
}

/** „NTC · Košice", alebo len „Košice". */
function miestoAMesto(coach) {
  const m = miestoTrenera(coach);
  return m ? `${m} · ${coach.city}` : String(coach.city || '');
}

const CSS_MESTO = `.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:0 0 48px}
.stat{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-card);padding:14px 16px}
.stat b{display:block;font-size:1.6rem;font-weight:800;letter-spacing:-.03em;line-height:1.1;font-variant-numeric:tabular-nums}
.stat span{color:var(--muted);font-size:14px}
.blok{margin-bottom:64px}
.blok-head{display:flex;justify-content:space-between;align-items:baseline;gap:16px;margin-bottom:20px;flex-wrap:wrap}
.blok-head a{color:var(--brand-text);font-weight:600;white-space:nowrap}
.blok-head a:hover{text-decoration:underline;text-underline-offset:4px}
.blok .grid-coaches,.blok .grid-groups{margin-bottom:0}
/* Chat mesta: tichá plocha, nie ďalšia zelená karta. */
.chat-mesta{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-big);padding:32px 24px;
  margin-bottom:64px;display:grid;gap:24px}
.chat-mesta p{color:var(--muted);margin-top:10px}
.chat-mesta .btn{margin-top:20px}
.chat-mesta ul{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.chat-mesta li{display:flex;gap:12px;align-items:flex-start;background:var(--bg);border-radius:var(--r-chip);
  padding:14px 16px;font-size:16px;line-height:1.45}
.chat-mesta li svg{width:20px;height:20px;flex:0 0 20px;color:var(--brand-text);margin-top:2px}
.sporty-mesta{display:flex;flex-wrap:wrap;gap:8px}
.faq{display:grid;gap:10px}
.faq details{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-chip);padding:16px 20px}
.faq summary{font-weight:600;cursor:pointer;list-style:none;display:flex;justify-content:space-between;gap:12px}
.faq summary::-webkit-details-marker{display:none}
.faq summary::after{content:"+";color:var(--brand-text);font-weight:700}
.faq details[open] summary::after{content:"–"}
.faq details p{color:var(--muted);margin-top:10px}
.mesta-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:16px;margin-bottom:64px}
.mesto-karta{display:block;background:var(--surface);border:1px solid var(--line);border-radius:var(--r-card);padding:20px 22px}
.mesto-karta:hover{border-color:var(--brand-text)}
.mesto-karta h2{font-size:22px;line-height:1.25}
.mesto-karta p{color:var(--muted);margin-top:6px;font-size:15px}
.mesto-karta .sp{color:var(--brand-text);font-weight:600;font-size:14px;margin-top:12px}

@media (min-width:900px){
  .stats{gap:16px;margin-bottom:64px}
  .stat{padding:18px 22px}
  .stat b{font-size:2rem}
  .stat span{font-size:15px}
  .blok{margin-bottom:96px}
  .chat-mesta{grid-template-columns:1.3fr 1fr;align-items:center;padding:48px 56px;margin-bottom:96px}
  .mesta-grid{gap:20px;margin-bottom:96px}
}`;

/** Spodná výzva s obchodmi — `#pridat-sa`, lebo tam vedie „Pridať sa" z karty skupiny. */
function vyzvaStiahnut(nadpis, veta) {
  return `<section class="cta-dark" id="pridat-sa">
    <div class="cta-dark-text">
      <h2>${esc(nadpis)}</h2>
      <p class="lead">${esc(veta)}</p>
    </div>
    <div class="cta-dark-actions">
      <a class="btn btn-store" href="${APP_STORE}">${IKONA.apple}Stiahnuť pre iPhone</a>
      <a class="btn btn-store-2" href="${PLAY_STORE}">${IKONA.play}Stiahnuť pre Android</a>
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

function faqHtml(otazky, prvaOtvorena = true) {
  return `<div class="faq">
      ${otazky.map(([q, a], i) => `<details${prvaOtvorena && i === 0 ? ' open' : ''}><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('\n      ')}
    </div>`;
}

function faqLd(otazky) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: otazky.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })),
  };
}

function strankaMesta({ mesto, coaches, skupiny, maChat }) {
  const url = `${WEB_ORIGIN}/mesta/${mesto.slug}/`;
  const kde = vMeste(mesto);
  const nT = coaches.length;
  const nS = skupiny.length;
  const sportyKody = SPORT_ORDER.filter((k) => coaches.some((c) => c.sports.includes(k)) || skupiny.some((g) => g.sport === k));
  const nSp = sportyKody.length;
  const nadpis = `Šport ${kde}`;
  const title = `Šport ${kde}: tréneri a skupiny | Matchball`;
  const casti = [];
  if (nT) casti.push(`${nT} ${pocet(nT, 'tréner', 'tréneri', 'trénerov')}`);
  if (nS) casti.push(pocetSkupin(nS));
  const popis = `${casti.join(' a ')} ${kde}${nSp ? ` — ${sportyKody.slice(0, 4).map((k) => SPORT_NAZOV[k].toLowerCase()).join(', ')}${nSp > 4 ? ' a ďalšie' : ''}` : ''}. Nájdi trénera, skupinu alebo ľudí na šport v appke Matchball, zadarmo.`;

  const otazky = [];
  // Hráč na webe o platení nečíta (Martin, 3. 12. 2026) — namiesto „Koľko
  // stojí tréner…" je otázka, ako sa k tréningu dostane.
  if (nT) otazky.push([`Ako si rezervujem tréning ${kde}?`, 'V appke vyberieš trénera, deň a čas. Tréner termín potvrdí.']);
  otazky.push([`Ako nájdem ${kde} niekoho na šport?`, `Stiahni si Matchball, vyber šport a mesto. Uvidíš trénerov, skupiny aj ľudí, ktorí hrajú to isté${maChat ? `, a môžeš napísať do chatu ${mesto.name}` : ''}. Všetko je zadarmo.`]);
  otazky.push(['Môžem založiť vlastnú skupinu?', `Áno. V appke ťukni na Založiť skupinu, vyber šport, miesto a čas. Kto sa chce pridať, pošle žiadosť a ty ho prijmeš.`]);

  const sep = '<span class="sep" aria-hidden="true">›</span>';
  const statky = [
    nT ? `<div class="stat"><b>${nT}</b><span>${pocet(nT, 'tréner', 'tréneri', 'trénerov')}</span></div>` : '',
    nS ? `<div class="stat"><b>${nS}</b><span>${pocet(nS, 'skupina', 'skupiny', 'skupín')}</span></div>` : '',
    nSp ? `<div class="stat"><b>${nSp}</b><span>${pocet(nSp, 'šport', 'športy', 'športov')}</span></div>` : '',
  ].filter(Boolean);

  const chat = maChat
    ? `<section class="chat-mesta">
    <div>
      <h2>Nájdi spoluhráča ${esc(kde)}</h2>
      <p>V appke je chat pre celé mesto. Napíš, čo hráš a kedy máš čas, a ľudia ${esc(kde)} sa ti ozvú.</p>
      <a class="btn btn-brand" href="#pridat-sa">Pridaj sa do chatu</a>
    </div>
    <ul>
      <li>${IKONA.sprava}<span>Napíš, aký šport hľadáš a kedy môžeš.</span></li>
      <li>${IKONA.kalendar}<span>Organizátor skupiny oznámi termín jedným ťuknutím.</span></li>
      <li>${IKONA.fajka}<span>Upozornenia si zapneš, len keď chceš.</span></li>
    </ul>
  </section>`
    : `<section class="chat-mesta">
    <div>
      <h2>Chat mesta sa otvorí pri piatich ľuďoch</h2>
      <p>Keď bude ${esc(kde)} v appke päť ľudí, vznikne chat pre celé mesto. Pozvi kamarátov, s ktorými hrávaš.</p>
      <a class="btn btn-brand" href="#pridat-sa">Stiahnuť appku</a>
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

  return `${hlavaDokumentu({ title, popis, url, ogNadpis: nadpis, css: `${CSS_ZOZNAM}\n${CSS_HLAVA_ZOZNAMU}\n${CSS_SKUPINY}\n${CSS_MESTO}`, ld })}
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
  ${hlavickaZoznamu({ nadpis, veta: `Tréneri, skupiny a ľudia, s ktorými si zahráš. Všetko ${kde} na jednom mieste.`, ...SNIMKA_MESTA })}

  ${statky.length ? `<div class="stats">
    ${statky.join('\n    ')}
  </div>` : ''}

  ${nT ? `<section class="blok">
    <div class="blok-head"><h2>Tréneri ${esc(kde)}</h2><a href="/treneri/${mesto.slug}/">${nT > 3 ? `Všetkých ${nT}` : 'Zoznam'} →</a></div>
    <div class="grid-coaches">
      ${coaches.slice(0, 3).map((c) => kartaTrenera(c, 'h3')).join('\n      ')}
    </div>
  </section>` : ''}

  ${nS ? `<section class="blok">
    <div class="blok-head"><h2>Skupiny ${esc(kde)}</h2><a href="/skupiny/${mesto.slug}/">${nS > 3 ? `Všetky ${nS}` : 'Zoznam'} →</a></div>
    <div class="grid-groups">
      ${skupiny.slice(0, 3).map((g) => kartaSkupiny(g, 'h3')).join('\n      ')}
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
  const popis = `Tréneri a skupiny podľa miest: ${mestaHub.slice(0, 5).map((m) => m.name).join(', ')}${mestaHub.length > 5 ? ' a ďalšie' : ''}. Nájdi, s kým si zahráš, v appke Matchball.`;
  const karta = (m) => {
    const casti = [];
    if (m.coaches.length) casti.push(`${m.coaches.length} ${pocet(m.coaches.length, 'tréner', 'tréneri', 'trénerov')}`);
    if (m.skupiny.length) casti.push(pocetSkupin(m.skupiny.length));
    const sporty = SPORT_ORDER.filter((k) => m.coaches.some((c) => c.sports.includes(k)) || m.skupiny.some((g) => g.sport === k));
    return `<a class="mesto-karta" href="/mesta/${m.slug}/">
      <h2>${esc(m.name)}</h2>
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
  return `${hlavaDokumentu({ title: 'Šport podľa miest: tréneri a skupiny | Matchball', popis, url, ogNadpis: nadpis, css: `${CSS_ZOZNAM}\n${CSS_HLAVA_ZOZNAMU}\n${CSS_MESTO}`, ld })}
<body>
<a class="skip" href="#obsah">Preskočiť na obsah</a>
${hlavicka('mesta')}

<main id="obsah" class="wrap">
  <nav class="crumbs" aria-label="Drobčeková navigácia">
    <a href="/">Matchball</a>
    <span class="sep" aria-hidden="true">›</span>
    <span class="now" aria-current="page">Mestá</span>
  </nav>
  ${hlavickaZoznamu({ nadpis: 'Šport vo tvojom meste', veta: 'Vyber si mesto a pozri sa, kto tam trénuje a ktoré skupiny hrajú.', ...SNIMKA_MESTA })}

  <div class="mesta-grid">
    ${mestaHub.map(karta).join('\n    ')}
  </div>

  ${vyzvaStiahnut('Založ prvú skupinu vo svojom meste.', 'V appke za minútu: šport, miesto a čas. Ďalší ťa nájdu sami.')}
</main>

${PATICKA}
</body>
</html>
`;
}

// ═══════════════════════════════════════════════════════════════════════════
//  Pre trénerov — `pre-trenerov/`
//
//  Kam vedie „Pre trénerov" v hlavičke. Od 3. 12. 2026 rovnako jednoduchá ako
//  hlavná stránka: nadpis s jednou vetou, tri výhody so skutočnými snímkami
//  appky v naklonených telefónoch (neprekreslené), veľké „0 €" a jedna výzva
//  (stiahnuť appku). Stránka nemá žiadne údaje z databázy — počet miest sa
//  nočne nemenil správne a stránka sa bez neho číta lepšie, preto je preč.
//  Hráč platí trénerovi priamo (QR prevod alebo hotovosť), Matchball si nič
//  neberie; karta, výplaty cez Stripe ani balíčky sa tu nesľubujú.
// ═══════════════════════════════════════════════════════════════════════════

const CSS_PRE_TRENEROV = `/* Jedna zelená (--brand) a biela, ako na hlavnej stránke */
.btn-store{color:var(--brand)}
.ptr-hero{display:grid;gap:32px;padding:24px 0 64px;align-items:center}
.ptr-hero h1{font-size:clamp(40px,6vw,76px);line-height:1;letter-spacing:-.04em}
.ptr-hero h1 .ptr-nula-h1{display:block;margin-top:.12em;color:var(--brand-text)}
.ptr-hero .lead{margin-top:18px;font-size:20px}
.ptr-hero .row{display:flex;flex-wrap:wrap;gap:10px;margin-top:28px}
/* Telefón ako v obrázkoch do App Store: skutočná snímka v čiernom ráme, naklonená
   s ľahkou perspektívou na zelenej ploche; spodok vybieha za okraj plochy. */
.stage{position:relative;overflow:hidden;overflow:clip;border-radius:var(--r-big);background:var(--brand);
  display:flex;justify-content:center;align-items:flex-start;padding:48px 20px 0;height:clamp(440px,42vw,540px)}
.phone{position:relative;flex:none;width:min(280px,76%);background:#0A0B0A;border-radius:50px;padding:9px;
  box-shadow:0 0 0 1.5px #5E635E,0 0 0 3px #1B1D1B,-28px 44px 60px -18px rgba(0,22,8,.55),-6px 10px 18px -6px rgba(0,22,8,.35);
  transform:perspective(1800px) rotateY(-14deg) rotateX(5deg) rotate(6deg);transform-origin:50% 35%}
.phone.tilt-l{transform:perspective(1800px) rotateY(14deg) rotateX(5deg) rotate(-6deg);
  box-shadow:0 0 0 1.5px #5E635E,0 0 0 3px #1B1D1B,28px 44px 60px -18px rgba(0,22,8,.55),6px 10px 18px -6px rgba(0,22,8,.35)}
.phone img{width:100%;height:auto;border-radius:41px;background:#F5F5F5}
.phone::before{content:"";position:absolute;left:-4px;top:19%;width:3px;height:6%;border-radius:2px 0 0 2px;background:#2E312E}
.phone::after{content:"";position:absolute;right:-4px;top:26%;width:3px;height:10%;border-radius:0 2px 2px 0;background:#2E312E}
.ptr-vyhody{display:grid;gap:48px;margin-bottom:64px}
.ptr-vyhoda{display:flex;flex-direction:column;gap:24px}
.ptr-vyhoda h2{font-size:clamp(28px,3vw,38px)}
.ptr-vyhoda p{color:var(--muted);font-size:18px;margin-top:10px;max-width:24em}
.ptr-nula{background:var(--brand);color:#fff;border-radius:var(--r-big);padding:40px 24px;margin-bottom:64px;
  display:grid;gap:12px;justify-items:start}
.ptr-nula .velka{font-size:clamp(96px,16vw,200px);font-weight:800;line-height:.9;letter-spacing:-.05em}
.ptr-nula .pod{font-size:clamp(26px,3.4vw,40px);font-weight:800;letter-spacing:-.03em;line-height:1.1}
.ptr-nula p:last-child{font-size:18px;opacity:.94;margin-top:8px;max-width:28em}
.ptr-faq{margin-bottom:64px}
.ptr-faq h2{margin-bottom:20px}
@media (min-width:900px){
  .ptr-hero{grid-template-columns:1.1fr .9fr;gap:56px;padding:40px 0 96px}
  .ptr-vyhody{grid-template-columns:repeat(3,minmax(0,1fr));gap:24px;margin-bottom:96px}
  .ptr-vyhoda .stage{order:2}
  .ptr-nula{padding:64px 72px;margin-bottom:96px;grid-template-columns:auto 1fr;column-gap:48px}
  .ptr-nula .velka{grid-row:span 2;align-self:center}
  .ptr-nula .pod{align-self:end}
  .ptr-nula p:last-child{align-self:start;margin-top:0}
  .ptr-faq{margin-bottom:96px}
}
@media (max-width:560px){.ptr-hero .lead{font-size:18px}.ptr-hero .row{display:grid;grid-template-columns:1fr 1fr}.ptr-hero .row .btn{padding:0 12px;gap:8px;font-size:15px}.stage{border-radius:32px;height:440px;padding-top:40px}}`;

function strankaPreTrenerov() {
  const url = `${WEB_ORIGIN}/pre-trenerov/`;
  const popis = 'Trénuješ? Na Matchballe ťa hráči z tvojho mesta nájdu v appke aj na webe a rezervujú si tréning sami. Platia priamo tebe, Matchball si z ceny nič neberie.';
  const otazky = [
    ['Ako mi hráči zaplatia?', 'Priamo tebe. Keď máš v profile číslo účtu, hráč dostane v appke QR kód na prevod. V hotovosti ti môže zaplatiť vždy.'],
    ['Musím mať licenciu?', 'Nie. Trénovať môžeš aj bez nej. S licenciou alebo certifikátom dostaneš značku Overený tréner.'],
    ['Môžem trénovať skupiny?', 'Áno. Nastavíš cenu pre 1, 2, 3 aj viac ľudí a každý zaplatí svoj podiel.'],
  ];
  const ld = [
    { '@context': 'https://schema.org', '@type': 'WebPage', name: 'Pre trénerov', url, description: popis },
    faqLd(otazky),
  ];
  const telefon = (src, alt, w, h, trieda = '') =>
    `<div class="stage"><div class="phone${trieda}"><img src="${src}" alt="${esc(alt)}" width="${w}" height="${h}" loading="lazy" decoding="async"></div></div>`;

  return `${hlavaDokumentu({ title: 'Pre trénerov: trénuj a zarábaj bez poplatku | Matchball', popis, url, ogNadpis: 'Pre trénerov', css: `${CSS_ZOZNAM}\n${CSS_MESTO}\n${CSS_PRE_TRENEROV}`, ld })}
<body>
<a class="skip" href="#obsah">Preskočiť na obsah</a>
${hlavicka('pre-trenerov')}

<main id="obsah" class="wrap">
  <nav class="crumbs" aria-label="Drobčeková navigácia">
    <a href="/">Matchball</a>
    <span class="sep" aria-hidden="true">›</span>
    <span class="now" aria-current="page">Pre trénerov</span>
  </nav>

  <section class="ptr-hero">
    <div>
      <h1>Trénuj a zarábaj<span class="ptr-nula-h1">0&nbsp;€ poplatky</span></h1>
      <p class="lead">Bez mesačného poplatku aj provízie. Hráči z tvojho mesta ťa nájdu a rezervujú si tréning v appke.</p>
      <div class="row">
        <a class="btn btn-brand" href="${APP_STORE}">${IKONA.apple}App Store</a>
        <a class="btn btn-line" href="${PLAY_STORE}">${IKONA.play}Google Play</a>
      </div>
    </div>
    ${telefon('/img/v2-trener-domov.webp', 'Appka trénera: najbližší tréning a žiadosti hráčov na úvodnej obrazovke', 560, 1217)}
  </section>

  <section class="ptr-vyhody" aria-label="Čo ti Matchball dá">
    <article class="ptr-vyhoda">
      <div><h2>Nájdu ťa</h2><p>Profil s cenníkom máš v appke aj na webe.</p></div>
      ${telefon('/img/v2-trener.webp', 'Appka: profil trénerky s hodnotením, voľnými časmi a cenou', 560, 1217, ' tilt-l')}
    </article>
    <article class="ptr-vyhoda">
      <div><h2>Rezervujú si sami</h2><p>Hráč vyberie voľný čas a pošle ti žiadosť.</p></div>
      ${telefon('/img/v2-rezervacia.webp', 'Appka: rezervácia tréningu s výberom dňa a voľného času', 560, 1217)}
    </article>
    <article class="ptr-vyhoda">
      <div><h2>Vidíš, čo si zarobil</h2><p>Príjmy za mesiac aj celý rok máš pokope.</p></div>
      ${telefon('/img/v2-prijmy.webp', 'Appka trénera: Príjmy za rok 2026 a graf podľa mesiacov', 560, 1039, ' tilt-l')}
    </article>
  </section>

  <section class="ptr-nula" aria-label="Poplatok">
    <p class="velka">0&nbsp;€</p>
    <p class="pod">poplatok</p>
    <p>Žiadny mesačný poplatok ani provízia. Koľko si vypýtaš, toľko dostaneš.</p>
  </section>

  <section class="ptr-faq">
    <h2>Časté otázky</h2>
    ${faqHtml(otazky, false)}
  </section>

  ${vyzvaStiahnut('Začni trénovať s Matchballom.', 'Stiahni appku, prepni sa na trénera a vyplň profil.')}
</main>

${PATICKA}
</body>
</html>
`;
}

/**
 * `404.html` — GitHub Pages ju servíruje pri KAŽDEJ neexistujúcej adrese:
 * preklep, starý odkaz, mesto, ktoré zaniklo. Predvolene preto hovorí len
 * „Túto stránku sme nenašli" a ponúkne cestu domov a appku, bez aktívnej
 * položky v hlavičke.
 *
 * Jeden prípad je iný: `/t/<slug>` — tréner dal odkaz hneď po schválení, ale
 * stránka vznikne až v nočnom behu. Tam malý skript prepne obsah na „Tréner je
 * už v appke" a obchody. Kto má appku, toho univerzálny odkaz pustí rovno do nej.
 *
 * Servíruje sa na ľubovoľnej hĺbke adresy, preto sú všetky odkazy absolútne
 * (`/…`) a stránka sa nepíše do indexu (noindex, bez canonical).
 */
function stranka404() {
  const popis = 'Túto stránku sme nenašli. Skús hlavnú stránku, alebo si rovno stiahni appku Matchball.';
  const css = `.nf{max-width:640px;margin:0 auto;padding:56px 0 72px;text-align:center}
.nf-ico{width:76px;height:76px;margin:0 auto 22px;border-radius:50%;background:var(--mint);color:var(--brand-text);
  display:flex;align-items:center;justify-content:center}
.nf-ico svg{width:34px;height:34px}
.nf h1{font-size:clamp(30px,5.5vw,44px);margin:0 0 14px}
.nf .lead{margin:0 auto 28px;max-width:30rem}
.nf .row{display:flex;flex-direction:column;gap:12px;align-items:stretch;max-width:340px;margin:0 auto}
.nf .zpet{display:inline-flex;align-items:center;min-height:44px;margin-top:20px;color:var(--brand-text);font-weight:600}
.nf .zpet:hover{text-decoration:underline;text-underline-offset:4px}
@media(min-width:640px){.nf{padding:88px 0 104px}.nf .row{flex-direction:row;max-width:none;justify-content:center}}`;
  const hlava = hlavaDokumentu({ title: 'Stránku sme nenašli | Matchball', popis, url: `${WEB_ORIGIN}/`, ogNadpis: 'Stránku sme nenašli', css, ld: null })
    .replace(/<link rel="canonical"[^>]*>\n/, '<meta name="robots" content="noindex">\n')
    .replace(/<meta property="og:url"[^>]*>\n/, '');
  return `${hlava}
<body>
<a class="skip" href="#obsah">Preskočiť na obsah</a>
${hlavicka(null)}

<main id="obsah" class="wrap">
  <section class="nf" id="nf-vseobecne">
    <div class="nf-ico" aria-hidden="true">${IKONA.pin}</div>
    <h1>Túto stránku sme nenašli</h1>
    <p class="lead">Skús hlavnú stránku, alebo si rovno stiahni appku.</p>
    <div class="row">
      <a class="btn btn-brand" href="/">Na hlavnú stránku</a>
      <a class="btn btn-line" href="/stiahnut/">Stiahnuť</a>
    </div>
  </section>
  <section class="nf" id="nf-trener" hidden>
    <div class="nf-ico" aria-hidden="true">${IKONA.fajka}</div>
    <h1>Tréner je už v appke Matchball</h1>
    <p class="lead">Jeho stránka na webe sa ešte pripravuje. V appke ho nájdeš hneď, vidíš voľné časy a rezervuješ jedným ťukom.</p>
    <div class="row">
      <a class="btn btn-brand" href="${APP_STORE}">${IKONA.apple}Stiahnuť pre iPhone</a>
      <a class="btn btn-line" href="${PLAY_STORE}">${IKONA.play}Stiahnuť pre Android</a>
    </div>
    <a class="zpet" href="/treneri/">Pozrieť ostatných trénerov</a>
  </section>
</main>
<script>
(function(){
  if (location.pathname.indexOf('/t/') !== 0) return;
  document.getElementById('nf-vseobecne').hidden = true;
  document.getElementById('nf-trener').hidden = false;
  document.title = 'Tréner je už v appke | Matchball';
  [].forEach.call(document.querySelectorAll('a[href="/treneri/"]'), function(a){
    if (a.closest('.nav-links,.mobile-menu')) a.setAttribute('aria-current', 'page');
  });
})();
</script>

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
 * Id účtov, ktoré sú testeri obchodov alebo naše testovacie účty — ich skupiny
 * ani profily na verejný web nepatria.
 *
 * Pravidlo je prepis `public.is_test_account(email)` z migrácie 509 v repe
 * appky: domény `@mb-test.sk` a `@cloudtestlabaccounts.com` plus výslovný
 * zoznam `public.test_accounts` (tam je aj účet pre recenziu obchodov). Pri
 * zmene funkcie v appke treba prepísať aj toto. Funkcia berie e-mail, nie
 * riadok, takže sa nedá zavolať priamo cez PostgREST; dopyt nižšie preto
 * vráti len id zhodných účtov — e-maily z databázy neodchádzajú (okrem
 * zoznamu `test_accounts`, čo sú naše vlastné testovacie adresy).
 *
 * Vráti `null`, keď sa to nepodarilo: generátor potom nefiltruje nič a stránky
 * vyjdú ako doteraz (lepšie testovacia skupina navyše než prázdny web).
 */
async function nacitajTestoveUcty(url, key) {
  const zaklad = url.replace(/\/+$/, '');
  const hlavicky = { apikey: key, Authorization: `Bearer ${key}` };
  try {
    let zoznam = [];
    const r1 = await fetch(`${zaklad}/rest/v1/test_accounts?select=email`, { headers: hlavicky });
    if (r1.ok) {
      const d = await r1.json();
      zoznam = (Array.isArray(d) ? d : []).map((x) => String(x.email || '').trim().toLowerCase())
        // Do filtra PostgREST ide len bezpečný tvar adresy (bez čiarok a zátvoriek).
        .filter((e) => /^[a-z0-9._+-]+@[a-z0-9.-]+$/.test(e));
    } else {
      console.warn(`  ! test_accounts: HTTP ${r1.status} — testeri sa spoznajú len podľa domény`);
    }
    const podmienky = [
      'email.ilike.*@mb-test.sk',
      'email.ilike.*@cloudtestlabaccounts.com',
      ...zoznam.map((e) => `email.ilike.${e}`),
    ];
    const q = new URLSearchParams({ select: 'id', or: `(${podmienky.join(',')})` });
    const r2 = await fetch(`${zaklad}/rest/v1/users?${q}`, { headers: hlavicky });
    if (!r2.ok) {
      console.warn(`  ! testovacie účty: HTTP ${r2.status} — ${(await r2.text()).slice(0, 200)}; filtrovať sa nebude`);
      return null;
    }
    const d2 = await r2.json();
    return new Set((Array.isArray(d2) ? d2 : []).map((x) => String(x.id)));
  } catch (e) {
    console.warn(`  ! testovacie účty zlyhali: ${e && e.message ? e.message : e} — filtrovať sa nebude`);
    return null;
  }
}

/**
 * Id používateľov s overenou licenciou trénera (`coach_profiles.coach_license_verified`,
 * to isté „Overený tréner“, ako vydáva `public_coach_pages`). Slúži na to, aby
 * skupina s jediným členom zostala na webe, len keď ju vedie overený tréner.
 * Pri chybe `null` — vtedy sa vezmú overení z dát trénerov.
 */
async function nacitajOverenych(url, key) {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/rest/v1/coach_profiles?select=user_id&coach_license_verified=is.true`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    if (!res.ok) {
      console.warn(`  ! overení tréneri: HTTP ${res.status} — vezmú sa z verejných stránok trénerov`);
      return null;
    }
    const data = await res.json();
    return new Set((Array.isArray(data) ? data : []).map((x) => String(x.user_id)));
  } catch (e) {
    console.warn(`  ! overení tréneri zlyhali: ${e && e.message ? e.message : e}`);
    return null;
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
  // Najviac tri športy, ako v nadpise profilu — 24 by sa do obrázka nezmestilo.
  const prve = kody.slice(0, MAX_SPORTOV);
  const cinnost = sluzba
    ? spojSpojkou(prve.map((k) => SPORT_NAZOV[k]))
    : `Tréner ${spojSpojkou(prve.map((k) => SPORT_GENITIV[k]))}`;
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
  // skúšobnú dávku. Bez nej sa `--fixture` chová ako doteraz — stránka skupín
  // vyjde prázdna.
  const fixtureSkupiny = argHodnota('--fixture-skupiny');

  let treneri;
  let skupinySurove = [];
  let chatyMiest = new Map();
  // Testovacie účty (null = nepodarilo sa zistiť, nefiltruje sa) a overení
  // tréneri (null = vezmú sa z dát trénerov).
  let testoveUcty = null;
  let overeni = null;
  if (fixture) {
    console.log(`Fixture: ${fixture}`);
    treneri = JSON.parse(fs.readFileSync(path.resolve(fixture), 'utf8'));
    if (fixtureSkupiny) {
      console.log(`Fixture skupín: ${fixtureSkupiny}`);
      skupinySurove = JSON.parse(fs.readFileSync(path.resolve(fixtureSkupiny), 'utf8'));
    }
    // Vo fixtúre sa tester označí priamo: `is_test_account` pri trénerovi,
    // `organizer_is_test_account` pri skupine (RPC tieto polia nevydáva).
    testoveUcty = new Set([
      ...treneri.filter((c) => c && c.is_test_account).map((c) => String(c.id)),
      ...skupinySurove.filter((g) => g && g.organizer_is_test_account && g.organizer_id).map((g) => String(g.organizer_id)),
    ]);
  } else {
    if (!url || !key) {
      console.error('Chýba SUPABASE_URL alebo SUPABASE_SERVICE_KEY (alebo použi --fixture <súbor>).');
      process.exit(1);
    }
    treneri = await nacitajZoSupabase(url, key);
    skupinySurove = await nacitajSkupiny(url, key);
    chatyMiest = await nacitajChatyMiest(url, key);
    testoveUcty = await nacitajTestoveUcty(url, key);
    overeni = await nacitajOverenych(url, key);
  }

  // Bez slugu niet adresy; bez mena a mesta niet čo ukázať.
  const sUdajmi = treneri.filter((c) => c && c.slug && /^[a-z0-9][a-z0-9-]*$/.test(String(c.slug)) && c.name && c.city);
  const preskocene = treneri.length - sUdajmi.length;
  if (preskocene > 0) console.warn(`Preskočených ${preskocene} trénerov bez slugu / mena / mesta.`);
  // Testovací účet nemá verejnú stránku (`id` z RPC je id používateľa).
  // Jeho starý priečinok v `t/` zmaže upratovanie nižšie.
  const platni = sUdajmi.filter((c) => !(testoveUcty && testoveUcty.has(String(c.id))));
  if (sUdajmi.length > platni.length) console.log(`Skrytých ${sUdajmi.length - platni.length} trénerov s testovacím účtom.`);
  // Emoji z textu trénera web nevypisuje (miesto čistí `miestoTrenera`).
  for (const c of platni) if (c.bio) c.bio = bezEmojiOdsek(c.bio);

  // Bez `sports` (starí tréneri spred migrácie 336, alebo neznáme kódy) je
  // jediný šport tenis — `sportyOf` túto normalizáciu robí pri každom čítaní,
  // tu sa dorába len samotné pole na objekte, nech ho vidí aj `coach.sports`.
  for (const c of platni) c.sports = sportyOf(c);

  // Deterministické poradie: s fotkou hore (Martin 5. 12. 2026 — ako hráči
  // v appke, migrácia 639), potom overení, hodnotenie, počet hodnotení
  // a nakoniec meno. `localeCompare` s pevným locale, nie podľa prostredia.
  // Fotka sa pozná až po stiahnutí (`fotoSubor`), preto sa radí ešte raz
  // za sekciou Fotky — prvé radenie len ustáli poradie sťahovania.
  const zorad = (a, b) =>
    (b.fotoSubor ? 1 : 0) - (a.fotoSubor ? 1 : 0)
    || (b.verified ? 1 : 0) - (a.verified ? 1 : 0)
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

  // Teraz už vieme, kto fotku naozaj má (stiahnutie mohlo zlyhať).
  platni.sort(zorad);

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
  //
  // Na verejný web ide len skupina, ktorá pôsobí živo (Martin, 3. 12. 2026):
  // · organizátor nie je testovací účet (recenzent obchodov a pod.),
  // · skupina má aspoň miesto, alebo čas (inak karta nehovorí nič),
  // · skupina s jediným členom len vtedy, keď ju vedie overený tréner.
  // Overení: z `coach_profiles`, keď sa to nepodarilo, z dát trénerov.
  const overeniOrganizatori = overeni
    ?? new Set(platni.filter((c) => c.verified).map((c) => String(c.id)));
  const preskocDovod = (g) => {
    if (testoveUcty && g.organizer_id && testoveUcty.has(String(g.organizer_id))) return 'testovací účet';
    const maMiesto = !!miestoText(g);
    const maCas = !!kedyText(g.recurrence) || !!g.next_starts_at;
    if (!maMiesto && !maCas) return 'bez miesta a času';
    if ((Number(g.members_count) || 0) <= 1 && !overeniOrganizatori.has(String(g.organizer_id))) return 'jediný člen';
    return null;
  };
  const sUdajmiSkupiny = skupinySurove.filter((g) => g && g.name && g.city && slugify(g.city_key || g.city));
  for (const g of sUdajmiSkupiny) {
    if (g.venue) g.venue = bezEmoji(g.venue);
    if (g.next_venue) g.next_venue = bezEmoji(g.next_venue);
    if (g.description) g.description = bezEmojiOdsek(g.description);
  }
  const skryte = new Map();
  const skupiny = sUdajmiSkupiny.filter((g) => {
    const dovod = preskocDovod(g);
    if (dovod) skryte.set(dovod, (skryte.get(dovod) || 0) + 1);
    return !dovod;
  });
  if (skryte.size) console.log(`Skryté skupiny: ${[...skryte].map(([d, n]) => `${n}× ${d}`).join(', ')}`);

  // ── Fotky skupín ───────────────────────────────────────────────────────
  // Rovnaký sťahovač ako pri trénerovi: privátne vedierko, len keď je súbor
  // na disku starší než záznam. Ukladá sa pod id skupiny, nie pod názov — názov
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
  // skupiny a nech ju viac skupín jedného človeka stiahne len raz.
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
  const preskoceneSkupiny = skupinySurove.length - sUdajmiSkupiny.length;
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
  // Stránka mesta vzniká tam, kde je aspoň jeden tréner alebo jedna skupina.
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
    strankaPreTrenerov())) zmenene++;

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
  // Cesty: profil trénera, pozvánka (`/i/`), pozvánka do skupiny (`/g/`).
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

  // `foto/` nie je mesto: sú v ňom fotky skupín (pod id). Upratovanie by ho
  // zmazalo hneď po stiahnutí — stalo sa 20. 9. 2026, karta odkazovala na
  // súbor, ktorý na webe nebol.
  const zmazaneMestaSkupin = zmazNezive(path.join(ROOT, 'skupiny'), new Set([...mestaSoSkupinami, 'foto']));
  // Fotky skupín, ktoré už nie sú verejné, nech neležia na webe donekonečna.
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
  const FARBA_KATEGORIE = { racket: '#0E8533', team: '#1378ED', fitness: '#4ADE80', individual: '#F5B700', health: '#C2334B' };
  const zoznamySportov = SPORT_KATALOG.categories.slice().sort((a, b) => a.sort - b.sort).map((k, i) =>
    `      <div class="sport-list" id="sporty-${i}" hidden><span class="dot" style="background:${FARBA_KATEGORIE[k.code] || '#0E8533'}"></span><b>${esc(k.sk)}</b>${
      SPORT_ORDER.filter((s) => SPORT_KATEGORIA[s] === k.code).map((s) => `<span class="sport-item">${esc(SPORT_NAZOV[s])}</span>`).join('')}</div>`).join('\n');
  // Chat mesta vedie na stránku mesta — mesto bez nej (chat bez trénera aj
  // skupiny) sa nevypisuje, odkaz by viedol na 404.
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
