import { refItem } from './sapRef';
import type { CatalogItem, GenerateOptions, PackingList, PackVariant, PLLine, PLPackage, RequestLine } from '../types';
import { norm } from './detect';
import { round } from './parseValues';
import { suggestHs } from './hsCodes';
import { applyVariant, completeDims, preferredVariant, SAP_SOURCE, variantsOf, withSite } from './variants';
import { adaptSapPacking, buildFamilyIndex, withTwinPallets } from './packIntel';

/** Recherche d'un article : code + PN, sinon code, sinon PN (insensible à la casse/espaces) */
/**
 * Article long (pompes immergées SP/SQ, moteurs MS…) : emballé couché, dans la longueur.
 * Reconnu par la désignation ou par un emballage unitaire très allongé déjà observé.
 */
export function isLongItem(item: CatalogItem | undefined): boolean {
  if (!item) return false;
  // pompes immergées SP, SQ, SQE, SQF, moteurs MS / MMS : longues, emballées couchées
  if (/^\s*(SP|SQ[EF]?|MS|MMS)\s?-?\d/i.test(item.description)) return true;
  const elongated = (l: number, w: number, h: number) => {
    const d = [l, w, h].filter((x) => x > 0).sort((a, b) => b - a);
    return d.length === 3 && d[0] >= 3 * d[1];
  };
  return (item.variants ?? []).some((v) => v.qtyPerPackage === 1 && elongated(v.length, v.width, v.height)) || (item.qtyPerPackage === 1 && elongated(item.length, item.width, item.height));
}

/** Modèle d'un article : « SQF 2.5-2 Rp 1 PARK » → « SQF 2.5-2 » (sert à trouver un article similaire) */
export function modelKey(description: string): string {
  const toks = description.toUpperCase().replace(/\bPARK\b/g, ' ').replace(/[,;]/g, ' ').trim().split(/\s+/).filter(Boolean);
  const key = toks.slice(0, 2).join(' ');
  return /\d/.test(key) && key.length >= 4 ? key : '';
}

/**
 * Article vu uniquement en colis partagé (pas d'emballage propre connu) : on reprend l'emballage
 * unitaire d'un article du même modèle (ex. SQF 2.5-2 Rp 1 ↔ SQF 2.5-2 Rp 1 PARK), avec son propre poids net.
 * Résultat signalé « à vérifier ».
 */
export function withSimilarPacking(item: CatalogItem, catalog: CatalogItem[]): CatalogItem {
  if (item.manual) return item;
  const own = variantsOf(item).filter((v) => !v.mixed && (v.length || v.volumePerPackage));
  if (own.length) return item;
  const key = modelKey(item.description);
  if (!key) return item;
  let best: { it: CatalogItem; v: ReturnType<typeof variantsOf>[number] } | null = null;
  for (const o of catalog) {
    if (o === item || o.id === item.id || modelKey(o.description) !== key) continue;
    for (const v of variantsOf(o)) {
      if (v.mixed || !(v.length > 0 && v.width > 0 && v.height > 0)) continue;
      const better = !best || (v.qtyPerPackage === 1 && best.v.qtyPerPackage !== 1) || (v.qtyPerPackage === best.v.qtyPerPackage && v.count > best.v.count) || (best.v.qtyPerPackage !== 1 && v.qtyPerPackage < best.v.qtyPerPackage);
      if (better) best = { it: o, v };
    }
  }
  if (!best) return item;
  // poids net de l'article lui-même (relevé dans son colis partagé), sinon celui de l'article similaire
  const ownNet = variantsOf(item).map((x) => x.netWeightPerUnit).find((n) => n > 0) ?? item.netWeightPerUnit;
  const net = ownNet > 0 ? ownNet : best.v.netWeightPerUnit;
  const tarePerUnit = Math.max(0, best.v.grossWeightPerUnit - best.v.netWeightPerUnit);
  const v = { ...best.v, netWeightPerUnit: net, grossWeightPerUnit: round(net + tarePerUnit, 4), count: 1, source: `emballage de ${best.it.code} (${best.it.description})` };
  return { ...applyVariant(item, v), variants: [v], similarFrom: `${best.it.code} ${best.it.description}`, coPacked: item.coPacked };
}

/**
 * Colis mixte : à l'import, poids et volume sont répartis au prorata des quantités
 * (20 kits garniture + 2 coffrets LC 232 → 0,72 kg par coffret, faux).
 * Quand les autres articles du colis ont un emballage propre connu, on retire leur part réelle
 * et le reste revient aux articles inconnus du colis.
 */
const MIXED_SRC = /colis mixte|mixed package/i;
const sameDims = (a: PackVariant, b: PackVariant) => a.length === b.length && a.width === b.width && a.height === b.height;

/**
 * Bases importées avec une ancienne version : la variante relevée dans un colis mixte n'a pas sa « part du colis »
 * (seul le libellé de la source dit « colis mixte »). On la reconstitue avec les quantités des autres articles du même colis.
 */
/** autres articles relevés dans le même colis mixte (même PL source, mêmes dimensions) ; les anciennes bases n'ont pas la liste « coPacked » */
function coPackedIn(item: CatalogItem, v: PackVariant, catalog: CatalogItem[]): { o: CatalogItem; mv: PackVariant }[] {
  const out: { o: CatalogItem; mv: PackVariant }[] = [];
  for (const o of catalog) {
    if (o === item || o.id === item.id || (o.code === item.code && o.pn === item.pn)) continue;
    const mv = o.variants?.find((x) => x.source === v.source && sameDims(x, v) && x.qtyPerPackage > 0);
    if (mv) out.push({ o, mv });
  }
  return out;
}

export function restoreMixed(item: CatalogItem, catalog: CatalogItem[]): CatalogItem {
  if (!item.variants?.length || !item.variants.some((v) => MIXED_SRC.test(v.source) && !(v.mixed && v.packShare))) return item;
  const variants = item.variants.map((v) => {
    if (!MIXED_SRC.test(v.source) || (v.mixed && v.packShare) || !(v.qtyPerPackage > 0)) return v;
    const others = coPackedIn(item, v, catalog).reduce((t, c) => t + c.mv.qtyPerPackage, 0);
    return { ...v, mixed: true, packShare: others > 0 ? round(v.qtyPerPackage / (v.qtyPerPackage + others), 4) : v.packShare };
  });
  const i = item.variants.findIndex((v) => v.source === item.source && MIXED_SRC.test(v.source));
  const top = i >= 0 && !item.manual ? { ...item, mixed: true, packShare: variants[i].packShare } : item;
  return { ...top, variants };
}

export function refineMixedShare(item0: CatalogItem, catalog: CatalogItem[]): CatalogItem {
  const item = restoreMixed(item0, catalog);
  if (item.manual || !item.variants?.length) return item;
  const ownPerUnit = (o: CatalogItem) => {
    const v = variantsOf(o).filter((x) => !x.mixed && x.qtyPerPackage > 0 && x.grossWeightPerUnit > 0).sort((a, b) => b.count - a.count)[0];
    if (!v) return null;
    const vol = v.length > 0 && v.width > 0 && v.height > 0 ? (v.length * v.width * v.height) / 1e6 : v.volumePerPackage;
    return { g: v.grossWeightPerUnit, n: v.netWeightPerUnit, vol: vol > 0 ? vol / v.qtyPerPackage : 0 };
  };
  if (ownPerUnit(item)) return item;
  const refine = (v: PackVariant): PackVariant => {
    if (!v.mixed || !v.packShare || v.packShare >= 1 || !(v.qtyPerPackage > 0)) return v;
    const huG = (v.grossWeightPerUnit * v.qtyPerPackage) / v.packShare;
    const huN = (v.netWeightPerUnit * v.qtyPerPackage) / v.packShare;
    const huV = v.length > 0 && v.width > 0 && v.height > 0 ? (v.length * v.width * v.height) / 1e6 : v.volumePerPackage;
    const totalQty = v.qtyPerPackage / v.packShare;
    let knownQty = 0;
    let kG = 0;
    let kN = 0;
    let kV = 0;
    let volKnown = true;
    for (const { o: o0 } of coPackedIn(item0, v, catalog)) {
      const o = restoreMixed(o0, catalog);
      // même colis : même source, mêmes dimensions et même poids total de colis (±3 %)
      const mv = (o.variants ?? []).find(
        (x) => x.mixed && x.source === v.source && x.packShare && sameDims(x, v) &&
          Math.abs((x.grossWeightPerUnit * x.qtyPerPackage) / x.packShare - huG) <= huG * 0.03 + 0.05,
      );
      const own = mv && ownPerUnit(o);
      if (!mv || !own) continue;
      knownQty += mv.qtyPerPackage;
      kG += mv.qtyPerPackage * own.g;
      kN += mv.qtyPerPackage * own.n;
      if (own.vol > 0) kV += mv.qtyPerPackage * own.vol;
      else volKnown = false;
    }
    const unknownQty = totalQty - knownQty;
    if (!knownQty || unknownQty < v.qtyPerPackage - 1e-6 || kG >= huG * 0.95) return v;
    const g = (huG - kG) / unknownQty;
    // seulement pour corriger une sous-estimation (accessoires légers + appareil plus lourd) ; dans l'autre sens, la lecture
    // du colis mixte est souvent douteuse (OCR) et sous-estimer un poids est plus grave que le surestimer
    if (g <= v.grossWeightPerUnit) return v;
    const n = Math.min((g * huN) / huG, Math.max(0, huN - kN) / unknownQty || g);
    const share = volKnown && huV > 0 && kV < huV * 0.95 ? (v.qtyPerPackage * ((huV - kV) / unknownQty)) / huV : v.packShare;
    return { ...v, grossWeightPerUnit: round(g, 4), netWeightPerUnit: round(n, 4), packShare: round(Math.min(1, share), 4) };
  };
  const variants = item.variants.map(refine);
  if (variants.every((v, i) => v === item.variants![i])) return item;
  const top = variants.find((_, i) => item.variants![i].source === item.source && item.variants![i].mixed);
  const base = top && item.mixed ? { ...item, netWeightPerUnit: top.netWeightPerUnit, grossWeightPerUnit: top.grossWeightPerUnit, packShare: top.packShare } : item;
  return { ...base, variants };
}

/**
 * Fiche corrigée à la main : garde-fous contre les saisies incohérentes qui donneraient des colis absurdes
 * (quantité par colis lue comme une date — 2026 —, volume seul sans dimensions, reste d'un colis mixte).
 */
export function sanitizeManual(item: CatalogItem): CatalogItem {
  if (!item.manual) return item;
  let it: CatalogItem = { ...item, mixed: false, packShare: undefined };
  if (!(it.length > 0 && it.width > 0 && it.height > 0) && it.volumePerPackage > 0) {
    const c = completeDims(it, []);
    it = { ...it, length: c.length, width: c.width, height: c.height, dimsInferred: c.dimsInferred };
  }
  const vol = it.length > 0 && it.width > 0 && it.height > 0 ? (it.length * it.width * it.height) / 1e6 : it.volumePerPackage;
  // plus de 3 000 kg de marchandise par m³ de colis : la quantité par colis est fausse, les dimensions sont celles d'une unité
  if (it.qtyPerPackage > 1 && vol > 0 && (it.netWeightPerUnit * it.qtyPerPackage) / vol > 3000) it = { ...it, qtyPerPackage: 1 };
  return it;
}

export function findItem(catalog: CatalogItem[], code: string, pn: string): CatalogItem | undefined {
  const c = norm(code).replace(/\s/g, '');
  const p = norm(pn).replace(/\s/g, '');
  const k = (s: string) => norm(s).replace(/\s/g, '');
  if (c && p) {
    const both = catalog.find((i) => k(i.code) === c && k(i.pn) === p);
    if (both) return both;
  }
  if (c) {
    const byCode = catalog.find((i) => k(i.code) === c) ?? catalog.find((i) => k(i.pn) === c);
    if (byCode) return byCode;
  }
  if (p) {
    const byPn = catalog.find((i) => k(i.pn) === p) ?? catalog.find((i) => k(i.code) === p);
    if (byPn) return byPn;
  }
  // absent de la base : fiche du référentiel SAP, s'il est chargé
  return refItem(code) ?? refItem(pn);
}

const PALLET_RE = /pal|euro|half|plywood|plate|skid/i;
const PALLET_BASE_CM = 15; // hauteur d'une palette vide
const MAX_PALLET_HEIGHT = 180; // cm, hauteur max d'une palette groupée
const MAX_PALLET_KG = 1000;
/** au-delà, un carton n'est plus manutentionnable à la main */
const MANUAL_KG = 30;
const FILL = 0.75; // taux de remplissage réaliste d'un colis groupé

/** Seuils : un colis "petit" est regroupé avec d'autres */
export const SMALL_PKG_M3 = 0.15;
export const SMALL_PKG_KG = 60;

const CARTONS: [number, number, number][] = [
  [40, 30, 30],
  [60, 40, 40],
  [80, 60, 50],
];
/** cartons de réemballage d'un petit reliquat (du plus petit au plus grand) */
const REPACK_CARTONS: [number, number, number][] = [
  [30, 20, 15],
  [40, 30, 20],
  [40, 30, 30],
  [60, 40, 40],
  [80, 60, 50],
];
/** au-delà, le reliquat reste sur palette */
const REPACK_MAX_M3 = 0.12;
const REPACK_MAX_KG = 30;
const PALLETS: { type: string; l: number; w: number; tare: number }[] = [
  { type: 'Demi-palette groupée', l: 80, w: 60, tare: 10 },
  { type: 'Palette groupée', l: 120, w: 80, tare: 25 },
];

interface Piece {
  /** carton lourd posé sur une palette normalisée */
  palletized?: boolean;
  /** colis unitaire d'après la fiche SAP (pas un colis réellement observé) */
  fromSap?: boolean;
  lineIdx: number;
  code: string;
  qty: number;
  type: string;
  l: number;
  w: number;
  h: number;
  volume: number; // m3 du colis
  net: number;
  gross: number;
  basis: 'reference' | 'partial';
  dimsInferred?: boolean;
  /** petit reliquat réemballé dans un carton à sa taille */
  repacked?: boolean;
  /** dimensions issues d'un colis partagé (ce ne sont pas celles de l'article) */
  fromMixed?: boolean;
  /** emballage repris d'un article similaire */
  similar?: boolean;
  /** volume réellement occupé par la marchandise (pour le regroupement) */
  goodsVolume: number;
}

const sorted3 = (a: number, b: number, c: number) => [a, b, c].sort((x, y) => y - x);

/** Vraie palette : emballage de type palette et surface au sol d'au moins 80 × 55 cm */
function isPalletLike(item: Pick<CatalogItem, 'packageType' | 'length' | 'width'>): boolean {
  const [a, b] = [item.length, item.width].sort((x, y) => y - x);
  return PALLET_RE.test(item.packageType) && a >= 80 && b >= 55;
}

/** Jusqu'à 50 cm de chargement, les articles sont posés en une seule couche : la hauteur ne baisse pas */
const SINGLE_LAYER_CM = 50;

/**
 * Hauteur d'une palette portant n unités (n < quantité de référence).
 * 1) Entre deux envois réels du même article sur la même palette : interpolation.
 * 2) Sinon, depuis l'envoi réel immédiatement supérieur :
 *    - une couche (≤ 50 cm de chargement) : même hauteur ;
 *    - plusieurs couches : hauteur de chargement proportionnelle.
 * Règle calée sur vos PL : erreur moyenne ≈ 4 cm (contre 9 cm en proportionnel pur).
 */
function partialHeight(item: CatalogItem, n: number): number {
  const anchors = (item.heightAnchors ?? []).filter((a) => a.n > 0 && a.h > 0).sort((a, b) => a.n - b.n);
  if (!anchors.length || !anchors.some((a) => a.n === item.qtyPerPackage)) anchors.push({ n: item.qtyPerPackage, h: item.height });
  anchors.sort((a, b) => a.n - b.n);
  const exact = anchors.find((a) => Math.abs(a.n - n) < 1e-9);
  if (exact) return exact.h;
  const upper = anchors.find((a) => a.n > n)!;
  const lower = [...anchors].reverse().find((a) => a.n < n);
  if (lower) return Math.ceil(lower.h + ((upper.h - lower.h) * (n - lower.n)) / (upper.n - lower.n));
  // Deux envois connus au-dessus : on prolonge la tendance observée (ex. 20 → 54 cm, 35 → 74 cm)
  const above = anchors.filter((x) => x.n > n);
  if (above.length >= 2) {
    const [a1, a2] = above;
    const slope = (a2.h - a1.h) / (a2.n - a1.n);
    // pente nulle entre deux envois proches (19 et 21 unités → 130 cm) : pas d'information, règle ci-dessous
    if (slope > 0) return Math.max(PALLET_BASE_CM + 10, Math.min(a1.h, Math.ceil(a1.h - slope * (a1.n - n))));
  }
  const load = Math.max(0, upper.h - PALLET_BASE_CM);
  // une seule couche (pompes couchées) : la hauteur ne change pas… sauf pour de nombreux petits articles empilés
  if (load <= SINGLE_LAYER_CM && (isLongItem(item) || item.qtyPerPackage <= 12)) return upper.h;
  return Math.ceil(PALLET_BASE_CM + (load * n) / upper.n);
}

/** Découpe une ligne article en colis, en tenant compte du dernier colis incomplet */
function piecesFor(item: CatalogItem, qty: number, lineIdx: number): Piece[] {
  // Donnée issue d'un colis mixte : les dimensions sont celles du colis entier.
  // On ne garde que la part de l'article (hauteur réduite), sinon chaque article compterait tout le colis.
  const share = item.mixed && item.packShare && item.packShare < 1 ? item.packShare : 1;
  // petit article vu seulement dans un carton mixte : il part dans son propre carton, à la taille de sa part
  if (share < 1 && item.length > 0 && item.width > 0 && item.height > 0 && !isPalletLike(item) && !isLongItem(item) && item.qtyPerPackage > 0) {
    const goodsAll = ((item.length * item.width * item.height) / 1e6) * share * (qty / item.qtyPerPackage);
    const box = goodsAll > 0 && goodsAll <= REPACK_MAX_M3 && qty * item.netWeightPerUnit <= REPACK_MAX_KG
      ? REPACK_CARTONS.find(([l, w, h]) => (l * w * h * FILL) / 1e6 >= goodsAll)
      : undefined;
    if (box) {
      const [cl, cw, ch] = box;
      const vol = (cl * cw * ch) / 1e6;
      const cartonTare = round(0.3 + vol * 8, 2);
      const inner = Math.max(0, item.grossWeightPerUnit - item.netWeightPerUnit) * 0.5;
      return [{ lineIdx, code: item.code || item.pn, qty, type: 'Carton', l: cl, w: cw, h: ch, volume: vol, net: qty * item.netWeightPerUnit, gross: qty * (item.netWeightPerUnit + inner) + cartonTare, basis: 'reference', dimsInferred: item.dimsInferred, fromMixed: true, repacked: true, goodsVolume: goodsAll }];
    }
  }
  if (share < 1 && item.length > 0 && item.width > 0 && item.height > 0) {
    const h = isPalletLike(item)
      ? Math.ceil(PALLET_BASE_CM + Math.max(0, item.height - PALLET_BASE_CM) * share)
      : Math.max(5, Math.ceil(item.height * Math.max(share, 0.3)));
    item = { ...item, height: Math.min(item.height, h), packShare: undefined, mixed: true };
  } else if (share < 1 && item.volumePerPackage > 0) {
    item = { ...item, volumePerPackage: item.volumePerPackage * share, packShare: undefined };
  }
  const perPkg = item.qtyPerPackage > 0 ? item.qtyPerPackage : qty;
  const hasDims = item.length > 0 && item.width > 0 && item.height > 0;
  const refVol = hasDims ? (item.length * item.width * item.height) / 1e6 : item.volumePerPackage || 0;
  // tare (emballage) d'un colis = (brut - net) x unités par colis
  const tare = Math.max(0, item.grossWeightPerUnit - item.netWeightPerUnit) * perPkg;
  const loadVol =
    hasDims && isPalletLike(item) ? (item.length * item.width * Math.max(5, item.height - PALLET_BASE_CM)) / 1e6 : refVol;
  const goodsUnitVol = loadVol / perPkg;
  const out: Piece[] = [];
  // Article vu seulement dans une palette partagée : ce n'est pas « sa » palette.
  // Petit article compact → carton à la taille de sa marchandise ; sinon palette propre, avec au moins le poids d'une palette vide.
  let palletFloor = 0;
  if (share < 1 && hasDims && isPalletLike(item)) {
    const goodsAll = goodsUnitVol * qty;
    const box = !isLongItem(item) && goodsAll > 0 && goodsAll <= REPACK_MAX_M3 && qty * item.netWeightPerUnit <= REPACK_MAX_KG
      ? REPACK_CARTONS.find(([l, w, h]) => (l * w * h * FILL) / 1e6 >= goodsAll)
      : undefined;
    if (box) {
      const [cl, cw, ch] = box;
      const cartonTare = round(0.3 + ((cl * cw * ch) / 1e6) * 8, 2);
      const inner = Math.max(0, item.grossWeightPerUnit - item.netWeightPerUnit) * 0.3; // emballage individuel, sans la part de palette
      const vol = (cl * cw * ch) / 1e6;
      return [{ lineIdx, code: item.code || item.pn, qty, type: 'Carton', l: cl, w: cw, h: ch, volume: vol, net: qty * item.netWeightPerUnit, gross: qty * (item.netWeightPerUnit + inner) + cartonTare, basis: 'reference', dimsInferred: item.dimsInferred, fromMixed: true, repacked: true, goodsVolume: goodsAll }];
    }
    palletFloor = item.length * item.width >= 9000 ? 25 : 10;
  } else if (hasDims && isPalletLike(item)) {
    // une palette vide pèse au moins 15 kg (120 × 80) ou 8 kg (demi-palette) : brut = net est impossible
    palletFloor = item.length * item.width >= 9000 ? 15 : 8;
  } else if (hasDims && item.grossWeightPerUnit - item.netWeightPerUnit <= item.netWeightPerUnit * 0.005) {
    // fiche SAP où brut = net (poids de l'emballage absent) : caisse bois ≈ 3 kg + 45 kg/m³, carton ≈ 0,3 kg + 8 kg/m³
    const v = (item.length * item.width * item.height) / 1e6;
    if (/caisse|crate|box|wood/i.test(item.packageType)) palletFloor = round(3 + v * 45, 1);
    else if (/carton|^\d/i.test(item.packageType) && item.netWeightPerUnit * perPkg >= 1) palletFloor = round(0.3 + v * 8, 1);
  }
  const mk = (q: number, h: number, basis: Piece['basis'], volume: number, packTare: number): Piece => ({
    lineIdx,
    code: item.code || item.pn,
    qty: q,
    type: item.packageType || 'Colis',
    l: item.length,
    w: item.width,
    h,
    volume,
    net: q * item.netWeightPerUnit,
    gross: q * item.netWeightPerUnit + Math.max(packTare, palletFloor),
    basis,
    dimsInferred: item.dimsInferred,
    fromMixed: !!item.mixed,
    similar: !!item.similarFrom || !!item.twinFrom,
    fromSap: item.packSource === SAP_SOURCE,
    // volume de marchandise au prorata de la quantité (un carton à moitié plein compte pour moitié),
    // sans le socle des palettes : au regroupement, la marchandise est reposée sur une seule palette
    goodsVolume: perPkg < 1 ? volume : Math.min(volume, goodsUnitVol * q) || volume,
  });

  if (perPkg < 1) {
    // un article réparti sur plusieurs caisses (ex. 0,5 par caisse)
    const n = Math.ceil(round(qty / perPkg, 6));
    for (let i = 0; i < n; i++) out.push(mk(perPkg, item.height, 'reference', refVol, tare));
    return out;
  }
  const full = Math.floor(round(qty / perPkg, 6));
  const rem = round(qty - full * perPkg, 6);
  for (let i = 0; i < full; i++) out.push(mk(perPkg, item.height, 'reference', refVol, tare));
  if (rem > 0) {
    if (hasDims && perPkg > 1 && isPalletLike(item)) {
      // tare d'une palette pleine = palette vide (25 kg pour une 120 × 80, 10 kg pour une demi) + emballages des unités
      const emptyPallet = Math.min(tare, item.length * item.width >= 9000 ? 25 : 10);
      const innerPerUnit = Math.max(0, tare - emptyPallet) / perPkg;
      const goodsRem = goodsUnitVol * rem;
      const ubx = item.unitBox;
      if (ubx) {
        // l'article a son propre carton : quelques unités partent dans leurs cartons, sinon palette montée couche par couche
        if (rem * ubx.gross <= SMALL_PKG_KG) {
          const v1 = (ubx.l * ubx.w * ubx.h) / 1e6;
          for (let i = 0; i < rem; i++)
            out.push({ lineIdx, code: item.code || item.pn, qty: 1, type: 'Carton', l: ubx.l, w: ubx.w, h: ubx.h, volume: v1, net: ubx.net, gross: ubx.gross, basis: 'reference', goodsVolume: v1 });
          return out;
        }
        const perLayer = Math.max(
          1,
          Math.floor(item.length / ubx.l) * Math.floor(item.width / ubx.w),
          Math.floor(item.length / ubx.w) * Math.floor(item.width / ubx.l),
        );
        const h = Math.min(item.height, Math.ceil(PALLET_BASE_CM + Math.ceil(rem / perLayer) * ubx.h));
        out.push(mk(rem, h, 'partial', (item.length * item.width * h) / 1e6, emptyPallet + innerPerUnit * rem));
        return out;
      }
      const repack = !isLongItem(item) && goodsRem > 0 && goodsRem <= REPACK_MAX_M3 && rem * item.netWeightPerUnit <= REPACK_MAX_KG
        ? REPACK_CARTONS.find(([l, w, h]) => (l * w * h * FILL) / 1e6 >= goodsRem)
        : undefined;
      // article long (pompe immergée) en petit reliquat : carton long à sa longueur, section d'après la palette observée
      if (!repack && isLongItem(item) && goodsRem > 0 && goodsRem <= REPACK_MAX_M3 && rem * item.netWeightPerUnit <= REPACK_MAX_KG) {
        const len = Math.max(item.length, item.width) - 2;
        const side = Math.max(10, Math.ceil(Math.sqrt((goodsRem * 1e6) / len)));
        const vol = (len * side * side) / 1e6;
        const cartonTare = round(0.3 + vol * 8, 2);
        const piece = mk(rem, side, 'reference', vol, rem * innerPerUnit + cartonTare);
        out.push({ ...piece, gross: rem * item.netWeightPerUnit + rem * innerPerUnit + cartonTare, type: 'Carton', l: len, w: side, h: side, goodsVolume: goodsRem, repacked: true });
      } else if (repack) {
        // petit reliquat (ex. 1 flotteur sur une palette de 50) : réemballé dans un carton à sa taille
        const [cl, cw, ch] = repack;
        const cartonTare = round(0.3 + (cl * cw * ch) / 1e6 * 8, 2);
        const piece = mk(rem, ch, 'reference', (cl * cw * ch) / 1e6, rem * innerPerUnit + cartonTare);
        // carton : pas de poids minimal de palette
        out.push({ ...piece, gross: rem * item.netWeightPerUnit + rem * innerPerUnit + cartonTare, type: 'Carton', l: cl, w: cw, h: ch, goodsVolume: goodsRem, repacked: true });
      } else {
        // palette incomplète : hauteur estimée d'après les envois réels de cet article ;
        // tare = palette vide + emballages des seules unités présentes
        const h = Math.min(item.height, partialHeight(item, rem));
        const vol = (item.length * item.width * h) / 1e6;
        out.push(mk(rem, h, 'partial', vol, emptyPallet + innerPerUnit * rem));
      }
    } else if (hasDims && perPkg > 1) {
      if (isLongItem(item)) {
        // articles longs couchés côte à côte (ex. 4 pompes SQ) : on retire des rangées, la hauteur ne change pas
        const [L0, W0] = [Math.max(item.length, item.width), Math.min(item.length, item.width)];
        const w = Math.min(W0, Math.max(Math.ceil((W0 * rem) / perPkg), Math.min(item.height, W0)));
        const piece = mk(rem, item.height, 'partial', (L0 * w * item.height) / 1e6, tare);
        out.push({ ...piece, l: L0, w });
      } else {
        // carton incomplet : l'emballeur prend un carton plus bas (constaté : 4 DDC → 55 cm, 2 DDC → 27 cm)
        const h = Math.min(item.height, Math.ceil(item.height * Math.max(rem / perPkg, 0.3)));
        out.push(mk(rem, h, 'partial', (item.length * item.width * h) / 1e6, tare));
      }
    } else {
      out.push(mk(rem, item.height, 'reference', refVol, tare));
    }
  }
  return out;
}

/** Choisit carton(s) ou palette(s) pour un ensemble de petits colis */
function consolidate(pieces: Piece[]): Omit<PLPackage, 'no'>[] {
  const result: Omit<PLPackage, 'no'>[] = [];
  const goods = (p: Piece) => p.goodsVolume || p.volume;
  // les dimensions d'un colis partagé ne disent rien de la longueur de l'article (un câble vu sur une palette de 144 cm)
  const own = (ps: Piece[]) => ps.filter((p) => !p.fromMixed);
  const longest = Math.max(0, ...own(pieces).map((p) => sorted3(p.l, p.w, p.h)[0] || 0));
  const totalVol = pieces.reduce((s, p) => s + goods(p), 0);
  const contents = (ps: Piece[]) => {
    const m = new Map<string, number>();
    for (const p of ps) m.set(p.code, round((m.get(p.code) ?? 0) + p.qty, 4));
    return [...m].map(([code, quantity]) => ({ code, quantity }));
  };

  // 1) tout tient dans un carton standard ?
  for (const [l, w, h] of CARTONS) {
    if (totalVol <= (l * w * h * FILL) / 1e6 && longest <= l) {
      const net = pieces.reduce((s, p) => s + p.net, 0);
      const gross = pieces.reduce((s, p) => s + p.gross, 0) + 1.5;
      if (gross > 40) break; // trop lourd pour un carton -> palette
      result.push({ type: 'Carton groupé', length: l, width: w, height: h, volume: round((l * w * h) / 1e6, 3), netWeight: round(net, 2), grossWeight: round(gross, 2), contents: contents(pieces), basis: 'grouped' });
      return result;
    }
  }

  // 2) palettes : on remplit par ordre décroissant de volume
  const queue = [...pieces].sort((a, b) => goods(b) - goods(a));
  const euro = PALLETS[1];
  const maxVol = (euro.l * euro.w * (MAX_PALLET_HEIGHT - PALLET_BASE_CM) * FILL) / 1e6;
  const groups: Piece[][] = [];
  let cur: Piece[] = [];
  let vol = 0;
  let kg = 0;
  for (const p of queue) {
    if (cur.length && (vol + goods(p) > maxVol || kg + p.gross > MAX_PALLET_KG)) {
      groups.push(cur);
      cur = [];
      vol = 0;
      kg = 0;
    }
    cur.push(p);
    vol += goods(p);
    kg += p.gross;
  }
  if (cur.length) groups.push(cur);
  // répartition équilibrée : 100 pompes → 34 + 33 + 33 plutôt que 49 + 49 + 2 (même nombre de palettes)
  if (groups.length > 1) {
    const k = groups.length;
    const bins: { ps: Piece[]; vol: number; kg: number }[] = Array.from({ length: k }, () => ({ ps: [], vol: 0, kg: 0 }));
    let ok = true;
    for (const p of [...queue].sort((a, b) => goods(b) - goods(a) || b.gross - a.gross)) {
      const fits = bins.filter((b) => b.vol + goods(p) <= maxVol + 1e-9 && b.kg + p.gross <= MAX_PALLET_KG);
      if (!fits.length) {
        ok = false;
        break;
      }
      const b = fits.reduce((x, y) => (y.vol < x.vol - 1e-9 || (Math.abs(y.vol - x.vol) <= 1e-9 && y.kg < x.kg) ? y : x));
      b.ps.push(p);
      b.vol += goods(p);
      b.kg += p.gross;
    }
    if (ok && bins.every((b) => b.ps.length)) {
      groups.length = 0;
      groups.push(...bins.map((b) => b.ps));
    }
  }

  for (const g of groups) {
    const v = g.reduce((s, p) => s + goods(p), 0);
    const maxPieceH = Math.max(0, ...own(g).map((p) => sorted3(p.l, p.w, p.h)[2] || 0));
    const gLongest = Math.max(0, ...own(g).map((p) => sorted3(p.l, p.w, p.h)[0] || 0));
    const gSecond = Math.max(0, ...own(g).map((p) => sorted3(p.l, p.w, p.h)[1] || 0));
    // demi-palette si le volume et la taille des colis le permettent
    const base = v <= 0.3 && gLongest <= 80 && gSecond <= 60 ? PALLETS[0] : euro;
    // la palette doit être au moins aussi longue que le plus long colis (ex. pompe de 160 cm)
    const pal = { ...base, l: Math.max(base.l, Math.ceil(gLongest)), w: Math.max(base.w, Math.ceil(gSecond)) };
    let loadH = Math.max(maxPieceH, Math.ceil(((v / FILL) * 1e6) / (pal.l * pal.w)));
    // cartons tous identiques (5 pompes doseuses dans leur carton) : hauteur exacte, couche par couche
    const g0 = g[0];
    if (g.length > 1 && g0.l > 0 && g0.w > 0 && g0.h > 0 && g.every((p) => p.l === g0.l && p.w === g0.w && p.h === g0.h && p.qty === g0.qty)) {
      const perLayer = Math.max(Math.floor(pal.l / g0.l) * Math.floor(pal.w / g0.w), Math.floor(pal.l / g0.w) * Math.floor(pal.w / g0.l));
      if (perLayer >= 1) loadH = Math.ceil(Math.ceil(g.length / perLayer) * g0.h);
    }
    const h = Math.min(MAX_PALLET_HEIGHT, PALLET_BASE_CM + loadH);
    const net = g.reduce((s, p) => s + p.net, 0);
    const gross = g.reduce((s, p) => s + p.gross, 0) + pal.tare;
    result.push({ type: pal.type, length: pal.l, width: pal.w, height: h, volume: round((pal.l * pal.w * h) / 1e6, 3), netWeight: round(net, 2), grossWeight: round(gross, 2), contents: contents(g), basis: 'grouped' });
  }
  return result;
}

export type Confidence = 'observed' | 'interpolated' | 'estimated' | 'mixed' | 'manual';

/** Même surface au sol et même famille (palette ou carton/caisse) : PALLET et PALPLATE 160×80 se comparent */
const footprintKey = (v: { length: number; width: number; packageType: string }) =>
  `${[Math.round(v.length), Math.round(v.width)].sort((x, y) => y - x).join('x')}|${isPalletLike(v) ? 'PAL' : v.packageType.toUpperCase().slice(0, 4)}`;

/** Niveau de fiabilité du colisage proposé pour une ligne */
function confidenceOf(item: CatalogItem, qty: number): Confidence {
  if (item.manual) return 'manual';
  if (item.similarFrom) return 'estimated';
  if (item.mixed) return 'mixed';
  const per = item.qtyPerPackage;
  if (!(per > 1)) return 'observed';
  const rem = round(qty - Math.floor(round(qty / per, 6)) * per, 6);
  if (rem <= 0) return 'observed';
  const anchors = item.heightAnchors ?? [];
  if (anchors.some((x) => Math.abs(x.n - rem) < 1e-9)) return 'observed';
  if (anchors.some((x) => x.n < rem)) return 'interpolated';
  return 'estimated';
}

/**
 * Choisit l'emballage qu'un emballeur utiliserait pour la quantité demandée,
 * à partir des envois réels de l'article (variantes) :
 * 1) quantité déjà expédiée telle quelle → même emballage ;
 * 2) sinon le moins de colis possible, puis le plus petit volume, puis la configuration la plus vue.
 * Les autres envois sur le même type de palette servent à estimer la hauteur d'une palette incomplète.
 * Les estimations en colis mixte ne servent que s'il n'existe aucune autre donnée.
 */
/**
 * Mêmes colis mesurés plusieurs fois à quelques cm près (caisse 318 × 23 × 31, 320 × 24 × 32, 321 × 24 × 32…) :
 * un seul représentant (poids médian), avec le total des observations — un relevé isolé ne l'emporte plus.
 */
function clusterVariants<V extends { qtyPerPackage: number; length: number; width: number; height: number; grossWeightPerUnit: number; count: number; mixed: boolean; source?: string }>(vs: V[]): V[] {
  const out: { rep: V; members: V[] }[] = [];
  const near = (a: V, b: V) => {
    if (a.qtyPerPackage !== b.qtyPerPackage || a.mixed !== b.mixed || a.source === SAP_SOURCE || b.source === SAP_SOURCE) return false;
    const x = [a.length, a.width, a.height].sort((p, q) => q - p);
    const y = [b.length, b.width, b.height].sort((p, q) => q - p);
    return x.every((v, i) => v > 0 && Math.abs(v - y[i]) <= Math.max(2, v * 0.05));
  };
  for (const v of vs) {
    const c = out.find((o) => near(o.rep, v));
    if (c) c.members.push(v);
    else out.push({ rep: v, members: [v] });
  }
  return out.map(({ members }) => {
    if (members.length === 1) return members[0];
    const byKg = [...members].sort((a, b) => a.grossWeightPerUnit - b.grossWeightPerUnit);
    const med = byKg[Math.floor((byKg.length - 1) / 2)];
    // libellé d'emballage le plus fréquent du groupe (CRATE plutôt qu'un « Box » isolé)
    const types = new Map<string, number>();
    for (const m of members) types.set((m as { packageType?: string }).packageType ?? '', (types.get((m as { packageType?: string }).packageType ?? '') ?? 0) + (m.count || 1));
    const packageType = [...types].sort((a, b) => b[1] - a[1])[0]?.[0];
    return { ...med, ...(packageType ? { packageType } : {}), count: members.reduce((t, m) => t + (m.count || 1), 0) };
  });
}

export function chooseVariant(item: CatalogItem, qty: number): { item: CatalogItem; note?: string; confidence: Confidence } {
  if (item.manual) return { item, confidence: 'manual' };
  const all = variantsOf(item);
  const dedicated = all.filter((v) => !v.mixed && (v.length || v.volumePerPackage));
  const pool = clusterVariants(dedicated.length ? dedicated : all);
  const withAnchors = (v: (typeof pool)[number]): CatalogItem => {
    const it = applyVariant(item, v);
    const fk = footprintKey(v);
    it.heightAnchors = dedicated.filter((o) => o.length && footprintKey(o) === fk).map((o) => ({ n: o.qtyPerPackage, h: o.height }));
    return it;
  };
  const done = (it: CatalogItem) => ({ item: it, note: `${it.qtyPerPackage} / ${it.packageType}`, confidence: confidenceOf(it, qty) });

  if (pool.length <= 1) return done(pool.length ? withAnchors(pool[0]) : item);
  // 1) La quantité demandée a déjà été expédiée telle quelle : on reprend cet emballage réel
  const exact = pool.filter((v) => Math.abs(v.qtyPerPackage - qty) < 1e-9).sort((a, b) => b.count - a.count)[0];
  if (exact) return done(withAnchors(exact));
  // 2) Sinon : le moins de colis possible, puis le volume le plus faible, puis la config la plus vue
  let best: { item: CatalogItem; n: number; vol: number; count: number } | null = null;
  for (const v of pool) {
    const cand = withAnchors(v);
    const pieces = piecesFor(cand, qty, 0);
    const vol = pieces.reduce((s, p) => s + p.volume, 0);
    const better =
      !best ||
      pieces.length < best.n ||
      // volumes quasi identiques (même caisse mesurée à 1 cm près) : la configuration la plus souvent vue l'emporte
      (pieces.length === best.n && (vol < best.vol * 0.97 - 1e-6 || (Math.abs(vol - best.vol) <= best.vol * 0.03 + 1e-6 && v.count > best.count)));
    if (better) best = { item: cand, n: pieces.length, vol, count: v.count };
  }
  return done(best!.item);
}

/**
 * Proposition « selon Grundfos » : uniquement ce que le fournisseur a réellement fait.
 * - quantité déjà expédiée telle quelle → cet envoi ;
 * - sinon colis pleins de l'emballage le plus utilisé, et le reliquat dans un vrai colis
 *   Grundfos observé (le plus petit qui le contient), sans recalcul de dimensions ;
 * - pas de regroupement des petits articles.
 */
function grundfosPieces(item: CatalogItem, qty: number, lineIdx: number): { pieces: Piece[]; confidence: Confidence; note: string } {
  const all = variantsOf(item);
  const dedicated = all.filter((v) => !v.mixed && (v.length || v.volumePerPackage));
  const pool = dedicated.length ? dedicated : all;
  const asItem = (v: (typeof pool)[number]) => applyVariant(item, v);
  const mixed = !dedicated.length && all.some((v) => v.mixed);
  const conf = (exact: boolean): Confidence => (item.manual ? 'manual' : mixed ? 'mixed' : exact && !item.similarFrom ? 'observed' : 'estimated');
  // 1) envoi identique
  const exact = pool.filter((v) => Math.abs(v.qtyPerPackage - qty) < 1e-9).sort((a, b) => b.count - a.count)[0];
  if (exact && !item.manual) {
    const it = asItem(exact);
    return { pieces: piecesFor(it, qty, lineIdx), confidence: conf(true), note: `${exact.qtyPerPackage} / ${exact.packageType}` };
  }
  // 2) emballage le plus utilisé
  const main = item.manual ? null : preferredVariant(pool);
  const ref = main ? asItem(main) : item;
  const per = ref.qtyPerPackage > 0 ? ref.qtyPerPackage : qty;
  if (per < 1) return { pieces: piecesFor(ref, qty, lineIdx), confidence: conf(true), note: `${per} / ${ref.packageType}` };
  const full = Math.floor(round(qty / per, 6));
  const rem = round(qty - full * per, 6);
  const pieces = full > 0 ? piecesFor(ref, full * per, lineIdx) : [];
  let exactAll = true;
  if (rem > 0) {
    // reliquat : le plus petit colis Grundfos réellement observé qui peut le contenir
    const hasDims = (v: (typeof pool)[number]) => (v.length > 0 && v.width > 0 && v.height > 0 ? 0 : 1);
    const holder = [...pool]
      .filter((v) => v.qtyPerPackage >= rem)
      .sort((a, b) => hasDims(a) - hasDims(b) || a.qtyPerPackage - b.qtyPerPackage || b.count - a.count)[0];
    const h = holder ? asItem(holder) : ref;
    const hv = h.length && h.width && h.height ? (h.length * h.width * h.height) / 1e6 : h.volumePerPackage || 0;
    // une palette vide pèse au moins 15 kg (8 kg la demi-palette)
    const floor = h.length > 0 && isPalletLike(h) ? (h.length * h.width >= 9000 ? 15 : 8) : 0;
    const tare = Math.max(floor, Math.max(0, h.grossWeightPerUnit - h.netWeightPerUnit) * h.qtyPerPackage);
    const exactRem = Math.abs(h.qtyPerPackage - rem) < 1e-9;
    if (!exactRem) exactAll = false;
    // l'article a son propre carton (fiche SAP) : quelques unités partent dans leurs cartons, pas sur une palette presque vide
    const ub = item.unitBox;
    // (une seule unité en reste : Grundfos l'envoie dans son emballage individuel — 1 CR10-10 en carton 114 × 34 × 33,
    // 1 SP9-21 en caisse 210 × 20 × 28 — pas sur une palette presque vide)
    const ownBoxes = !exactRem && ub && h.qtyPerPackage > 1 && (rem * ub.gross <= SMALL_PKG_KG || Math.abs(rem - 1) < 1e-9);
    // petit reliquat d'une palette (ex. 1 flotteur sur 50) : même un fournisseur le réemballe en carton
    const repacked = !ownBoxes && !exactRem && h.qtyPerPackage > 1 ? piecesFor(h, rem, lineIdx).filter((x) => x.repacked) : [];
    if (ownBoxes) {
      const v1 = (ub.l * ub.w * ub.h) / 1e6;
      for (let i = 0; i < rem; i++) pieces.push({ lineIdx, code: item.code || item.pn, qty: 1, type: 'Carton', l: ub.l, w: ub.w, h: ub.h, volume: v1, net: ub.net, gross: ub.gross, basis: 'reference', goodsVolume: v1 });
    } else if (repacked.length === 1) pieces.push(repacked[0]);
    else {
      // palette incomplète d'un article qui a son propre carton : hauteur selon le nombre de couches réellement posées
      // (ex. 5 pompes JP sur une palette prévue pour 12 : 2 couches, pas les 2,10 m de la palette pleine)
      let hh = h.height;
      if (!exactRem && ub && isPalletLike(h) && h.length > 0 && h.width > 0 && ub.h > 0) {
        const perLayer = Math.max(1, Math.floor(h.length / ub.l) * Math.floor(h.width / ub.w), Math.floor(h.length / ub.w) * Math.floor(h.width / ub.l));
        hh = Math.min(h.height, Math.ceil(PALLET_BASE_CM + Math.ceil(rem / perLayer) * ub.h));
      }
      const hvol = hh !== h.height ? (h.length * h.width * hh) / 1e6 : hv;
      pieces.push({
      lineIdx,
      code: item.code || item.pn,
      qty: rem,
      type: h.packageType || 'Colis',
      l: h.length,
      w: h.width,
      h: hh,
      volume: hvol,
      net: rem * h.netWeightPerUnit,
      gross: rem * h.netWeightPerUnit + tare,
      basis: exactRem ? 'reference' : 'partial',
      goodsVolume: hvol,
    });
    }
  }
  return { pieces, confidence: conf(exactAll), note: `${per} / ${ref.packageType}` };
}

export function generatePackingList(
  catalog: CatalogItem[],
  requests: RequestLine[],
  options: GenerateOptions = { consolidate: true, reference: '' },
): PackingList {
  const lines: PLLine[] = [];
  const lineItems: (CatalogItem | undefined)[] = [];
  const allPieces: Piece[] = [];
  // Un même article saisi sur plusieurs lignes (ou par code puis par PN) : quantités additionnées,
  // sinon 3 + 3 pompes donneraient deux palettes incomplètes au lieu d'une palette pleine.
  const merged: { req: RequestLine; qty: number; item?: CatalogItem }[] = [];
  for (const req of requests) {
    if (!req.code.trim() && !req.pn.trim()) continue;
    const qty = Number(req.quantity) || 0;
    if (qty <= 0) continue;
    const item = findItem(catalog, req.code, req.pn);
    const same = merged.find((m) =>
      item ? m.item?.id === item.id : !m.item && norm(m.req.code || m.req.pn) === norm(req.code || req.pn),
    );
    if (same) same.qty = round(same.qty + qty, 6);
    else merged.push({ req, qty, item });
  }
  const famIdx = buildFamilyIndex(catalog);
  for (const { req, qty, item } of merged) {
    const lineIdx = lines.length;
    lineItems[lineIdx] = item;
    if (!item) {
      lines.push({ lineNo: lineIdx + 1, code: req.code, pn: req.pn, description: '— Article introuvable dans la base —', quantity: qty, unit: '', cases: '', netWeight: 0, grossWeight: 0, hsCode: '', origin: '', found: false, warning: 'Introuvable' });
      continue;
    }
    const grundfos = options.strategy === 'grundfos';
    const packItem0 = withSimilarPacking(adaptSapPacking(withTwinPallets(refineMixedShare(sanitizeManual(withSite(item, options.site)), catalog), catalog), famIdx, options.strategy === 'grundfos' ? 'grundfos' : 'smart'), catalog);
    // carton individuel connu (1 unité, colis dédié) : utile pour les reliquats d'une palette
    const isUnitBox = (v: PackVariant) => !v.mixed && v.qtyPerPackage === 1 && v.length > 0 && v.width > 0 && v.height > 0 && !PALLET_RE.test(v.packageType);
    // (la fiche SAP peut avoir été écartée des emballages proposés : elle reste la référence du carton individuel)
    const ub = variantsOf(packItem0).find(isUnitBox) ?? variantsOf(item).find(isUnitBox);
    const packItem = ub ? { ...packItem0, unitBox: { l: ub.length, w: ub.width, h: ub.height, net: ub.netWeightPerUnit, gross: ub.grossWeightPerUnit } } : packItem0;
    const gf = grundfos ? grundfosPieces(packItem, qty, lineIdx) : null;
    const { item: chosen, note, confidence } = gf ? { item: packItem, note: gf.note, confidence: gf.confidence } : chooseVariant(packItem, qty);
    const warnings: string[] = [];
    if (!(chosen.length || chosen.volumePerPackage)) warnings.push('Dimensions manquantes');
    if (!chosen.grossWeightPerUnit) warnings.push('Poids manquant');
    if (chosen.mixed) warnings.push('Données estimées (colis mixte)');
    if (packItem.similarFrom) warnings.push(`Emballage repris de l'article similaire ${packItem.similarFrom}`);
    else if (chosen.twinFrom) warnings.push(`Palette reprise de l'article jumeau ${chosen.twinFrom}`);
    // code SH : celui de la base, sinon proposé d'après la désignation (signalé, à valider)
    const hsSug = item.hsCode ? null : suggestHs(item.description);
    lines.push({ lineNo: lineIdx + 1, code: item.code, pn: item.pn, description: item.description, quantity: qty, unit: item.unit, cases: '', netWeight: 0, grossWeight: 0, hsCode: item.hsCode || hsSug?.code || '', ...(hsSug ? { hsSuggested: true } : {}), origin: item.origin, found: true, warning: warnings.join(', ') || undefined });
    if (note) lines[lineIdx].packing = note;
    lines[lineIdx].confidence = confidence;
    const linePieces = gf ? gf.pieces : piecesFor(chosen, qty, lineIdx);
    // palette plus courte que l'article lui-même (pompe de 1,60 m relevée sur une palette de 1,20 m) :
    // l'article dépasserait, la palette prend sa longueur (cote signalée à vérifier)
    // longueur d'une unité prouvée par un envoi réel d'une seule unité (la fiche SAP seule ne suffit pas :
    // Grundfos expédie bien des SP5A-21 sur demi-palette 80 × 60 malgré les 120 cm de la fiche)
    const unitDims = variantsOf(item).find((v) => !v.mixed && v.qtyPerPackage === 1 && v.source !== SAP_SOURCE && v.length > 0 && Math.min(v.length, v.width) < 60);
    if (unitDims) {
      const longU = Math.max(unitDims.length, unitDims.width);
      for (const pc of linePieces) {
        if (!PALLET_RE.test(pc.type) || longU > 300) continue;
        const longP = Math.max(pc.l, pc.w);
        if (longP > 0 && longU > longP + 10) {
          if (pc.l >= pc.w) pc.l = longU;
          else pc.w = longU;
          pc.volume = (pc.l * pc.w * pc.h) / 1e6;
          pc.dimsInferred = true;
        }
      }
    }
    allPieces.push(...linePieces);
  }

  // ---------- Regroupements ----------
  const isSmall = (p: Piece) => p.volume > 0 && p.volume < SMALL_PKG_M3 && p.gross < SMALL_PKG_KG;
  const grundfosMode = options.strategy === 'grundfos';
  const grundfosGrouping = grundfosMode && options.grundfosGrouping !== false;
  const groups: { pieces: Piece[]; source: 'history' | 'rule' }[] = [];
  let pool = [...allPieces];

  if (grundfosGrouping) {
    // 1) Articles déjà mis ensemble dans un même colis par Grundfos → regroupés de la même façon
    //    (colis de moins de 300 kg : au-delà, Grundfos ne mélange pas dans vos PL)
    const parent = lines.map((_, i) => i);
    const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    const ids = (it?: CatalogItem) => (it ? [it.code, it.pn].filter(Boolean) : []);
    for (let i = 0; i < lineItems.length; i++)
      for (let j = i + 1; j < lineItems.length; j++) {
        const a = lineItems[i];
        const b = lineItems[j];
        if (!a || !b) continue;
        const linked = ids(b).some((x) => a.coPacked?.includes(x)) || ids(a).some((x) => b.coPacked?.includes(x));
        if (linked) parent[find(i)] = find(j);
      }
    const comps = new Map<number, Piece[]>();
    // seuls les restes (colis incomplets) et les petits colis sont mélangés : une palette pleine d'un article reste seule
    const mixable = (p: Piece) => p.gross < 300 && p.volume > 0 && (p.basis === 'partial' || (p.volume < 0.35 && p.gross < 150));
    for (const p of pool) {
      if (!mixable(p)) continue;
      const root = find(p.lineIdx);
      comps.set(root, [...(comps.get(root) ?? []), p]);
    }
    for (const list of comps.values()) {
      if (new Set(list.map((p) => p.lineIdx)).size < 2) continue; // il faut au moins deux articles différents
      groups.push({ pieces: list, source: 'history' });
      pool = pool.filter((p) => !list.includes(p));
    }
  }
  // 2) Petits colis restants réunis sur un carton ou une palette (tendance observée chez Grundfos,
  //    et règle de la proposition optimisée si l'option est activée)
  if (grundfosGrouping || (!grundfosMode && options.consolidate)) {
    const realPallet = (p: Piece) => PALLET_RE.test(p.type) && Math.max(p.l, p.w) >= 80 && Math.min(p.l, p.w) >= 50;
    // appareil déjà dans son propre carton (≥ 5 kg : pompe doseuse, coffret…) : il n'est jamais mélangé à d'autres articles ;
    // plusieurs exemplaires du même appareil peuvent être réunis entre eux
    const ownBox = (p: Piece) => p.basis === 'reference' && !p.repacked && !p.fromMixed && !realPallet(p) && p.gross >= 5;
    const small = pool.filter(isSmall);
    const loose = small.filter((p) => !ownBox(p));
    const boxed = small.filter(ownBox);
    if (loose.length >= 2) {
      groups.push({ pieces: loose, source: 'rule' });
      pool = pool.filter((p) => !loose.includes(p));
    }
    // plusieurs exemplaires d'un même appareil de taille moyenne connu seulement par sa fiche SAP (20 à 300 kg, pompe CR…) :
    // palettisés ensemble, comme Grundfos le fait, plutôt qu'une palette ou une caisse chacun
    const medium = new Map<number, Piece[]>();
    for (const p of pool) {
      const d = sorted3(p.l, p.w, p.h);
      // pompe immergée de 50 kg et plus : Grundfos l'expédie toujours seule dans sa caisse (vos PL : SP 4" lourdes et SP 6")
      const longHeavy = d[0] >= 150 && d[1] <= 45 && p.gross >= 50;
      // pompe de 100 kg et plus déjà sur sa palette / dans sa caisse (CR 15, CR 32, CRN 45…) : Grundfos l'expédie seule, jamais 4 empilées
      const heavyOwn = p.gross >= 100 || (p.gross >= 80 && d[2] >= 35);
      if (p.fromSap && p.basis === 'reference' && p.qty === 1 && p.gross >= 20 && p.gross <= 300 && d[0] <= 250 && !realPallet(p) && !longHeavy && !heavyOwn) medium.set(p.lineIdx, [...(medium.get(p.lineIdx) ?? []), p]);
    }
    for (const list of medium.values()) {
      if (list.length < 2) continue;
      groups.push({ pieces: list, source: 'rule' });
      pool = pool.filter((p) => !list.includes(p));
    }
    // 2 ou 3 cartons d'un même appareil partent tels quels ; au-delà, réunis sur une palette
    const byLine = new Map<number, Piece[]>();
    // (seulement les colis pas déjà regroupés ci-dessus : un colis ne doit jamais compter deux fois)
    for (const p of boxed) if (pool.includes(p)) byLine.set(p.lineIdx, [...(byLine.get(p.lineIdx) ?? []), p]);
    for (const list of byLine.values()) {
      if (list.length <= 3) continue;
      groups.push({ pieces: list, source: 'rule' });
      pool = pool.filter((p) => !list.includes(p));
    }
  }

  // Manutention : un carton de plus de 30 kg ne se porte pas à la main (recommandation courante 25 kg) → posé sur palette
  // normalisée (demi-palette 80 × 60 ou Europe 120 × 80, socle 15 cm, tare 10 / 25 kg)
  // (proposition optimisée uniquement : « selon Grundfos » reproduit ce que Grundfos fait réellement)
  if (!grundfosMode) pool = pool.map((p) => {
    // une « palette » plus petite que 80 × 50 est en fait un carton (même règle que pour le libellé final)
    const realPal = /pal|euro|half|skid|plate/i.test(p.type) && Math.max(p.l, p.w) >= 80 && Math.min(p.l, p.w) >= 50;
    const crateOrPallet = realPal || /crate|caisse|kiste|wood|box/i.test(p.type) || p.gross >= 60 && /pal|euro|half|skid|plate/i.test(p.type) && Math.max(p.l, p.w) >= 150;
    if (crateOrPallet || p.gross <= MANUAL_KG || !(p.l > 0 && p.w > 0 && p.h > 0)) return p;
    const [a, b] = [Math.max(p.l, p.w), Math.min(p.l, p.w)];
    const pal = a <= 80 && b <= 60 ? { type: 'Demi-palette', l: 80, w: 60, tare: 10 } : a <= 120 && b <= 80 ? { type: 'Palette', l: 120, w: 80, tare: 25 } : a <= 120 && b <= 100 ? { type: 'Palette', l: 120, w: 100, tare: 30 } : null;
    if (!pal) return p;
    const h = p.h + PALLET_BASE_CM;
    return { ...p, type: pal.type, l: pal.l, w: pal.w, h, volume: (pal.l * pal.w * h) / 1e6, gross: p.gross + pal.tare, palletized: true };
  });

  const packages: PLPackage[] = [];
  const casesByLine = new Map<number, number[]>();
  const addCase = (lineIdx: number, no: number) => casesByLine.set(lineIdx, [...(casesByLine.get(lineIdx) ?? []), no]);
  for (const p of pool) {
    const no = packages.length + 1;
    packages.push({ no, type: p.type, length: p.l, width: p.w, height: p.h, volume: round(p.volume, 3), netWeight: Math.max(0.01, round(p.net, 2)), grossWeight: Math.max(0.01, round(p.gross, 2)), contents: [{ code: p.code, quantity: round(p.qty, 4) }], basis: p.basis });
    addCase(p.lineIdx, no);
  }
  for (const grp of groups) {
    for (const g of consolidate(grp.pieces)) {
      const no = packages.length + 1;
      packages.push({ ...g, no, groupSource: grp.source });
      for (const p of grp.pieces) if (g.contents.some((c) => c.code === p.code)) addCase(p.lineIdx, no);
    }
  }

  // Convention L × l × H : la longueur est toujours la plus grande cote au sol
  for (const p of packages) {
    // colis élancé hors palette (ex. pompe 14 × 12 × 143 cm) : il voyage couché, pas debout
    const realPallet = PALLET_RE.test(p.type) && Math.max(p.length, p.width) >= 80 && Math.min(p.length, p.width) >= 50;
    if (!realPallet && p.height > 60 && p.height > 2.5 * Math.max(p.length, p.width)) {
      [p.length, p.width, p.height] = [p.height, Math.max(p.length, p.width), Math.min(p.length, p.width)];
    }
    if (p.width > p.length) [p.length, p.width] = [p.width, p.length];
    // codes d'emballage SAP sans sens pour le client (GIN, EGO…) : petit colis = carton
    if (/^(gin|ego)$/i.test(p.type.trim())) p.type = p.grossWeight >= 50 ? 'Caisse' : 'Carton';
    // « carton » de plus de 80 kg sur une base d'au moins 60 × 60 (surpresseur, ballon) : il est forcément posé sur une palette
    if (/^carton$/i.test(p.type.trim()) && p.grossWeight > 80 && Math.min(p.length, p.width) >= 60) p.type = 'Carton sur palette';
    // libellé SAP tronqué (« Generi… ») : palette si elle en a la largeur, sinon caisse
    if (/^generi/i.test(p.type.trim())) p.type = p.width >= 60 ? 'Palette' : 'Caisse';
    // pompe verticale (CR 15 à CR 64…) vissée seule sur une palette étroite de 40 à 50 cm : c'est ainsi que Grundfos l'expédie
    const vertical = p.contents.length === 1 && /^\s*CR[A-Z]{0,2}\s?\d/i.test(lines.find((l) => l.code === p.contents[0].code)?.description ?? '');
    const skid = ((PALLET_RE.test(p.type) && !/plywood|plate/i.test(p.type)) || (vertical && /caisse/i.test(p.type))) && p.width >= 35 && p.width < 60 && p.height >= 45 && p.length >= 90 && p.length < 200 && p.grossWeight >= 80;
    if (skid) { p.type = 'Palette étroite'; continue; }
    // petite CR (CR 3 à CR 15-5) seule : Grundfos l'envoie en « Pre-Pack », un carton de 30 à 34 cm de côté
    if (vertical && /caisse/i.test(p.type) && p.width < 35 && p.length < 150) { p.type = 'Carton'; continue; }
    // « Box » de Grundfos pour un colis lourd ou très long (pompe immergée de 3,5 m, 114 kg) : caisse en bois, pas un carton
    if (/^box$/i.test(p.type.trim()) && p.grossWeight >= 50) p.type = 'Caisse';
    // « carton » de plus de 1,50 m et 60 kg (pompe immergée) : c'est une caisse
    if (/carton/i.test(p.type) && p.grossWeight >= 60 && p.length >= 150) p.type = 'Caisse';
    // « palette » de 30 cm de large sous une pompe de 3,5 m : c'est un berceau en bois, présenté comme une caisse
    if (PALLET_RE.test(p.type) && p.length >= 150 && p.width < 50) p.type = p.grossWeight >= 50 ? 'Caisse' : 'Carton';
    // « Pallet » / « EURO PAL » de moins de 80 × 50 cm (et moins de 1,5 m) : c'est un carton, le libellé suit
    if (PALLET_RE.test(p.type) && !/plywood/i.test(p.type) && p.length > 0 && (p.width < 30 || ((p.length < 80 || p.width < 50) && p.length < 150)))
      // lourd ou très long (pompe immergée sur berceau de 29 cm, pompe de 120 kg) : c'est une caisse / un berceau en bois, pas un carton
      // vos PL : pompes immergées de 63 à 158 kg en caisse bois ; tubes et petits colis de 21 à 49 kg en carton
      p.type = p.grossWeight >= 50 ? 'Caisse' : 'Carton';
  }

  // Dimensions à vérifier : reconstituées à partir du volume, ou calculées pour une quantité jamais expédiée ainsi
  const lineInferred = new Set(allPieces.filter((p) => p.dimsInferred).map((p) => p.lineIdx));
  const lineSimilar = new Set(allPieces.filter((p) => p.similar || p.repacked).map((p) => p.lineIdx));
  const codeLine = new Map(lines.map((l, i) => [l.code, i] as const));
  for (const p of packages) {
    const idx = p.contents.map((c) => codeLine.get(c.code)).filter((i): i is number => i !== undefined);
    if (idx.some((i) => lineInferred.has(i))) p.dimCheck = 'inferred';
    else if (idx.some((i) => lineSimilar.has(i))) p.dimCheck = 'estimated';
    // une palette pleine déjà expédiée telle quelle reste fiable ; seuls les colis recalculés (incomplets, regroupés) sont à vérifier
    else if (p.basis !== 'reference' && idx.some((i) => lines[i].confidence === 'estimated' || lines[i].confidence === 'mixed')) p.dimCheck = 'estimated';
    else if (idx.some((i) => lines[i].confidence === 'mixed')) p.dimCheck = 'estimated';
  }

  // Indications de dessin : nombre d'unités et forme des articles
  const itemByCode = new Map<string, CatalogItem | undefined>();
  lines.forEach((l, i) => itemByCode.set(l.code, lineItems[i]));
  for (const p of packages) {
    const units = Math.round(p.contents.reduce((s, c) => s + c.quantity, 0));
    if (units >= 1) p.load = { units, long: p.contents.some((c) => isLongItem(itemByCode.get(c.code))) };
  }

  // Poids par ligne article (hors tare des palettes groupées)
  for (const p of allPieces) {
    const l = lines[p.lineIdx];
    l.netWeight = round(l.netWeight + p.net, 2);
    l.grossWeight = round(l.grossWeight + p.gross, 2);
  }
  lines.forEach((l, i) => (l.cases = formatCases(casesByLine.get(i) ?? [])));

  const sum = (f: (p: PLPackage) => number) => packages.reduce((s, p) => s + f(p), 0);
  return {
    date: new Date().toISOString().slice(0, 10),
    reference: options.reference ?? '',
    lines,
    packages,
    totals: {
      quantity: round(lines.reduce((s, l) => s + l.quantity, 0), 2),
      packages: packages.length,
      netWeight: round(sum((p) => p.netWeight), 2),
      grossWeight: round(sum((p) => p.grossWeight), 2),
      volume: round(sum((p) => p.volume), 3),
    },
  };
}

/** [1,2,3,5] -> "1-3, 5" */
export function formatCases(nums: number[]): string {
  const u = [...new Set(nums)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < u.length; i++) {
    let j = i;
    while (j + 1 < u.length && u[j + 1] === u[j] + 1) j++;
    parts.push(i === j ? `${u[i]}` : `${u[i]}-${u[j]}`);
    i = j;
  }
  return parts.join(', ');
}

/**
 * Parse un collage depuis Excel : "CODE<TAB>PN<TAB>QTE" ou "CODE;QTE" ou "CODE QTE".
 * La dernière valeur numérique est la quantité.
 */
export function parsePastedRequests(text: string): Omit<RequestLine, 'id'>[] {
  const out: Omit<RequestLine, 'id'>[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parts = line.split(/\t|;|\|/).map((s) => s.trim());
    if (parts.length === 1) parts = line.split(/,(?=\s*\d+(?:[.,]\d+)?\s*$)|\s+/).map((s) => s.trim());
    parts = parts.filter((p, i) => p !== '' || i === 1);
    if (parts.length < 2) continue;
    const qty = Number(parts[parts.length - 1].replace(',', '.'));
    if (!Number.isFinite(qty)) continue; // ligne d'en-tête
    const ids = parts.slice(0, -1);
    out.push({ code: ids[0] ?? '', pn: ids.length > 1 ? ids[1] : '', quantity: qty });
  }
  return out;
}
