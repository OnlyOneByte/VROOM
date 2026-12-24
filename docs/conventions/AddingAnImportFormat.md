# Adding an import format

An import format reads another app's export, so people can bring their history into VROOM.
VROOM ships Fuelio, Fuelly, Drivvo and Simply Auto. Any other CSV can still be imported with
manual column mapping in the dialog. How much work a new format takes depends on its file:

| The export | What it takes |
|---|---|
| A CSV with one header row (Fuelly, Drivvo) | **One production file**: an entry in `MAPPING_PRESETS` |
| A CSV that needs a mapping the presets can't express yet | That entry, plus the new option in `import-mapping.ts`. Simply Auto added date parts, joined trailing cells and service names this way; per-row cars came later. That change also wired the car column through the route and the dialog, so any preset can use it now |
| Any other layout (several sections, JSON, …) | **Two production files**: a parser that implements `ImportFormat`, and its line in `IMPORT_FORMATS` |

All of these live in `backend/src/api/expenses/`. Registering the format gives you the rest:
- detection when someone picks a file;
- the format's name in the import dialog and its file types in the picker
  (`GET /expenses/import/formats`);
- the provider catalog entry (an `import` descriptor in `IMPORT_PROVIDERS`);
- the import itself: preview, row errors, units, categories and the atomic write.

The frontend needs no change.

## A CSV preset: one production file

Add an entry to `MAPPING_PRESETS` in `import-mapping-presets.ts`. The Fuelly entry:

```ts
{
  id: 'fuelly',
  label: 'Fuelly',
  signature: ['odometer', 'fillamount'],
  columns: {
    date: 'Date',
    mileage: 'Odometer',
    volume: 'Fill Amount',
    amount: 'Price',
    fuelType: 'Fuel Type',
    description: 'Notes',
  },
  dateFormat: 'mdy',
  distanceUnit: DistanceUnit.MILES,
  volumeUnit: VolumeUnit.GALLONS_US,
  categoryMap: { gas: 'fuel', fuel: 'fuel', service: 'maintenance' },
  defaultCategory: 'fuel',
},
```

| Key | What it does |
|---|---|
| `id`, `label` | The format's id (in URLs and the catalog) and the name the dialog shows |
| `signature` | Header words that identify the file. Headers are lower-cased with everything but letters and digits removed (`Fill Amount` → `fillamount`), and every word must appear in some header. When several presets match, the one with the longest signature wins. Across all formats, the first entry in `IMPORT_FORMATS` whose `detect` matches is used, and the presets come after the other formats. Pick words only this app's export has: `odometer` alone would also claim the Fuelly, Drivvo and Simply Auto exports and any plain expense CSV with an Odometer column |
| `columns` | Which header feeds each VROOM field (`date`, `vehicle`, `category`, `amount`, `mileage`, `volume`, `fuelType`, `description`, `tags`, `missedFillup`). For a preset with units, the `mileage` and `volume` headers also match when they differ only in case or punctuation (the exact header wins); the `date` column reads only its exact header. The `mileage` and `volume` columns also match with a bracketed label, as in `Odometer (km)` or `Volume (reading)`, or with a label made only of unit words after the name, as in `Odometer km`, `Volume US gallon` or `Volume Imp. gal`, unless the label names a unit of the other kind. Both kinds of label are read with the same unit words. Dotted abbreviations such as `U.K.` and `U.S.` read like `UK` and `US`, and a bare `UK` or `US` beside a volume word counts as that gallon. A label that names more than one unit, as in `Odometer (km/mi)`, `Volume (L / UK gal)`, `Volume (UK/US gallons)` or `Volume US gal or UK gal` (`or`, `and`, `vs` and `versus` may join the units), still binds its column but leaves the unit unresolved for the person to pick. So does a bare gallon beside a named one, as in `Volume (gal or UK gal)`: that is two choices, not one spelling, while `Imperial gallons` or `Imp. gal` is one. A loose or labelled match is read only when the date order or a unit differs from the preset's: a picked order or unit, a header unit, or a newly matched header that doesn't name the preset's unit. When the date order and every unit match the preset's, the import reads exactly the columns it always read, so a replayed request imports nothing new. When it does read such a column, the preview's re-import warning names it. Every other column reads only its exact header, so a replayed request binds the same columns and gets the same dedupe keys. A preset without units, such as Simply Auto, reads only its exact headers |
| `dateFormat` | `iso`, `mdy`, `dmy` or `epoch`. For a `date` column with no `dateParts`, this is the default the dialog shows, and detection only chooses between `mdy` and `dmy`: a date counts only when the import would accept it in exactly one of the two orders, time included, so `25/03/2026` means day first, `03/25/2026` and `03/25/2026T08:30:00` month first, and `02/30/2026` (a real date in neither), `02/25/2026 25:00` (a clock time the import rejects) or `04/03/2026` (in both) settles nothing. When the file's dates settle on the preset's own order, the earlier dialog's looser reading (the first two numbers of each value, so `25/03/2026 25:00` counted as day first and `03/25/2026T08:30:00` counted for neither) also gives that order or nothing, and its units are the preset's, the dialog shows them and sends the same request it always did, so a file imported before is not imported again. When they settle on the other order, settle nothing, or the earlier reading gave the other order, `dateFormat` is listed as unresolved: the picker starts empty, the preview waits until the person picks, and the preview shows the re-import warning. Picking the other order shows it too, even for a file whose dates settled on the preset's. An import request's `mdy` or `dmy` wins; any other value gets the preset's order. Year-first values such as `2026-03-25` are read the same way the import always read them in a preset file: there is no ISO option for a preset |
| `distanceUnit`, `volumeUnit` | The units the export is in when its headers name none. Values are converted to the target car's units. A label on the odometer or volume header names the file's unit when it has a whole unit word (`km`, `mi`, `L`, `US gallon`, `UK gal`, …). `import-unit-labels.ts` is the one unit vocabulary: presets match its words as whole tokens, so `imported` is not `imp`, and the Fuelio import reads the same vocabulary with the cues it always used. A bare `gal` or `gals` suggests US gallons but stays unresolved, and so does a header with no label, a label that names no unit, or one that offers a choice (`gal / gals UK`, `gal imp/US`): the column is still read. A header unit that differs from the preset's is unresolved too, like a date order that differs. When the request's or a header's unit differs from the preset's, the preview shows the re-import warning. The unit in the import request wins, then the header's unit, then the preset's |
| `categoryMap`, `defaultCategory` | The export's category values mapped to VROOM categories, and the category for a row with none. Unmapped values are listed in the preview, and the person can map them there |

The dialog remembers the date order and units a person settled for each format: a choice that
showed Choose… at detection, or one they changed in the dialog, as sent with the last successful
import. On the next import of that format by the same account in the same browser, a choice that
shows Choose… starts from the remembered one instead, and the dialog says so; a choice the file
settled keeps the file's value. A remembered choice counts as the person's pick, so the preview's
notices that rows imported before may be imported again apply to it as to any pick. The choices
live in the browser's local storage under `vroom.import.picks:<account id>`, one entry per format id,
so another account in the same browser starts from the defaults. Signing out and Remove this
device's data clear them. They never reach the server: the import request carries the same
`options.mapping` choices either way.

Optional keys for unusual files: `dateParts` (the date split over day, month and year
columns), `joinTrailingCells` (a free-text last column that may contain unquoted commas),
`nonFuelDescription` (the column that names a service or expense row) and `sourceVehicleColumn`
(the column that names the car, for a file with several cars).

## Any other layout: two production files

Write a parser file next to `fuelio-import.ts`, export an `ImportFormat`, and add it to
`IMPORT_FORMATS`:

| Member | What it must do |
|---|---|
| `id`, `label`, `accept` | Id, dialog name and file types (`CSV_ACCEPT` for a CSV) |
| `vehicleColumn` | Optional: the column that names the car, for a file with several cars. The dialog then explains that each row goes to the car whose nickname, or year, make and model, matches that column, and the preview lists rows with no match |
| `detect(sample)` | Return true only for this app's export. `sample` is the start of the file, up to `IMPORT_DETECT_SAMPLE_LENGTH` (8192) characters |
| `defaults(sample)` | Optional: the date order and units the file is likely in (`dateFormat`, `distanceUnit`, `volumeUnit`), plus `unresolved`: the ones the file doesn't settle. The dialog shows a picker for each value returned and sends the person's choice back in `options.mapping`. A picker for an unresolved field starts empty, and the import waits until the person picks |
| `toNativeCsv(text, options)` | Return VROOM's own CSV (`csv`), the category values it couldn't map (`unmappedCategories`), per-row errors (`rowErrors`) and, optionally, `notices`: plain sentences the preview shows, such as the parts of the file the import leaves out (Fuelio's photos and trip log), and `reimportWarning`: one sentence the preview shows as a warning when rows imported from this file before may be imported again. A preset's names each choice that differs from the preset's (date order, odometer unit, volume unit) and the columns it now reads that it skipped before. Read `options.mapping.targetVehicle` and `options.targetUnitsFor(vehicle)` for the car and its units, apply `options.mapping.categoryMap` (the person's category choices from the preview) over your own mapping, and read dates in `options.timeZone`. `options.scale` is the account currency's minor-unit scale (100 for cents, 1 for whole units), for a format that has to round its amounts |

### Rules a format must follow

- **Never let a parse error escape.** A file the format can't read throws a subclass of
  `CsvMappingError` with a plain message. The import route turns that into a 400. Any other
  error becomes a 500. `fuelio-import.ts` wraps every `csv-parse` call this way.
- **Don't claim other files.** `detect` must be false for every other format's export and for a
  plain expense CSV.
- **Never import a row wrong.** A row the format can't read becomes a row error with a message,
  not a guessed value.

## Tests

The **import contract** (`backend/src/test-helpers/provider-contracts/import.ts`) runs on every
entry in `IMPORT_FORMATS`. Add the format to `IMPORT_SUBJECTS` in
`backend/src/api/providers/__tests__/provider-contracts.test.ts`: a real sample export, its
number of rows, and its first row as it should import (category, amount in minor units,
mileage, volume and date). The coverage test fails until the subject is there. The contract
checks that the format:
- recognises its own sample, and the registry picks it for that sample;
- doesn't claim another format's sample, a plain expense CSV or an empty file;
- imports its sample as ready rows on the chosen car, with the first row as declared;
- imports nothing from a file that isn't its export, or fails with a user-facing error;
- when the file is cut off mid-row, imports no more than the full file and gives every dropped
  row a message, or fails with a user-facing error.

Give the format its own tests too, for anything the contract doesn't cover, such as category
mapping, unit conversion and files with several cars. See `import-mapping-presets.test.ts` and
`fuelio-import.test.ts`.

## Docs

Add the app to the import line in `README.md`.
