// The argument that forks the OCR bundle as a one-shot language-file trial ("pdfx-ocr-validate",
// process/validate-lang.ts) instead of the OCR coordinator. Only main picks a child's arguments
// (lang-validate.ts): nothing a renderer sends can set it.

export const OCR_VALIDATE_ARG = '--pdfx-ocr-validate-lang'
