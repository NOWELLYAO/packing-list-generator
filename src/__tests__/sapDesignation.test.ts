import { describe, expect, it } from 'vitest';
import { mergeCatalog } from '../lib/normalize';
import { parseSapMaster } from '../lib/sapMaster';
import type { CatalogItem } from '../types';

const base = (over: Partial<CatalogItem>): CatalogItem =>
  ({ id: 'x', code: '96122015', pn: '96122015', description: 'CR32-5 A-F-A-E-', unit: 'PCS', qtyPerPackage: 1, packageType: 'Palette',
    length: 162, width: 49, height: 61, volumePerPackage: 0.48, netWeightPerUnit: 170, grossWeightPerUnit: 190, hsCode: '', origin: '', source: 'PL', ...over }) as CatalogItem;

describe('désignation SAP prioritaire', () => {
  it('un fichier de désignations SAP remplace la désignation tronquée des PL', () => {
    const m = parseSapMaster([{ name: 's', rows: [['Material', 'Material description'], ['96122015', 'CR32-5 A-F-A-E-HQQE 3x400D 50 HZ']] }] as never)!;
    expect(m.items).toHaveLength(0);
    const r = mergeCatalog([base({})], m.designations);
    expect(r.catalog[0].description).toBe('CR32-5 A-F-A-E-HQQE 3x400D 50 HZ');
    expect(r.catalog[0].descSap).toBe(true);
    expect(r.catalog[0].length).toBe(162); // emballage inchangé
  });
  it('accepte un fichier PN / Désignation', () => {
    const m = parseSapMaster([{ name: 's', rows: [['PN', 'Désignation'], ['96122015', 'CR32-5 A-F-A-E-HQQE']] }] as never)!;
    expect(mergeCatalog([base({})], m.designations).catalog[0].description).toBe('CR32-5 A-F-A-E-HQQE');
  });
  it("n'ajoute pas d'article sans emballage", () => {
    const m = parseSapMaster([{ name: 's', rows: [['Material', 'Material description'], ['99999999', 'NOUVEL ARTICLE']] }] as never)!;
    expect(mergeCatalog([base({})], m.designations).catalog).toHaveLength(1);
  });
  it('une PL importée ensuite ne remplace plus la désignation SAP, même plus longue', () => {
    const sap = base({ description: 'CR32-5 A-F-A-E-HQQE', descSap: true });
    const pl = base({ description: 'CR32-5 A-F-A-E-HQQE 3x400D 50 HZ (texte PL)', source: 'PL 2' });
    expect(mergeCatalog([sap], [pl]).catalog[0].description).toBe('CR32-5 A-F-A-E-HQQE');
  });
  it('une fiche SAP impose sa désignation même plus courte', () => {
    const prev = base({ description: 'CR32-5 A-F-A-E- texte long venant de la PL' });
    const sap = base({ description: 'CR32-5 A-F-A-E-HQQE', descSap: true });
    expect(mergeCatalog([prev], [sap]).catalog[0].description).toBe('CR32-5 A-F-A-E-HQQE');
  });
  it('restaure le zéro de tête et lit les dimensions en DM', () => {
    const m = parseSapMaster([{ name: 's', rows: [
      ['Material', 'Description', 'Gross Weight', 'Net Weight', 'Length', 'Width', 'Height', 'Unit'],
      ['5101952', 'SP5A-52', '62', '55', '2100', '210', '220', 'MM'],
      ['96109562', 'TP 125-420', '482', '434', '12', '10', '15', 'DM'],
    ] }] as never)!;
    expect(m.items.map((i) => i.code)).toEqual(['05101952', '96109562']);
    expect([m.items[1].length, m.items[1].width, m.items[1].height]).toEqual([120, 100, 150]);
  });
});
