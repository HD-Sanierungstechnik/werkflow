/**
 * Text aus PDF-Anhängen (nur Dokumente mit Textebene, z. B. aus Fachsoftware erzeugte Angebote).
 * Gescannte PDFs ohne Textebene liefern `null`: Texterkennung (OCR) ist geplant, nicht gebaut.
 */
import { extractText, getDocumentProxy } from 'unpdf';

export async function pdfToText(content: Uint8Array): Promise<string | null> {
  try {
    const pdf = await getDocumentProxy(new Uint8Array(content));
    const { text } = await extractText(pdf, { mergePages: true });
    const t = (Array.isArray(text) ? text.join('\n') : text).trim();
    return t.length >= 10 ? t : null;
  } catch {
    return null;
  }
}
