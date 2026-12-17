import { useSyncExternalStore } from 'react';
import type { CatalogItem, PackVariant } from '../types';
import { SAP_SOURCE } from './variants';

/**
 * Référentiel SAP : l'extrait complet des fiches article (des dizaines de milliers de lignes).
 * Trop gros pour la base d'articles (navigateur, synchronisation) : il est gardé à part, sous forme compacte,
 * dans IndexedDB et dans l'espace partagé. Un article du référentiel est proposé à la recherche et utilisé
 * pour générer une PL comme un article de la base ; la base reste prioritaire.
 */

/** [code, désignation, qté/colis, type, L, l, H (cm), brut/unité, net/unité (kg)] */
export type RefRow = [string, string, number, string, number, number, number, number, number];
export interface RefMeta {
  count: number;
  updatedAt: number;
  source: string;
}
export interface RefPayload {
  meta: RefMeta;
  rows: RefRow[];
}

const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

let rows: RefRow[] = [];
let meta: RefMeta | null = null;
let byCode = new Map<string, RefRow>();
const cache = new Map<string, CatalogItem>();
const listeners = new Set<() => void>();
let version = 0;

function install(p: RefPayload | null) {
  rows = p?.rows ?? [];
  meta = p ? { ...p.meta, count: rows.length } : null;
  byCode = new Map(rows.map((r) => [key(r[0]), r]));
  cache.clear();
  hay = null;
  version++;
  listeners.forEach((l) => l());
}

let hay: string[] | null = null;
/** lignes dont le code ou la désignation contient le texte (sans espaces ni ponctuation) */
export function refCandidates(q: string, max = 2000): CatalogItem[] {
  const ks = q.split(/\s+/).map(key).filter(Boolean);
  const whole = key(q);
  if (whole.length < 2 || !rows.length) return [];
  if (!hay || hay.length !== rows.length) hay = rows.map((r) => key(r[0]) + ' ' + key(r[1]));
  const out: CatalogItem[] = [];
  for (let i = 0; i < rows.length && out.length < max; i++) {
    const h = hay[i];
    if (h.includes(whole) || ks.every((k) => h.includes(k))) out.push(rowItem(rows[i]));
  }
  return out;
}

/** code du référentiel à un caractère près (photo mal lue), s'il est unique */
export function refNear(code: string): CatalogItem | undefined {
  const t = key(code);
  if (t.length < 7) return undefined;
  let hit: RefRow | undefined;
  for (const r of rows) {
    const k = key(r[0]);
    if (k.length !== t.length) continue;
    let d = 0;
    for (let i = 0; i < k.length && d < 2; i++) if (k[i] !== t[i]) d++;
    if (d === 1) {
      if (hit) return undefined;
      hit = r;
    }
  }
  return hit ? rowItem(hit) : undefined;
}

export const refMeta = () => meta;
export const refRows = () => rows;

export function useSapRef(): RefMeta | null {
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => version,
  );
  return meta;
}

export function toRow(it: CatalogItem): RefRow {
  return [it.code, it.description, it.qtyPerPackage, it.packageType, it.length, it.width, it.height, it.grossWeightPerUnit, it.netWeightPerUnit];
}

export function rowItem(r: RefRow): CatalogItem {
  const hit = cache.get(r[0]);
  if (hit) return hit;
  const [code, description, qty, type, L, W, H, gross, net] = r;
  const v: PackVariant = {
    qtyPerPackage: qty,
    packageType: type,
    length: L,
    width: W,
    height: H,
    volumePerPackage: Math.round(((L * W * H) / 1e6) * 10000) / 10000,
    netWeightPerUnit: net,
    grossWeightPerUnit: gross,
    mixed: false,
    source: SAP_SOURCE,
    count: 10,
  };
  const it = {
    id: `sapref-${code}`,
    code,
    pn: code,
    description,
    descSap: true,
    unit: 'PCS',
    ...v,
    hsCode: '',
    origin: '',
    source: 'Référentiel SAP',
    fromRef: true,
    variants: [v],
  } as unknown as CatalogItem;
  cache.set(code, it);
  return it;
}

/** article du référentiel pour un code ou un PN (zéro de tête perdu toléré) */
export function refItem(code: string): CatalogItem | undefined {
  const k = key(code);
  if (!k) return undefined;
  const r = byCode.get(k) ?? (/^\d{6,7}$/.test(k) ? byCode.get(k.padStart(8, '0')) : undefined);
  return r ? rowItem(r) : undefined;
}

export const isRefItem = (it: CatalogItem) => !!(it as { fromRef?: boolean }).fromRef;

// ---------- persistance locale (IndexedDB) ----------
const DB = 'plgen-ref';
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function kv<T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction('kv', mode);
    const q = op(t.objectStore('kv'));
    q.onsuccess = () => res(q.result as T);
    q.onerror = () => rej(q.error);
  });
}

export async function loadRefLocal(): Promise<RefMeta | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const p = await kv<RefPayload | undefined>('readonly', (s) => s.get('ref'));
    if (p?.rows?.length) install(p);
  } catch {
    /* navigateur sans IndexedDB : référentiel indisponible */
  }
  return meta;
}

export async function setRef(p: RefPayload | null): Promise<void> {
  install(p);
  if (typeof indexedDB === 'undefined') return;
  try {
    await kv('readwrite', (s) => (p ? s.put(p, 'ref') : s.delete('ref')));
  } catch {
    /* gardé en mémoire pour la session */
  }
}

/** remplace le référentiel par un nouvel extrait (articles déjà validés par parseSapMaster) */
export async function saveRefFromItems(items: CatalogItem[], source: string): Promise<RefMeta> {
  const p: RefPayload = { meta: { count: items.length, updatedAt: Date.now(), source }, rows: items.map(toRow) };
  await setRef(p);
  return p.meta;
}

// ---------- échange compressé (espace partagé) ----------
async function pipe(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Blob([data as BlobPart]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}
export async function packRef(p: RefPayload): Promise<string> {
  const gz = await pipe(new TextEncoder().encode(JSON.stringify(p)), new CompressionStream('gzip'));
  let s = '';
  for (let i = 0; i < gz.length; i += 0x8000) s += String.fromCharCode(...gz.subarray(i, i + 0x8000));
  return btoa(s);
}
export async function unpackRef(b64: string): Promise<RefPayload> {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const raw = await pipe(u, new DecompressionStream('gzip'));
  return JSON.parse(new TextDecoder().decode(raw)) as RefPayload;
}
export function currentPayload(): RefPayload | null {
  return meta ? { meta, rows } : null;
}
