# Kaartlagen Duitsland en Polen

Plan (2 december 2026) om de Detailcharts-kaarten voor temperatuur, luchtvochtigheid en
windsnelheid van Duitsland en Polen in dezelfde kaartweergave te tonen als die van
Nederland, België en Luxemburg.

## Wat Detailcharts publiceert

Gecontroleerd op `detailcharts.agroexact.com` en in `agroexact/detailcharts`
(`modal_app.py`, `config/de/base.yaml`, `config/pl/base.yaml`).

| Regio | Prefix | Ritme | Box (WGS84) | PNG | Waardenraster |
|---|---|---|---|---|---|
| NL+BE+LU+DE-strook | (root) | 10 min | 2,4–7,6 O, 49,3–53,7 N | 521×709 | 260×354, ~0,18 MB |
| Duitsland | `de/` | 60 min, ~1 uur achter | 5,1–15,8 O, 46,8–55,5 N | 1071×1394 | 536×697, ~0,75 MB |
| Polen | `pl/` | 10 min | 13,3–24,3 O, 48,9–55,0 N | 1101×993 | 550×496, ~0,55 MB |

- Elke prefix heeft een eigen `latest.json` (`region`, `cadence_minutes`, `stamp`,
  `variables`) en dezelfde `<variabele>/<stamp>.{json,png,bin}` als nu.
- Legenda, eenheden, schaal/offset en projectie zijn identiek over de regio's.
- Elke regio kleurt alleen het eigen land in. Alleen de 20 km-strook Duitsland achter de
  Nederlandse/Belgische grens zit in twee kaarten (Benelux en DE).
- Frames blijven minstens 13 uur staan; de app kijkt 12 uur terug.

## Besluiten

- **Duitsland loopt een uur achter.** Een DE-frame met tijd T is te zien voor
  schuiftijden in [T, T+60 min). In het laatste uur van de loop is er dus geen Duitse
  kaart; daarvóór wel. Onder de legenda staat dan tot hoe laat de Duitse kaart reikt.
- **Polen gaat mee.** ExactCast is nog een privétest, dus licenties en bronvermelding
  (eDWIN, IMGW, ČHMÚ) hoeven nu niet. Wel nodig vóór een publieke release.

## Ontwerp

1. **Eén kaart, één schuifbalk.** De schuifbalk loopt over de vereniging van alle
   frametijden in de laatste 12 uur (gerekend vanaf het nieuwste frame van welke regio
   ook). Elke regio toont op tijd t het nieuwste eigen frame ≤ t, zolang t binnen
   `max(ritme, 30 min)` daarvan valt; anders niets.
2. **Tekenvolgorde DE → PL → Benelux.** In de grensstrook ligt de Benelux-kaart (10 min,
   verser) bovenop. Een getal wordt gelezen uit de bovenste regio die op die plek een
   frame heeft; nodata valt door naar de regio eronder. Kaart en getal kloppen zo altijd.
3. **Alleen laden wat nodig is.** Overlays alleen voor regio's die in beeld zijn;
   waardenrasters alleen voor regio's waarin een opgeslagen locatie ligt. De
   rastercache per bron is begrensd in bytes in plaats van in aantal.
4. **Een regio die uitvalt, houdt de rest niet tegen.** "Niet beschikbaar" alleen als
   geen enkele regio laadt.
5. **De DE-loop vraagt alleen uurframes op**, afgeleid uit `cadence_minutes` in
   `latest.json`, in plaats van 404's op tijdstippen die niet bestaan.

## Fases

0. **Controle**: feeds, legenda's, bewaartermijn (gedaan, zie boven).
1. **Kern** (`core/fields`): bron per regio, loop naar ritme, gezamenlijke tijdlijn,
   frame per regio op tijd t, uitlezen over regio's, viewport-test. Met tests in
   `tests/fields.test.ts`.
2. **Kaartlaag** (`ui/fields/useFields.ts`, `FieldLayer.tsx`, `ui/radar/FullMap.tsx`):
   één hook over alle regio's, overlays per regio in de juiste volgorde, alleen in beeld.
3. **Bubbels, grafiek, legenda, teksten**: waarden over regio's, grafiek over de
   gezamenlijke tijdlijn, melding tot hoe laat Duitsland reikt, vertalingen.
4. **Afronden**: typecheck, lint, tests; geheugen meten op een toestel. Is het te veel,
   dan in Detailcharts de DE/PL-PNG's op halve resolutie exporteren (`cols` in
   `webexport`).

## Stand (2 december 2026)

Fases 0–3 zijn gebouwd; typecheck, lint en alle tests slagen. Tegen de live feeds
gecontroleerd: DE 13 uurframes (11 op de schuifbalk), PL en Benelux elk 33; op het
nieuwste moment geen Duitse kaart, een uur eerder wel; Berlijn (in de Poolse box, buiten
het Poolse land) leest correct de Duitse kaart.

- `core/fields/index.ts`: regio's, prefix per regio, loop naar ritme, `mergedTrack`,
  `regionFrameAt`, `framesOnTrack`, `sampleRegions`, `boundsInView`, rastercache in bytes.
- `ui/fields/useFields.ts`: één hook over alle regio's.
- `ui/fields/FieldLayer.tsx`: `FieldLayers` met een onzichtbare ankerlaag per regio, zodat
  de volgorde niet afhangt van wanneer een regio in beeld komt.
- `ui/fields/FieldLegend.tsx`: regel "Duitsland t/m 13:00" onder de legenda.
- `tests/fieldRegions.test.ts`: de nieuwe regels.

Nog te doen op een toestel: geheugen meten (fase 4) en kijken of de lagen in de juiste
volgorde liggen.

## Open voor later

- Licentie eDWIN en bronvermelding IMGW, ČHMÚ, LHMT, DWD vóór een publieke release.
- Geheugengebruik op een echte iPhone met Benelux + DE in beeld (~33 + 13 overlays).

## Instelling: onzekerheid laten vervagen

In het lagenmenu van de kaart staat bij temperatuur, vochtigheid en wind een schakelaar
"Onzekerheid laten vervagen" (`Prefs.fieldFade`, standaard aan). Uit tekent de app per
frame `<stamp>_solid.png`: dezelfde kleuren, ondoorzichtig overal waar het veld
gedefinieerd is (het eigen land van de regio). De fade zit in de PNG zelf, dus die
tweede PNG moet uit de pipeline komen (`agroexact/detailcharts`, `webexport.export_frame`
en `modal_app.upload_run`); die is nog niet gebouwd. Tot de pipeline `png_solid` in de
framedocumenten zet, is de schakelaar verborgen. Frames zonder solid-versie blijven
vervaagd getekend.
