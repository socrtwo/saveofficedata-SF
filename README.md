# Save Office Data

**Extract text and data from corrupt Microsoft Office and OpenDocument files — entirely in your browser.**

[![Live page](https://img.shields.io/badge/live-page-ff2e93?style=for-the-badge)](https://socrtwo.github.io/saveofficedata-SF/)
[![Releases](https://img.shields.io/github/v/release/socrtwo/saveofficedata-SF?style=for-the-badge&color=7c3aed)](https://github.com/socrtwo/saveofficedata-SF/releases)
[![License](https://img.shields.io/github/license/socrtwo/saveofficedata-SF?style=for-the-badge&color=22d3ee)](https://github.com/socrtwo/saveofficedata-SF/blob/main/LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/socrtwo/saveofficedata-SF/build.yml?style=for-the-badge&color=34d399)](https://github.com/socrtwo/saveofficedata-SF/actions/workflows/build.yml)

🌐 **Live app:** https://socrtwo.github.io/saveofficedata-SF/
📦 **Downloads:** [Releases](https://github.com/socrtwo/saveofficedata-SF/releases)
🕰 **Original project:** [saveofficedata on SourceForge](https://sourceforge.net/projects/saveofficedata/)

---

When an office document is corrupt and won't open, the words and numbers are
usually still inside the file. Save Office Data digs them out: drop the damaged
file on the page and download whatever text and data could be salvaged —
documents and presentations as `.txt`, spreadsheets as one `.csv` per sheet.

**100% client-side.** The file is read with the browser's File API and never
uploaded anywhere; the app has no server, no analytics and no external
dependencies, and works offline once loaded (it's an installable PWA).

## What it recovers

| Family | Formats | Output |
| ------ | ------- | ------ |
| Word (OOXML) | docx, docm, dotx, dotm | paragraph text + headers/footers/notes/comments → `.txt` |
| Excel (OOXML) | xlsx, xlsm, xltx, xltm (+ xlsb string salvage) | shared strings + cell values → one `.csv` per sheet |
| PowerPoint (OOXML) | pptx, pptm, ppsx, ppsm | slide text in reading order + notes → `.txt` |
| OpenDocument | odt, ott, ods, ots, odp, otp (+ OpenOffice 1.x sxw/sxc/sxi) | text → `.txt`, spreadsheets → `.csv` per sheet |
| Office 97-2003 (OLE2) | doc, xls, ppt | best-effort stream salvage: Word text window, BIFF cell records, PowerPoint text atoms |
| Rich Text | rtf | parsed text → `.txt` |
| Plain | txt, csv | encoding cleanup passthrough |
| Anything unreadable | — | printable-string sweep (ASCII + UTF-16) |

Corruption tolerance is the point, not an afterthought:

- **Broken zip containers** — when the central directory is missing or lies,
  entries are recovered one-by-one by scanning for `PK\x03\x04` local headers.
- **Corrupt DEFLATE streams** — decompression uses the
  [Immortal Inflater](https://github.com/socrtwo/Universal-File-Repair-Tool),
  which returns partial data instead of throwing.
- **Malformed XML** — all text mining is tolerant pattern matching; a broken
  tag never aborts extraction.
- **Concatenated/embedded files** — the S2 File Identifier runs first, splits
  foreign segments out (each downloadable), and extraction proceeds on the rest.

## Using it

1. Open **https://socrtwo.github.io/saveofficedata-SF/** (or a
   [release bundle](https://github.com/socrtwo/saveofficedata-SF/releases) —
   every platform zip is the same app plus a launcher).
2. Drop the damaged file on the page.
3. Review the identifier panel, preview the recovered text/data, and download
   the pieces you need — individually or as one zip.

More detail in [instructions.html](instructions.html).

### Run locally

```bash
git clone https://github.com/socrtwo/saveofficedata-SF.git
cd saveofficedata-SF/web
python3 -m http.server 8080
# open http://localhost:8080
```

### Test

```bash
node scripts/test-extract.mjs   # engine smoke tests (builds corrupt fixtures in-test)
```

## Releasing

Push a `v*` tag (or run the *Build & publish multi-platform releases* workflow
manually) and CI builds Windows/macOS/Linux/ChromeOS/Android/iOS/Web bundles
with SHA-256 sums and attaches them to a GitHub Release:

```bash
git tag v1.0.0 && git push origin v1.0.0
```

Local dry-run: `bash scripts/build-releases.sh v1.0.0` → artifacts in `dist/`.

The live page deploys from `web/` via GitHub Pages on every push to `main`.

## Repository layout

```
web/        the app: index.html, app.js, extract.js (engine), immortal-inflate.js,
            s2-file-id.js, PWA shell (manifest, sw.js, icons)
scripts/    release packaging, per-platform launchers, icon generator, smoke tests
legacy/     the original 2010 Perl CGI service, preserved (see legacy/README.md)
.github/    CI (build.yml), Pages deploy (pages.yml), releases (release.yml)
```

## History & credits

This project began in 2010 as Paul Pruitt's free **"Corrupt Office Document
Text/Data Extracting Service"** at saveofficedata.com — a Perl CGI on a Windows
server that ran uploaded files through command-line converters:
[SILVERCODERS DocToText](http://silvercoders.com/),
[Sandeep Kumar's docx2txt](http://docx2txt.sourceforge.net/),
Ccy's *coffec* / *no-frills unzipper*, and the
[corrupt pptx2txt](https://sourceforge.net/p/corruptpptx2txt/home/) offshoot.
The historical source is preserved in [`legacy/`](legacy/), and the project
owner approved remaking it in another language. This repository is the
canonical, actively-maintained home; the extraction ideas of those original
tools live on in `web/extract.js`, now running in your browser instead of on a
server.

Maintained by [@socrtwo](https://github.com/socrtwo) (Paul Pruitt,
socrtwo@s2services.com). Part of the S2 recovery-tools suite alongside
[pptxrecovery](https://github.com/socrtwo/pptxrecovery-SF),
[damageddocx2txt](https://github.com/socrtwo/damageddocx2txt-SF),
[oorecovery](https://github.com/socrtwo/oorecovery-SF) and
[Immortal-Zip](https://github.com/socrtwo/Immortal-Zip).

## License

MIT — see [LICENSE](LICENSE).
