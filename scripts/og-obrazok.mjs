// Obrázok do správy (OG) pre stránku trénera, 1200 × 630.
//
// Vľavo kruh s fotkou, bez fotky iniciály na mätovom kruhu. Vpravo značka,
// meno, šport · mesto, hodnotenie a cena. Farby sú novej značky: zelená
// #0E8533, mätová #E3F5E8, text #181818 (návrh „Trénerský profil“, 26. 11. 2026).
//
// Texty kreslí `sharp` cez Pango (nie SVG), lebo len tak vie zalomiť dlhé meno
// a odmerať jeho výšku — podľa nej sa potom skladá stĺpec. Písmo je systémové
// (Helvetica Neue na Macu, Liberation/DejaVu na Ubuntu v Action), takže pixely
// sa medzi počítačmi mierne líšia; na jednom prostredí je výstup bajt na bajt
// rovnaký, čo stačí na to, aby Action nerobil prázdne commity.

import sharp from 'sharp';

export const OG_SIRKA = 1200;
export const OG_VYSKA = 630;

const ZELENA = '#0E8533';
const MATOVA = '#E3F5E8';
const TEXT = '#181818';
const SEDA = '#5B6B62';
const PISMO = 'Helvetica Neue, Liberation Sans, Arial, DejaVu Sans, Sans';

const KRUH = 380;
const KRUH_X = 90;
const KRUH_Y = (OG_VYSKA - KRUH) / 2;
const TEXT_X = 520;
const TEXT_SIRKA = OG_SIRKA - TEXT_X - 80;

function pango(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Text ako priehľadný PNG obrázok; vráti { input, width, height }. */
async function text(obsah, { velkost, hrubka = 'normal', farba = TEXT, sirka = TEXT_SIRKA, riadky = 1 }) {
  const markup = `<span foreground="${farba}" font_weight="${hrubka}">${pango(obsah)}</span>`;
  let buf = await sharp({
    text: { text: markup, rgba: true, font: `${PISMO} ${velkost}`, width: sirka, wrap: 'word-char', dpi: 72 },
  }).png().toBuffer();
  let meta = await sharp(buf).metadata();
  // Najviac `riadky` riadkov: dlhšie meno sa orezá na výšku, nie zmenší do
  // nečitateľna. Riadok má ~1,2× veľkosť písma.
  const maxVyska = Math.round(velkost * 1.25 * riadky);
  if (meta.height > maxVyska) {
    buf = await sharp(buf).extract({ left: 0, top: 0, width: meta.width, height: maxVyska }).png().toBuffer();
    meta = await sharp(buf).metadata();
  }
  return { input: buf, width: meta.width, height: meta.height };
}

async function kruh(fotoCesta, inicialy) {
  const maska = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${KRUH}" height="${KRUH}"><circle cx="${KRUH / 2}" cy="${KRUH / 2}" r="${KRUH / 2}" fill="#fff"/></svg>`);
  if (fotoCesta) {
    return sharp(fotoCesta).rotate().resize(KRUH, KRUH, { fit: 'cover', position: 'attention' })
      .composite([{ input: maska, blend: 'dest-in' }]).png().toBuffer();
  }
  const pismena = await text(inicialy, { velkost: 150, hrubka: 'bold', farba: ZELENA, sirka: KRUH });
  const podklad = sharp({ create: { width: KRUH, height: KRUH, channels: 4, background: MATOVA } });
  return podklad.composite([
    { input: pismena.input, left: Math.round((KRUH - pismena.width) / 2), top: Math.round((KRUH - pismena.height) / 2) },
    { input: maska, blend: 'dest-in' },
  ]).png().toBuffer();
}

/**
 * @param {{meno:string, podtitul:string, cena:string, hodnotenie?:string, overeny?:boolean,
 *          inicialy:string, fotoCesta?:string|null}} o
 * @returns {Promise<import('sharp').Sharp>} pipeline 1200 × 630 (nezakódovaný)
 */
export async function vyrobOg(o) {
  const znacka = await text('MATCHBALL', { velkost: 30, hrubka: 'bold', farba: ZELENA });
  const meno = await text(o.meno, { velkost: 68, hrubka: 'bold', riadky: 2 });
  const podtitul = await text(o.podtitul, { velkost: 36, farba: SEDA });
  const riadokHodnotenia = [o.hodnotenie ? `${o.hodnotenie} z 5` : '', o.overeny ? `Overený ${String(o.nazovPoskytovatela || 'tréner').toLowerCase()}` : ''].filter(Boolean).join('  ·  ');
  const hodnotenie = riadokHodnotenia ? await text(riadokHodnotenia, { velkost: 32, hrubka: 'bold', farba: TEXT }) : null;
  const cena = await text(o.cena, { velkost: 52, hrubka: 'bold', farba: '#FFFFFF', sirka: TEXT_SIRKA - 80 });

  const PILULKA_V = cena.height + 36;
  const PILULKA_S = cena.width + 64;
  const MEDZ = 18;
  const bloky = [
    { h: znacka.height, medzi: 40 },
    { h: meno.height, medzi: MEDZ },
    { h: podtitul.height, medzi: hodnotenie ? 22 : 36 },
    ...(hodnotenie ? [{ h: hodnotenie.height, medzi: 36 }] : []),
    { h: PILULKA_V, medzi: 0 },
  ];
  const celkom = bloky.reduce((a, b) => a + b.h + b.medzi, 0);
  let y = Math.round((OG_VYSKA - celkom) / 2);
  const vrstvy = [];
  const polozit = (t, kus) => { vrstvy.push({ input: t.input, left: TEXT_X, top: y }); y += t.height + kus.medzi; };
  polozit(znacka, bloky[0]);
  polozit(meno, bloky[1]);
  polozit(podtitul, bloky[2]);
  if (hodnotenie) polozit(hodnotenie, bloky[3]);

  const pilulka = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${PILULKA_S}" height="${PILULKA_V}"><rect width="${PILULKA_S}" height="${PILULKA_V}" rx="${PILULKA_V / 2}" fill="${ZELENA}"/></svg>`);
  vrstvy.push({ input: pilulka, left: TEXT_X, top: y });
  vrstvy.push({ input: cena.input, left: TEXT_X + 32, top: y + Math.round((PILULKA_V - cena.height) / 2) });

  // Kruh s tenkým zeleným okrajom a mätovým „žiarením“ za ním.
  const ram = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${OG_SIRKA}" height="${OG_VYSKA}">
    <circle cx="${KRUH_X + KRUH / 2}" cy="${KRUH_Y + KRUH / 2}" r="${KRUH / 2 + 24}" fill="${MATOVA}"/>
  </svg>`);
  const obrazokKruhu = await kruh(o.fotoCesta, o.inicialy);

  return sharp({ create: { width: OG_SIRKA, height: OG_VYSKA, channels: 3, background: '#FFFFFF' } })
    .composite([
      { input: ram, left: 0, top: 0 },
      { input: obrazokKruhu, left: KRUH_X, top: KRUH_Y },
      ...vrstvy,
      { input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${OG_SIRKA}" height="14"><rect width="${OG_SIRKA}" height="14" fill="${ZELENA}"/></svg>`), left: 0, top: OG_VYSKA - 14 },
    ]);
}
