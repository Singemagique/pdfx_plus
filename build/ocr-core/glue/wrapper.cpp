// PDFx Tesseract core: the C++ side of glue/pdfx.idl (build/ocr-core).
//
// Upstream Tesseract has no WebAssembly bindings, so this file supplies the few methods the loader
// (src/shared/ocr/engine/tess-core.ts) uses that are not plain TessBaseAPI calls:
// - SetImageFile(exif, angle): reads /input, which the loader always writes as a binary P5 PGM, with
//   Leptonica's PNM reader only (no format sniffing; this core links no other image codec), and
//   returns whether an 8-bit image is now set. tesseract.js-core 7.0.0's fork had a
//   SetImageFile(exif, angle) with EXIF/angle rotation; the loader only ever passes (1, 0), so
//   anything else is refused. `false` becomes TessError('params'), or 'oom' when Leptonica printed
//   a failed allocation, so a bad image is never mistaken for Recognize's out-of-memory return code.
// - Init(datapath, language, oem) with a plain int OEM (the IDL has no enum).
// - GetHOCRText(page) returns a buffer this object owns until the next call (Tesseract's own
//   result is new[]-allocated and the binder would never free it: one leaked hOCR string per page).
// - AnalyseLayout(): Tesseract's page layout (no recognition) copied into plain ints this object
//   owns until the next call, and LayoutValue(row, field) to read them. Returns the number of rows,
//   or -1 when Tesseract returned no iterator (no blocks, or the layout failed: it does not say
//   which). The iterator never reaches JavaScript: it points into this object's results, so it must
//   not outlive them, and the binder wraps a null return in an object that traps when used. Here it
//   is freed on every return. Each row is one block or one text line:
//     0: 0 = a block, 1 = a text line of the last block row; 1: the block's PolyBlockType;
//     2-5: left, top, right, bottom in image pixels (right and bottom exclusive).
//   Blocks come in reading order, each followed by its lines (a rule or a picture usually has one
//   placeholder line, its own box). A Recognize straight afterwards reuses this layout;
//   SetImageFile drops it. Reading values leaves the layout as it is.

#include <array>
#include <cstddef>
#include <cstdio>
#include <memory>
#include <string>
#include <vector>

#include <allheaders.h>
#include <tesseract/baseapi.h>
#include <tesseract/ocrclass.h>
#include <tesseract/pageiterator.h>

namespace pdfx {

typedef tesseract::ETEXT_DESC ETEXT_DESC;

class TessBaseAPI : public tesseract::TessBaseAPI {
 public:
  int Init(const char *datapath, const char *language, int oem) {
    if (oem < 0 || oem >= tesseract::OEM_COUNT) return -1;
    return tesseract::TessBaseAPI::Init(datapath, language,
                                        static_cast<tesseract::OcrEngineMode>(oem));
  }

  bool SetImageFile(int exif, float angle) {
    if (exif != 1 || angle != 0.0f) return false;
    FILE *fp = fopen("/input", "rb");
    if (fp == nullptr) return false;
    Pix *pix = pixReadStreamPnm(fp);
    fclose(fp);
    if (pix == nullptr) return false;
    const bool ok = pixGetDepth(pix) == 8;
    if (ok) SetImage(pix);
    pixDestroy(&pix);
    return ok;
  }

  const char *GetHOCRText(int page_number) {
    char *text = tesseract::TessBaseAPI::GetHOCRText(page_number);
    hocr_.assign(text != nullptr ? text : "");
    delete[] text;
    return hocr_.c_str();
  }

  int AnalyseLayout() {
    layout_.clear();
    // false: the words are left as they are for a Recognize that follows.
    const std::unique_ptr<tesseract::PageIterator> it(
        tesseract::TessBaseAPI::AnalyseLayout(false));
    if (it == nullptr) return -1;
    do {
      if (it->IsAtBeginningOf(tesseract::RIL_BLOCK)) AddRow(*it, tesseract::RIL_BLOCK, 0);
      AddRow(*it, tesseract::RIL_TEXTLINE, 1);
    } while (it->Next(tesseract::RIL_TEXTLINE));
    // A row is 24 bytes and memory stops at 2 GiB, so the count always fits an int.
    return static_cast<int>(layout_.size());
  }

  // -1 (never a value of a row) when there is no such row or field.
  int LayoutValue(int row, int field) const {
    if (row < 0 || static_cast<size_t>(row) >= layout_.size()) return -1;
    if (field < 0 || static_cast<size_t>(field) >= layout_[row].size()) return -1;
    return layout_[row][field];
  }

 private:
  void AddRow(const tesseract::PageIterator &it, tesseract::PageIteratorLevel level, int kind) {
    int l, t, r, b;
    if (it.BoundingBox(level, &l, &t, &r, &b)) layout_.push_back({kind, it.BlockType(), l, t, r, b});
  }

  std::string hocr_;
  std::vector<std::array<int, 6>> layout_;
};

#include "glue.cpp"

}  // namespace pdfx
