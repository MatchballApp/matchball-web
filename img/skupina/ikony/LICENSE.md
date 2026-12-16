# Ikony športov — pôvod a licencia

Väčšina ikon v `assets/sports/svg/` vychádza z knižnice
[Tabler Icons](https://github.com/tabler/tabler-icons) (MIT licencia, ©
Paweł Kuna). Ikony sú stiahnuté zo súboru `icons/outline/<meno>.svg` a
uložené pod kódom športu z `docs/sport-katalog.json`. Tri ikony vychádzajú
z [Phosphor Icons](https://github.com/phosphor-icons/core) (MIT licencia,
© Phosphor Icons), zvyšok je nakreslený na mieru v tom istom štýle.

## Tabler (MIT) — kód športu ← meno v Tabler Icons

| kód | Tabler ikona |
|---|---|
| tennis | ball-tennis |
| table_tennis | ping-pong |
| football | ball-football |
| futsal | soccer-field |
| volleyball | ball-volleyball |
| basketball | ball-basketball |
| handball | play-handball |
| fitness | barbell |
| functional_training | dumbbell (tvarom kettlebell) |
| group_fitness | users-group |
| conditioning | activity-heartbeat |
| yoga | yoga |
| pilates | stretching |
| martial_arts | karate |
| self_defense | hand-stop |
| running | run |
| cycling | bike |
| swimming | swimming |
| climbing | mountain |
| snowboarding | snowboarding |
| golf | golf |
| skating | ice-skating |
| dance | stretching-2 (posunutá o 1 doprava, doplnená nota) |
| horse_riding | horse |
| chess | chess-knight |
| darts | target-arrow |
| hiking | trekking |
| dog_walking | paw |
| paintball | vlastná kresba (maska s priezorom) |
| physiotherapy | stethoscope |
| massage | massage |
| nutrition | salad |
| sport_psychology | brain |
| equipment_service | tool |

## Phosphor (MIT) — kód športu ← meno v Phosphor Icons

Zdroj: `raw/regular/<meno>.svg` v repozitári `phosphor-icons/core`
(čiarová verzia, mriežka 256, hrúbka 16). Prepočítané na mriežku 24×24 a
hrúbku čiary 2, aby sedeli k ikonám Tabler.

| kód | Phosphor ikona | úprava |
|---|---|---|
| boxing | boxing-glove | len prepočet mriežky |
| ice_hockey | hockey | len prepočet mriežky |
| squash | racquet | prepočet mriežky + doplnená squashová loptička |

## Vlastné ikony (v štýle Tabler: 24×24, stroke 2, round caps/joins)

Pre tieto športy nemá vhodnú ikonu Tabler, Lucide ani Phosphor, preto sú
nakreslené na mieru:

| kód | motív |
|---|---|
| badminton | košík (hlavička + perie) |
| padel | plná raketa s dierkami, mostík, krátka rúčka |
| pickleball | hranaté pádlo + dierkovaná loptička |
| floorball | hokejka so zahnutou čepeľou + dierkovaná loptička |
| beach_volleyball | volejbalová lopta (zjednodušený vzor Tabler `ball-volleyball`) nad vlnkou |
| football_tennis | lopta nad nízkou sieťou |
| triathlon | cyklista (zmenšený Tabler `bike`) nad vlnkou |
| cross_country_skiing | bežkár v kroku s dvoma palicami na plochých lyžiach |
| paddleboard | postava na doske s jednolistovým pádlom nad vlnkou |

Licencia MIT (Tabler Icons):

```
MIT License

Copyright (c) 2020-2024 Paweł Kuna

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

Licencia MIT (Phosphor Icons):

```
MIT License

Copyright (c) 2023 Phosphor Icons

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```
