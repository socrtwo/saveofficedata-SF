# Legacy: the original saveofficedata.com service (2010-2011)

This folder preserves the historical source of the SourceForge project
[saveofficedata](https://sourceforge.net/projects/saveofficedata/) — Paul
Pruitt's free **"Corrupt Office Document Text/Data Extracting Service"** that
ran at `www.saveofficedata.com`. It is kept for reference only and is **not
used by the modern app** in [`../web/`](../web/).

## How the original worked

Users uploaded a corrupt Office file through a web form; a Perl CGI script on
a Windows IIS server then shelled out to a battery of command-line converters
and returned links to the extracted text/CSV:

| Pass | Tool | What it did |
| ---- | ---- | ----------- |
| alg-version-1 | SILVERCODERS DocToText (`--fix-xml`) | text extraction with XML repair |
| alg-version-2 | SILVERCODERS DocToText (`--strip-xml`) | text extraction with tags stripped |
| alg-version-3 | Ccy's `coffec.exe` | docx/pptx → txt, xlsx → csv (all sheets concatenated) |
| alg-version-4 | Sandeep Kumar's docx2txt / corrupt pptx2txt | alternate docx/pptx extraction |
| alg-version-5 | `no-frills` unzip + manifest.xml swap + 7-Zip repack | ODF repair trick that often let OpenOffice reopen a refused file |

## Files

- `upload.cgi` — the Perl CGI (version 0.62), exactly as migrated from
  SourceForge.
- `index.html`, `instructions.html` — the original XHTML front-end pages.
- `ms-office-extractor-icon.gif` — the original site icon.
- `release notes.txt` — release notes for 0.62 (the Perl version), including
  where to get the external executables.
- `release notes 1.0.txt`, `convert.php` — from the later "Version 1.0"
  SourceForge file drop (2011), when parts of the service were being redone
  in PHP.

## Why it was replaced

The service depended on a Windows server, uploads of user data, and several
closed-source Windows executables. The maintainer approved remaking it in
another language: the modern replacement in `../web/` performs the same
extractions 100% client-side in the browser, so nothing is ever uploaded.
