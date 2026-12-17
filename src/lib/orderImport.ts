import type { CatalogItem } from '../types';
import { detectHeaderRow, detectMapping } from './detect';
import { parseNumber } from './parseValues';
import { modelKey } from './generate';
import { refItem, refNear, refRows, rowItem } from './sapRef';

/**
 * Bon de commande client (Excel, PDF, photo) → lignes article + quantité.
 * Les articles sont reconnus par leur code ou leur PN dans la base, à défaut par leur désignation.
 */
export interface OrderLine {
  code: string;
  pn: string;
  quantity: number;
  description: string;
  /** comment l'article a été reconnu */
  match: 'code' | 'approx' | 'designation' | 'sap' | 'inconnu';
  /** texte de la ligne d'origine, pour vérifier */
  raw: string;
}

const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const UNIT_RE = /^(PCS?|PCE|PC\.|EA|EACH|UN|UNIT[EÉ]?S?|U|ST|STK|PI[EÈ]CES?|PZ|NOS?|SET|KIT)\.?$/i;
// code produit Grundfos plausible : 8 chiffres, ou 2-4 chiffres + lettres + chiffres (05001K21, 14A21912)
const LOOKS_CODE = /^(\d{8}|\d{2,4}[A-Z]{1,2}\d{2,4}[A-Z0-9]?)$/;

function asNumber(tok: string): number | null {
  const t = tok.trim();
  if (!/^\d{1,6}([.,]\d{1,3})?$/.test(t) && !/^\d{1,3}([ ., ]\d{3})+([.,]\d{1,3})?$/.test(t)) return null;
  return qtyNumber(t);
}

/** « 6,000 » ou « 6.000 » dans une colonne de quantités : 6 pièces (format SAP), pas 6 000 */
function qtyNumber(t: string): number | null {
  const s = t.trim();
  const m = s.match(/^(\d{1,5})[.,]000$/);
  if (m) return Number(m[1]);
  const n = parseNumber(s);
  return Number.isFinite(n) ? n : null;
}

/** quantité d'une ligne sans colonne « Quantité » reconnue */
function guessQuantity(tokens: string[], codeIdx: number): number | null {
  const after = tokens.slice(codeIdx + 1);
  // 0) prix unitaire × quantité = total sur la ligne : la quantité est le facteur entier (« 472.55  10  4,725.50 » → 10)
  const nums = after.map(asNumber).filter((n): n is number => n !== null && n > 0);
  for (let i = 0; i + 2 < nums.length; i++) {
    const [a, b, c] = [nums[i], nums[i + 1], nums[i + 2]];
    if (Math.abs(a * b - c) <= Math.max(0.02, c * 0.005)) {
      const intA = Number.isInteger(a);
      const intB = Number.isInteger(b);
      if (intB && !intA) return b;
      if (intA && !intB) return a;
      if (intA && intB) return Math.min(a, b);
    }
  }
  // prix unitaire puis total en fin de ligne (« 50 HZ  1362,20  2724.40 ») : quantité = total ÷ prix
  // (montants nuls — TVA, frais — ignorés ; on part de la fin de la ligne)
  const decs = after.filter((t) => asNumber(t) !== null && /\d[.,]\d{2}$/.test(t)).map((t) => asNumber(t)!).filter((n) => n > 0);
  for (let j = decs.length - 1; j >= 1; j--) {
    const [p, tot] = [decs[j - 1], decs[j]];
    const q = tot / p;
    if (q >= 1 && Math.abs(q - Math.round(q)) < 0.001 && q < 100000) return Math.round(q);
  }
  // prix et total seuls : total ÷ prix entier
  for (let i = 0; i + 1 < nums.length; i++) {
    const q = nums[i + 1] / nums[i];
    if (nums[i] >= 1 && q >= 2 && Math.abs(q - Math.round(q)) < 0.001 && q < 100000) {
      // seulement s'il n'y a pas d'autre nombre entier plausible entre les deux (sinon c'est l'étape 2)
      if (nums.length === 2) return Math.round(q);
    }
  }
  // 1) nombre suivi d'une unité (6 PCS, 2 PCE…)
  for (let i = 0; i < after.length - 1; i++) {
    const n = asNumber(after[i]);
    if (n !== null && n > 0 && UNIT_RE.test(after[i + 1])) return n;
  }
  // 1 bis) collé à l'unité (6PCS)
  for (const t of after) {
    const m = t.match(/^(\d{1,5})(PCS?|PCE|EA|UN|U)$/i);
    if (m) return Number(m[1]);
  }
  // 2) premier nombre après la désignation (dernier mot contenant une lettre) : les suivants sont les prix
  let lastAlpha = -1;
  after.forEach((t, i) => {
    if (/[A-Za-zÀ-ÿ]/.test(t) && asNumber(t) === null) lastAlpha = i;
  });
  for (const t of after.slice(lastAlpha + 1)) {
    const n = asNumber(t);
    if (n !== null && n > 0 && n < 100000) return n;
  }
  // 3) nombre avant le code (colonne Qté en premier, mais pas un n° de poste 10, 20, 0010…)
  for (const t of tokens.slice(0, codeIdx).reverse()) {
    const n = asNumber(t);
    if (n !== null && n > 0 && !/^0\d/.test(t) && !(n % 10 === 0 && codeIdx > 1)) return n;
  }
  return null;
}

export function extractOrder(tables: string[][][], catalog: CatalogItem[]): OrderLine[] {
  const byKey = new Map<string, CatalogItem>();
  for (const it of catalog) {
    for (const k of [it.code, it.pn]) {
      const n = norm(k ?? '');
      if (n.length >= 5 && !byKey.has(n)) byKey.set(n, it);
    }
  }
  const nearCodes = [...byKey.keys()].filter((k) => k.length >= 7);
  // désignations : modèle (2 premiers mots) unique dans la base, ex. « CR10-6 A-FJ-A-E-HQQE »
  const byModel = new Map<string, CatalogItem | null>();
  for (const it of catalog) {
    const k = norm(modelKey(it.description ?? ''));
    if (k.length >= 6) byModel.set(k, byModel.has(k) ? null : it);
  }

  // référentiel SAP : désignations uniques des articles absents de la base
  const refModel = new Map<string, CatalogItem | null>();
  for (const r of refRows()) {
    const k = norm(modelKey(r[1] ?? ''));
    if (k.length >= 6 && !byModel.has(k)) refModel.set(k, refModel.has(k) ? null : rowItem(r));
  }

  const out: OrderLine[] = [];
  for (const rows0 of tables) {
    const rows = rows0.filter((r) => r.some((c) => c.trim()));
    if (!rows.length) continue;
    const hr = detectHeaderRow(rows);
    const m = detectMapping(rows[hr] ?? [], rows[hr + 1] ?? []);
    // vraie ligne d'en-tête : plusieurs cellules, des mots, aucun article
    const head = rows[hr] ?? [];
    const isHeader =
      head.filter((c) => c.trim()).length >= 2 &&
      head.filter((c) => /[A-Za-zÀ-ÿ]{2}/.test(c) && !/\d{3}/.test(c)).length >= 2 &&
      !head.some((c) => c.split(/\s+/).some((t) => byKey.has(norm(t))));
    const hasQtyCol = isHeader && m.quantity !== undefined;
    for (let ri = 0; ri < rows.length; ri++) {
      if (hasQtyCol && ri <= hr) continue;
      const row = rows[ri];
      const raw = row.filter(Boolean).join('  ').trim();
      if (!raw) continue;
      // tokens avec leur cellule d'origine
      const tokens: string[] = [];
      for (const c of row) tokens.push(...c.split(/\s+/).filter(Boolean));
      // 1) code ou PN connu
      let codeIdx = tokens.findIndex((t) => byKey.has(norm(t)));
      let item = codeIdx >= 0 ? byKey.get(norm(tokens[codeIdx]))! : undefined;
      let match: OrderLine['match'] = 'code';
      // 1 bis) code lu avec un chiffre faux (photo : 92059941 pour 92959941) : un seul code de la base à un caractère près
      if (!item) {
        for (let i = 0; i < tokens.length && !item; i++) {
          const t = norm(tokens[i]);
          if (t.length < 7 || !/\d{5}/.test(t)) continue;
          const near = nearCodes.filter((k) => k.length === t.length && [...k].filter((ch, j) => ch !== t[j]).length === 1);
          if (near.length === 1) {
            item = byKey.get(near[0]);
            codeIdx = i;
            match = 'approx';
          }
        }
      }
      // 1 ter) code absent de la base mais présent dans le référentiel SAP
      if (!item) {
        for (let i = 0; i < tokens.length && !item; i++) {
          if (!LOOKS_CODE.test(tokens[i].toUpperCase())) continue;
          const r = refItem(tokens[i]);
          if (r) {
            item = r;
            codeIdx = i;
            match = 'sap';
          }
        }
      }
      // 1 quater) code du référentiel lu avec un chiffre faux
      if (!item) {
        for (let i = 0; i < tokens.length && !item; i++) {
          const t = norm(tokens[i]);
          if (t.length < 7 || !/\d{5}/.test(t) || !LOOKS_CODE.test(t)) continue;
          const r = refNear(t);
          if (r) {
            item = r;
            codeIdx = i;
            match = 'approx';
          }
        }
      }
      // 2) désignation connue (base, puis référentiel SAP)
      if (!item) {
        for (let i = 0; i < tokens.length - 1 && !item; i++) {
          const k = norm(tokens[i] + tokens[i + 1]);
          const hit = byModel.get(k) ?? refModel.get(k);
          if (hit) {
            item = hit;
            codeIdx = i + 1;
            match = 'designation';
          }
        }
      }
      // 3) code d'apparence Grundfos, absent de la base
      let unknown = '';
      if (!item) {
        codeIdx = tokens.findIndex((t) => LOOKS_CODE.test(t.toUpperCase()) && !/^\d{1,4}$/.test(t));
        if (codeIdx < 0) continue;
        unknown = tokens[codeIdx];
        match = 'inconnu';
      }
      let qty: number | null = null;
      // colonne Quantité fiable seulement si la ligne a autant de cellules que l'en-tête (PDF : cellules parfois fusionnées)
      if (hasQtyCol && row.length === head.length) {
        const n = qtyNumber(row[m.quantity!] ?? '');
        qty = n !== null && n > 0 ? n : null;
      }
      if (qty === null) qty = guessQuantity(tokens, codeIdx);
      if (qty === null || qty <= 0) {
        if (match === 'inconnu') continue;
        qty = 1;
      }
      out.push({
        code: item ? item.code : unknown,
        pn: item ? item.pn : '',
        quantity: qty,
        description: item ? item.description : row.filter(Boolean).slice(1, 3).join(' '),
        match,
        raw,
      });
    }
  }
  // même article commandé sur plusieurs lignes : quantités additionnées
  const merged = new Map<string, OrderLine>();
  for (const l of out) {
    const k = `${l.code}|${l.pn}`;
    const prev = merged.get(k);
    if (prev) prev.quantity += l.quantity;
    else merged.set(k, { ...l });
  }
  return [...merged.values()];
}

/** Photo d'un bon de commande → lignes de texte (OCR dans le navigateur) */
export async function ocrImage(file: File, progress?: (m: string) => void): Promise<string[][]> {
  const Tesseract = await import('tesseract.js');
  progress?.('Chargement du moteur de lecture…');
  const base = new URL('/tesseract/', window.location.origin).href;
  const worker = await Tesseract.createWorker('eng', Tesseract.OEM.LSTM_ONLY, {
    workerPath: `${base}worker.min.js`,
    corePath: `${base}core`,
    langPath: `${base}lang`,
    gzip: true,
  });
  try {
    progress?.('Lecture de la photo…');
    // texte épars + position de chaque mot : un tableau photographié est lu colonne par colonne,
    // on reconstitue donc les lignes d'après la hauteur des mots
    await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SPARSE_TEXT });
    const { data } = await worker.recognize(file, {}, { text: true, blocks: true });
    type W = { t: string; x0: number; x1: number; y0: number; y1: number };
    const words: W[] = [];
    for (const b of data.blocks ?? []) for (const p of b.paragraphs) for (const l of p.lines) for (const w of l.words) if (w.text.trim()) words.push({ t: w.text.trim(), ...w.bbox });
    if (!words.length) return data.text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.split(/\s{2,}/));
    return wordsToRows(words);
  } finally {
    await worker.terminate();
  }
}

/** Mots positionnés (OCR) → lignes de tableau : même hauteur = même ligne, grand écart = nouvelle cellule */
export function wordsToRows(words: { t: string; x0: number; x1: number; y0: number; y1: number }[]): string[][] {
  const hs = words.map((w) => w.y1 - w.y0).sort((a, b) => a - b);
  const mh = hs[Math.floor(hs.length / 2)] || 10;
  const rows: { cy: number; w: typeof words }[] = [];
  for (const w of [...words].sort((a, b) => a.y0 + a.y1 - (b.y0 + b.y1))) {
    const cy = (w.y0 + w.y1) / 2;
    const r = rows.find((x) => Math.abs(x.cy - cy) < mh * 0.6);
    if (r) {
      r.w.push(w);
      r.cy = (r.cy * (r.w.length - 1) + cy) / r.w.length;
    } else rows.push({ cy, w: [w] });
  }
  return rows
    .sort((a, b) => a.cy - b.cy)
    .map((r) => {
      const cells: { t: string; x1: number }[] = [];
      for (const w of r.w.sort((a, b) => a.x0 - b.x0)) {
        const cur = cells[cells.length - 1];
        if (cur && w.x0 - cur.x1 < mh * 1.2) {
          cur.t += ` ${w.t}`;
          cur.x1 = w.x1;
        } else cells.push({ t: w.t, x1: w.x1 });
      }
      return cells.map((c) => c.t);
    });
}

/** Lit un bon de commande, quel que soit son format */
export async function readOrderFile(file: File, progress?: (m: string) => void): Promise<string[][][]> {
  const name = file.name.toLowerCase();
  if (/\.(png|jpe?g|webp|heic|bmp|gif)$/.test(name) || file.type.startsWith('image/')) return [await ocrImage(file, progress)];
  const { readAnyFile } = await import('./readFiles');
  const res = await readAnyFile(file, progress);
  return res.tables.map((t) => t.rows);
}
