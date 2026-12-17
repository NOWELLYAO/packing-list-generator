import { describe, expect, it } from 'vitest';
import { extractOrder } from '../lib/orderImport';
import type { CatalogItem } from '../types';

const item = { id: 'a', code: '96500987', pn: '96500987', description: 'CR10-9 A-A-A-E-HQQE 3x230/400 50 HZ', unit: 'PCS', qtyPerPackage: 1, packageType: 'Carton', length: 114, width: 33, height: 34, volumePerPackage: 0.13, netWeightPerUnit: 58, grossWeightPerUnit: 62, hsCode: '', origin: '', source: 'x' } as CatalogItem;
const D = 'CR10-9 A-A-A-E-HQQE 3x230/400 50 HZ';
const cases: [string, string[], number][] = [
  ['n° de ligne + 50 HZ + prix/total', [`1 96500987 ${D} 1362,20 2724.40 6-8 semaines Fiche`], 2],
  ['milliers avec espace dans la cellule', ['10', '96500987', D, '2 PCS', '1 362,20', '2 724,40'], 2],
  ['milliers avec espace, tout dans une cellule', [`96500987 ${D} 2 PCS 1 362,20 2 724,40`], 2],
  ['format point décimal', [`96500987 ${D} 3 1362.20 4086.60`], 3],
  ['format allemand + 5,000 PC', ['0010', '96500987', D, '5,000 PC', '1.362,20', '6.811,00'], 5],
  ['devise', [`96500987 ${D} 1 362,20 € 2 724,40 €`], 2],
  ['remise', [`96500987 ${D} 2 1362,20 10% 1225,98 2451,96`], 2],
  ['TVA nulle en fin', [`96500987 ${D} 1362,20 2724,40 0,00`], 2],
  ['quantité 1', [`96500987 ${D} 1362,20 1362,20`], 1],
  ['délai avant la quantité', [`96500987 ${D} 6-8 semaines 4 1362,20 5448,80`], 4],
  ['prix entiers', [`96500987 ${D} 2 1362 2724`], 2],
  ['format anglais', [`96500987 ${D} 2 1,362.20 2,724.40`], 2],
  ['position et quantité avant le code', ['2', '3', '96500987', D, '1362,20', '4086,60'], 3],
  ['quantité seule', [`96500987 ${D} 7 PCS`], 7],
  ['photo : position, colonne parasite, 50HZ collé', ['2 3 96500987 CR10-9 A- - E-HQQE 3x230/400 50HZ 854,00 1708,00 6-8 semaines Fiche'], 2],
  ['prix sans total, quantité après la désignation', [`96500987 ${D} 2`], 2],
  ['grande quantité', [`96500987 ${D} 12 1362,20 16 346,40`], 12],
];

describe('commande client : quantités', () => {
  for (const [name, row, q] of cases)
    it(name, () => {
      const out = extractOrder([[row]], [item]);
      expect(out.map((o) => [o.code, o.quantity])).toEqual([['96500987', q]]);
    });
  it('tableau avec en-tête Qté', () => {
    const t = [
      ['Pos', 'Article', 'Désignation', 'Qté', 'PU', 'Total'],
      ['1', '96500987', D, '2', '1 362,20', '2 724,40'],
    ];
    expect(extractOrder([t], [item]).map((o) => o.quantity)).toEqual([2]);
  });
});
