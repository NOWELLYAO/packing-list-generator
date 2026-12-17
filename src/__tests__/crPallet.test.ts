import { describe, expect, it } from 'vitest';
import { generatePackingList } from '../lib/generate';
import { SAP_SOURCE } from '../lib/variants';
import type { CatalogItem, PackVariant } from '../types';

const v = (o: Partial<PackVariant>): PackVariant => ({ qtyPerPackage: 1, packageType: 'Carton', length: 0, width: 0, height: 0, volumePerPackage: 0, netWeightPerUnit: 0, grossWeightPerUnit: 0, mixed: false, source: 'PL 1', count: 1, ...o });
const item = (code: string, description: string, variants: PackVariant[]): CatalogItem =>
  ({ id: code, code, pn: code, description, unit: 'PCS', hsCode: '', origin: '', ...variants[0], variants }) as unknown as CatalogItem;

// famille CR expédiée sur palettes 120 × 80 (relevés réels)
const cr5 = item('96516993', 'CR5-10 A-A-A-E-HQQE', [v({ qtyPerPackage: 6, packageType: 'PALPLATE', length: 120, width: 80, height: 110, grossWeightPerUnit: 40.3, netWeightPerUnit: 36, count: 3 })]);
const cr3 = item('96516593', 'CR3-6 A-A-A-E-HQQE', [v({ qtyPerPackage: 6, packageType: 'PALPLATE', length: 120, width: 80, height: 80, grossWeightPerUnit: 27.2, netWeightPerUnit: 23 })]);
// CR10-9 connue seulement par sa fiche SAP (carton 114 × 33 × 34, 62 kg)
const cr10 = item('96500987', 'CR10-9 A-A-A-E-HQQE 3x230/400 50 HZ', [v({ packageType: 'Caisse', length: 114.2, width: 33.4, height: 34.1, volumePerPackage: 0.13, grossWeightPerUnit: 62, netWeightPerUnit: 58, source: SAP_SOURCE, count: 10 })]);

describe('pompe verticale connue par SAP seulement', () => {
  it('part sur palette 120 × 80 comme sa famille, pas en cartons isolés', () => {
    const pl = generatePackingList([cr5, cr3, cr10], [{ id: '1', code: '96500987', pn: '', quantity: 2 }] as never, { consolidate: true, reference: '' } as never);
    expect(pl.packages).toHaveLength(1);
    const p = pl.packages[0];
    expect([p.length, p.width]).toEqual([120, 80]);
    expect(p.netWeight).toBeCloseTo(116);
    expect(p.grossWeight).toBeGreaterThan(130);
    expect(p.grossWeight).toBeLessThan(160);
  });
  it('5 unités tiennent sur une seule palette (3 couches)', () => {
    const pl = generatePackingList([cr5, cr3, cr10], [{ id: '1', code: '96500987', pn: '', quantity: 5 }] as never, { consolidate: true, reference: '' } as never);
    expect(pl.packages).toHaveLength(1);
    expect(pl.packages[0].height).toBeLessThanOrEqual(125);
  });
});
