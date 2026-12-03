# Zdroje obrázkov na hlavnej stránke (3. 12. 2026)

Snímky appky sú skutočné obrazovky Matchball 2.0 z `/img/v2-*.webp` (neprekreslené).

Vlastné obrázky:

- `img/v2-prijmy.webp` (560 × 1039): obrazovka Príjmy, karta 2026, zo snímky appky (iPhone SE).
  Zmenšená na 560 px; stavový riadok „Operátor 18:00“ nahradený stavovým riadkom 09:41
  z `/img/v2-trener-domov.webp`, aby sedel s ostatnými snímkami. Obsah obrazovky nezmenený.
- `img/ludia-padel.webp` (1320 × 960): výrez fotky štyroch kamarátov na padelovom kurte
  z vlastného obrázka do App Store „Šport nás spája“, bez nadpisu, pilulky a loga.
Jediné cudzie fotky sú desať v páse športov, všetky z **Pexels** pod licenciou
**Pexels License** (https://www.pexels.com/license/): bezplatné použitie aj komerčne, úpravy
dovolené, uvedenie autora sa nevyžaduje. Nedovoľuje naznačovať, že osoby z fotky odporúčajú
produkt — preto má každá fotka len popis športu, žiadne meno ani citát.

| Šport (popis na stránke) | Stránka fotky | Autor | Originál |
|---|---|---|---|
| Volejbal | https://www.pexels.com/photo/woman-spiking-a-ball-6203581/ | Pavel Danilyuk (https://www.pexels.com/@pavel-danilyuk/) | 3057 × 4579 |
| Bedminton | https://www.pexels.com/photo/woman-playing-badminton-at-court-8007094/ | SHVETS production (https://www.pexels.com/@shvets-production/) | 5986 × 3991 |
| Padel | https://www.pexels.com/photo/young-woman-playing-padel-tennis-indoors-35248374/ | Anhelina Vasylyk (https://www.pexels.com/@anhelina-vasylyk-734724285/) | 4000 × 6000 |
| Halový futbal | https://www.pexels.com/photo/men-playing-football-on-a-sport-hall-14690057/ | Jean-Daniel Francoeur (https://www.pexels.com/@jean-daniel/) | 4000 × 6000 |
| Tenis | https://www.pexels.com/photo/a-woman-playing-tennis-13464786/ | Gaspar Zaldo (https://www.pexels.com/@gasparzaldo/) | 3712 × 5568 |
| Horolezectvo | https://www.pexels.com/photo/woman-rock-climbing-on-vertical-cliff-face-28622712/ | Julito Elizalde (https://www.pexels.com/@julito-elizalde-1831753719/) | 3456 × 4608 |
| Hádzaná | https://www.pexels.com/photo/exciting-indoor-handball-match-in-action-37097043/ | Mohamed Ayman Marso (https://www.pexels.com/@mohamed-ayman-marso-644769205/) | 6010 × 3381 |
| Turistika | https://www.pexels.com/photo/mountains-nature-hiking-meadow-27828614/ | Radis B (https://www.pexels.com/@radis/) | 3264 × 4928 |
| Hokej | https://www.pexels.com/photo/a-group-of-men-practicing-ice-hockey-on-ice-rink-6468722/ | Tony Schnagl (https://www.pexels.com/@tony-schnagl/) | 3467 × 5200 |
| Plávanie | https://www.pexels.com/photo/a-person-doing-a-freestyle-swimming-in-the-pool-9030291/ | Kindel Media (https://www.pexels.com/@kindelmedia/) | 3888 × 5184 |

Licencia overená 3. 12. 2026 v štruktúrovaných dátach každej stránky (`"license": "https://www.pexels.com/license/"`).
Pri výbere skontrolované: bez čitateľných log a nápisov značiek, tváre len z diaľky.
Vyradené kvôli logám: Unsplash padel (logo na rakete, nápis VPC na stene, plechovky),
Pexels bedminton 19902436 (Babolat na stene, nápis na drese).

## Stav súborov

Stiahnuté 3. 12. 2026.
Originály 1600 px (v repe nie sú), na stránke výrez 4 : 5 ako `img/sport-*.webp` (kvalita 80).
Bedminton je orezaný na hráčku (pravá časť fotky).

Šesť fotiek pridaných 3. 12. 2026 (tenis až plávanie): licencia overená v štruktúrovaných dátach
každej stránky. Výrezy: tenis od vrchu (bez obuvi s logom), hádzaná len hráč vo výskoku
(bez nápisu na drese obrancu), ostatné stred. Vyradené: tenis 8894610 (logo Wilson na výplete),
14797960 (PUMA na obuvi), hádzaná 25048006 a 32250680 (sponzori na drese, nápis na stene),
zápasové fotky z Unsplash (reklamy a sponzori všade).
Kým sa nespustí `stiahni-sporty.py`, stránka ich ukazuje priamo z Pexels CDN (iba náhľad).
