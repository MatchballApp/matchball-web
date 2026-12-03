# Matchball web — dizajn (2.0, december 2026)

Web vyzerá ako appka: svetlé plochy, sýta zelená výplň s bielym písmom,
písmo Sora. Tokeny sú prevzaté zo `src/theme/colors.ts` a
`src/theme/typography.ts` v repe appky — keď sa zmenia tam, zmeniť aj tu.
Smer nie je odvodený z porovnania s cudzími webmi (UXKIN nebol pripojený),
ale z hotovej appky 2.0.

Jedna výrazná vec na stránku: **stena avatarov zo zbierky**. Všetko okolo je
pokojné.

## Farby

| Token | Svetlá | Tmavá | Rola |
|---|---|---|---|
| `--brand` | `#0E8533` | `#0E8533` | VÝPLŇ značky: hlavné tlačidlo, úvodná karta, blok pre trénerov. Obsah na nej biely (4,75 : 1). |
| `--on-brand` | `#FFFFFF` | `#FFFFFF` | Text a ikony na `--brand`. |
| `--brand-text` | `#0B7A2D` | `#4ADE80` | Zelený TEXT, odkazy, obrysy, fokus (5 : 1 / 10 : 1). |
| `--mint` | `#E3F5E8` | `#1E3326` | Tichá plocha pod zelenými prvkami (čipy miest, odznak). |
| `--bg` | `#F4F5F4` | `#181918` | Pozadie stránky. |
| `--surface` | `#FFFFFF` | `#232523` | Karty, rám telefónu, rozbalené zoznamy. |
| `--surface-alt` | `#EEF0EE` | `#2B2D2B` | Druhá úroveň plochy (sekcia Športy). |
| `--line` | `#DFE2DF` | `#343734` | Deliace čiary a obrysy. |
| `--ink` | `#181818` | `#FFFFFF` | Hlavný text. |
| `--muted` | `#4A4D4A` | `#B9BDB9` | Druhý text (7 : 1 / 9 : 1). |
| `--gold` | `#F5B700` | `#FFD34D` | Len zlaté darčeky a Plus. Nikdy text na bielej. |

Žiadne prechody farieb, žiadny tmavý web s jedným akcentom. Tmavý režim
podľa telefónu (`prefers-color-scheme`), `--brand` sa nemení.

## Písmo

Sora (Google Fonts, 400/600/700/800), jedna rodina. Mierka:

| Úroveň | Veľkosť | Riadok | Váha |
|---|---|---|---|
| Motto (h1) | clamp(44px, 7vw, 88px) | 1,02 | 800, -0,03em |
| h2 sekcie | clamp(30px, 4vw, 48px) | 1,1 | 800, -0,02em |
| h3 | 22px | 1,25 | 700 |
| Úvodná veta | 19px | 1,5 | 400 |
| Telo | 17px | 1,6 | 400 |
| Malé | 14px | 1,45 | 600 |

Riadky textu do 62 znakov. Nadpisy vetou, nie verzálkami, bez štítkov
nad nadpismi, bez zvýraznenia jedného slova inou farbou.

## Priestor a tvar

- Mierka 4 / 8 / 12 / 16 / 24 / 32 / 48 / 64 / 96 / 128 px.
- Obsah do 1200 px, text do 62 znakov; okraj min. 20 px na telefóne.
- Medzi sekciami 96–128 px na desktope, 64 px na telefóne.
- Polomer: 12 (čipy, tlačidlá sú celé guľaté), 24 (karty), 40 (veľké
  zelené plochy), 44 (rám telefónu).
- Jeden tieň len pod telefónom.
  Karty tieň nemajú, oddeľuje ich plocha.

## Komponenty

- **Tlačidlo hlavné**: `--brand` výplň, biely text, 52 px vysoké, guľaté.
  Na zelenej ploche obrátené (biela výplň, zelený text).
- **Tlačidlo druhé**: obrys `--line`, text `--ink`; na zelenej obrys
  `rgba(255,255,255,.5)`.
- **Hover**: tmavší odtieň (brightness .92), 150 ms. **Fokus**: 3 px obrys
  `--brand-text` s odsadením 3 px, na zelenej biely.
- **Čip mesta** (`a.city-chip`, plní generátor): `--mint` plocha, číslo
  v `--brand-text`.
- **Telefón**: skutočná snímka appky 2.0 v čiernom ráme iPhonu, naklonená o ~6°
  s ľahkou perspektívou na tmavozelenom paneli (ako obrázky v App Store);
  spodok telefónu ide cez okraj panela. Na telefóne bez vodorovného posunu.
- **Hlavička**: rovnaká ako na podstránkach (logo M + Matchball, Stiahnuť,
  menu). **Pätička**: tmavá `#181918` v oboch režimoch.

## Obrázky

- Snímky appky 2.0 (`img/v2-*.webp`, 560 px šírka), nikdy prekreslené. Hráčom
  nikdy obrazovky o platení; tréner môže vidieť Príjmy (`v2-prijmy`).
- Fotky športov (`img/sport-*.webp`, 4 : 5) z Pexels License, len s názvom
  športu, nikdy ako odporúčanie; zdroje v `img/ZDROJE.md`. Ľudia z obrázka
  do App Store (`img/ludia-padel.webp`).
- Avatary zo zbierky (`img/avatary/*.webp`, karty 240 px) — len v sekcii
  Darčeky.
- Ikony: tenké čiarové SVG (stroke 2), žiadne emoji.
- Pohyb: jedno odhalenie steny avatarov; `prefers-reduced-motion` ho vypne.
