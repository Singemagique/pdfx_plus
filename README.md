<div align="center">

# PDFx

**One file. Many documents. Still a PDF.**

<br>

<a href="https://pub-2f99e567a5f04aefb5e8cb75acb90ef7.r2.dev/PDFx.zip">
  <img src="https://img.shields.io/badge/Download-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download" height="44">
</a>

<br>
<br>

[![License: MIT](https://img.shields.io/badge/License-MIT-2e7d32?style=flat-square)](LICENSE)
&nbsp;
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-555?style=flat-square)](#)
&nbsp;
[![Format spec](https://img.shields.io/badge/format-spec-e08a00?style=flat-square)](SPEC.md)

<br>

<img src="assets/pdfx.png" alt="PDFx editor" width="820">

</div>

<br>

## What it is

PDFx is an open, backwards compatible extension of PDF that bundles many documents into a single file, plus a lightweight desktop editor for macOS, Windows, and Linux.

A `.pdfx` file is a fully valid PDF: open it anywhere and every page shows in sequence. Open it in PDFx and it splits back into the original documents. Plain single PDFs work as they are.

Drag and drop `.pdf` or `.pdfx` files anywhere in the window. Each document renders as a card of pages that wrap into rows to fit the window, and documents stack vertically; newly added documents are zoomed to fit and scrolled into view. Reorder or remove them, then **Export .pdfx** to save the whole collection as one file.

Beyond bundling, PDFx is a full editor: page transforms (rotate/crop), PNG stamps, annotations (text, ink, highlight, shapes), AcroForm form filling, **true** content redaction, and digital signatures — visual/ink plus cryptographic **PAdES** (baseline B-B through long-term **B-LT/B-LTA**) from a `.p12`/PFX file, a PKCS#11 smart card, or the Windows certificate store. Edits flatten into the PDF so any viewer sees them, and are mirrored in a backward-compatible manifest so a `.pdfx` reopens fully editable.

**Protected PDFs.** A PDF whose author restricted what readers may do (an owner password: no
printing, no copying text, no changes) opens without a password, as in any viewer, and PDFx says
what its permissions allow when it opens, or when its pages are added, pasted or dropped into
another document. Exports keep those restrictions: the saved PDF, ZIP entry or .pdfx is encrypted
again with the same permissions, and the "Saved" message lists them. What the permissions don't
allow is refused with a message that names the document and, when the protected pages sit in
another document, which pages come from which protected file: changing the pages (annotations,
crop, redaction) needs the "changes" permission, and copying pages into a new PDF needs "assemble
pages" or "changes". Such a document can't be signed yet, and a .pdfx can't mix it with documents
that are restricted differently (save it on its own, or export as PDF or ZIP). Copy Page Text needs
the "copying text" permission; Find still searches the text. Text recognition works on a protected
PDF when its permissions allow changes and copying text; otherwise its pages are left out, and the
Recognize Text dialog says how many. PDFs that need a password to open are not supported yet.

See [SPEC.md](SPEC.md) for the format. It is short: the entire trick is one embedded JSON manifest.

## Text recognition (OCR)

PDFx can recognize the text in scanned pages and photos, so you can find words in them with Find
(Ctrl/Cmd+F), copy their text, and export PDFs that other apps can search too.

- **Runs on this computer. Nothing is uploaded.** Recognition uses the Tesseract engine, compiled to
  WebAssembly and bundled with the app, in a separate background process whose network functions
  are disabled (CI also runs it with no network at all). Your pages never leave your machine. The
  only download is language data you add yourself (see **Languages**).
- **Recognizing text does not change your pages.** It never changes or re-encodes the page images;
  an invisible text layer is added when you export (PDF, ZIP or .pdfx). (Redaction does rewrite a
  scan image: see below.) **Document ▸ Include Recognized Text When Exporting** (on by default)
  turns that off. When you sign, the Sign dialog shows **Include recognized text
  (machine-generated, not reviewed)** if the signed pages have recognized text; it is unticked by
  default, because the signature would also cover that text.
- **Searchable, not "accessible".** The text layer makes a scanned PDF searchable and its text
  copyable. It does not add the structure (tags, reading order, alternative text) that accessible
  PDFs need, so PDFx never calls its output an accessible PDF.
- **What it is for.** Recognizes printed text. Handwriting, curved book pages and photos with heavy
  perspective may give poor results. Right-to-left scripts (Arabic, Hebrew, Persian) are not
  supported yet.
- **When it runs.** Photos you import as images are recognized automatically (**Recognize imported
  photos automatically**, on by default). Scanned PDFs are recognized when you ask, unless you tick
  **Recognize scanned pages when I open PDFs** (off by default); both settings are in the Recognize
  Text dialog. To start it: **Document ▸ Recognize Text…** (Ctrl/Cmd+Shift+R), **Document ▸
  Recognize Text on All Scanned Pages**, the **Recognize Text** toolbar button (shown while scanned
  pages are waiting), the **Scanned · Recognize text** chip on a document, the **Recognize text**
  prompt in Find, or the banner in the full-page view. Pages that already have searchable text,
  including text another OCR tool added, are skipped and say so.
- **Checking the result.** **Document ▸ Show Recognized Text** draws the recognized words over the
  page in the full-page view, with a dotted underline under low-confidence words; press `]` and `[`
  to step through them. **Document ▸ Copy Page Text** copies a page's searchable text, the same
  text Find searches: its own text and/or the recognized words, without words under a redaction.
  **Replace
  Recognized Text…** recognizes pages again (for example with other languages) and **Remove
  Recognized Text** takes the text off; both work on text PDFx recognized, including a layer PDFx
  saved in a file you reopen, and both can be undone.
- **Keeping it.** Recognition is kept while the file is open. Export or save as .pdfx to keep it.
  Word confidence is kept only while the file is open: after reopening, the saved words show
  without underlines.
- **Redaction.** Redacting part of a scan always removes the recognized words under the box; how
  much of the image goes depends on how the image is stored. Black-and-white scans (fax/CCITT,
  JBIG2) and losslessly compressed grey or colour scans usually keep everything but the covered
  pixels, which are blanked in a lossless copy of the image. Colour and greyscale JPEG scans and
  photos, including photos imported into PDFx, usually lose the whole image and its recognized
  text instead, because a lossless copy of a JPEG is more than twice its size. Images in CMYK or
  with a colour profile, transparency or JPEG 2000 compression, images drawn tilted on the page
  and very large images are always removed whole. Either way nothing under
  the box survives, and the note next to the Redact tool says so when the whole image goes.
  Redacting a page of a PDF that
  PDFx already made searchable removes that page's recognized text; run Recognize Text again to
  restore it.
- **Languages.** English, German, French and Spanish are included. 31 more can be added from the
  language picker in the Recognize Text dialog: Bulgarian, Catalan, Chinese (Simplified and
  Traditional), Croatian, Czech, Danish, Dutch, Estonian, Finnish, Greek, Hindi, Hungarian,
  Indonesian, Italian, Japanese, Korean, Latvian, Lithuanian, Norwegian, Polish, Portuguese,
  Romanian, Russian, Serbian (Cyrillic), Slovak, Slovenian, Swedish, Turkish, Ukrainian and
  Vietnamese. Nothing is downloaded until you press **Download** on a prompt that names the
  language, its size and the host, **cdn.jsdelivr.net** (jsDelivr, serving the
  `@tesseract.js-data` packages). The file is checked against a size and SHA-256 hash built into
  the app, then stored on this computer and used offline after that. **Install from file…** (in
  the picker, and offered when a download can't finish) installs a `.traineddata` or
  `.traineddata.gz` file under 100 MB: one of those catalogue files is recognised by the same
  built-in hashes. **Your own language files** (any other Tesseract LSTM model, for example from
  `tessdata_best` or `tessdata_fast`) can be installed from the language picker too, after a
  warning that PDFx can't verify them: only use files from sources you trust. PDFx refuses files
  that aren't Tesseract LSTM models, and leaves out any engine settings built into a file
  (`lang.config`, which some official files have, such as the Chinese, Japanese and Korean ones), so
  its results can differ from other apps'. It tests each file in a separate, short-lived process
  before adding it, keeps it apart from PDFx's own language files, and lists it as **Not
  verified**, with **Remove**. You can add up to 24. An administrator can place
  catalogue files in the app's `resources/ocr/tessdata/` folder; they are checked against the
  built-in hashes, and other files there are ignored.
- **Engine.** The text-recognition engine is Tesseract 5.5.5 with Leptonica 1.87.0, compiled to
  WebAssembly by PDFx from the upstream sources, reproducibly (see
  [`build/ocr-core/README.md`](build/ocr-core/README.md)).
- **Licences.** The engine, the libraries linked into it and the language data have their own
  licences. Their texts ship with the app in `resources/licenses/` (Windows:
  `<install folder>\resources\licenses\`; macOS: `PDFx.app/Contents/Resources/licenses/`; Linux
  .deb and .rpm: `/opt/PDFx/resources/licenses/`; the AppImage carries the same folder inside its
  image), with
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) listing each component.

## How to run

Built with Electron, Vite, TypeScript, and React. PDF rendering by [pdf.js](https://mozilla.github.io/pdf.js/), assembly by [pdf-lib](https://pdf-lib.js.org/).

```bash
yarn              # install
yarn dev          # run in development
yarn build:mac    # package for macOS
yarn build:win    # package for Windows
yarn build:linux  # package for Linux (AppImage, deb, rpm)
yarn test:run     # all tests
yarn test:ocr     # the OCR tests that run the real engine (see CONTRIBUTING.md)
```

## License

MIT
