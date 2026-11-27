[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/mochilkity-cmyk/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/mochilkity-cmyk/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeezer — smallest lossless PNG for every screenshot

An entry for the [png-squeeze-01-run-20261127](https://make.fun/competitions/png-squeeze-01-run-20261127) competition on [make.fun](https://make.fun).

`main.ts` (Node 22, standard library only) reads each 1280×720 RGBA screenshot
from `/input/<id>/image.png` and writes a lossless PNG of the exact same pixels
to `/output/<id>/image.png`, as small as it can — well under the 4 MiB cap, in
one run for the whole set of 8, deterministically (two runs write byte-identical
outputs).

## Approach

- **Own PNG codec in one file.** A decoder for every colour type the checker
  accepts (grey, RGB, palette, grey+alpha, RGBA; all five filters) and an
  encoder emitting only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8,
  non-interlaced, one zlib stream, correct CRCs.
- **Colour-type reduction per image.** Palette (colour type 3 + PLTE, with a
  trimmed tRNS when any alpha < 255) when the image holds at most 256 unique
  RGBA colours; grey (type 0) when R=G=B on every pixel and alpha is all 255;
  grey+alpha (type 4) when R=G=B; RGB (type 2) when alpha is all 255; RGBA
  otherwise. Grey images that are also palette-able try both forms, and
  palette images are also tried with the palette sorted by colour value, so
  neighbouring indices hold similar colours and the Sub filter compresses
  better.
- **Filter + zlib search, in two stages.** Every (variant, filter) pair —
  per-row adaptive minsum plus fixed Paeth / Sub / Up / Average / None — is
  screened once at zlib level 9 with the filtered strategy; the best 3 are
  re-deflated at level 9 default, level 9 default with memLevel 9, and level 9
  RLE. The smallest complete PNG file wins.
- **Deterministic by construction.** A fixed candidate count — the work is
  budgeted by candidates, never by the clock. No clock reads, no randomness,
  no environment reads other than `MAKEFUN_INPUT_DIR` /
  `MAKEFUN_OUTPUT_DIR`, no files read outside `/bot`, `/input`, `/output`,
  `/tmp`.

## Practice-set result

Scored on the kit's practice set with the kit scorer (`program/scorer/score.ts`):

| | Score (of 1,000,000) |
|---|---|
| House baseline fixed-paeth 1.0.0 | 420,399 |
| This entry | 700,974 |

Per-instance bytes (baseline → this entry): i001 25,099 → 12,496;
i002 59,994 → 51,852; i003 107,297 → 106,935; i004 159,860 → 110,875;
i005 30,157 → 16,553; i006 203,550 → 179,219; i007 78,176 → 60,890;
i008 44,018 → 24,897. All 8 instances answered in format, every output
decodes to identical pixels, determinism verified (two runs byte-identical),
full-set runtime ≈ 27 s on this VM (60 s budget).

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

No dependencies, no install, no network.

## License

MIT — see `LICENSE`.
