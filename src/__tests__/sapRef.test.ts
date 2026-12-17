import { describe, expect, it } from 'vitest';
import { parseSapMaster } from '../lib/sapMaster';
import { currentPayload, packRef, refItem, saveRefFromItems, setRef, unpackRef } from '../lib/sapRef';
import { findItem } from '../lib/generate';
import { searchCatalog } from '../components/ArticleSearch';

const sheet = [
  ['Material', 'Description', 'Gross Weight', 'Net Weight', 'Unit of Weight', 'Volume', 'Volume Unit', 'Length', 'Width', 'Height', 'Unit'],
  ['96122015', 'CR32-5 A-F-A-E-HQQE 3x400/690 50 HZ', '191.1', '158.1', 'KG', '494.6', 'CDM', '1615', '490', '625', 'MM'],
  ['116251', 'Cable term. kit 1,5-6mm2 4 to 4 core', '0.25', '0.187', 'KG', '2.819', 'CDM', '361', '142', '55', 'MM'],
  ['98000001', 'Kit pouces', '2', '1.8', 'KG', '', '', '10', '5', '4', '"'],
];

describe('référentiel SAP', () => {
  it("sert d'article de secours, restaure les zéros de tête et lit les pouces", async () => {
    const m = parseSapMaster([{ name: 's', rows: sheet }] as never)!;
    expect(m.items.map((i) => i.code)).toEqual(['96122015', '00116251', '98000001']);
    expect(m.items[2].length).toBeCloseTo(25.4);
    await saveRefFromItems(m.items, 'test.xlsx');
    expect(findItem([], '96122015', '')?.description).toBe('CR32-5 A-F-A-E-HQQE 3x400/690 50 HZ');
    expect(refItem('116251')?.code).toBe('00116251');
    // la base reste prioritaire
    const own = { ...m.items[0], id: 'own', description: 'fiche de la base' };
    expect(findItem([own], '96122015', '')?.description).toBe('fiche de la base');
    expect(searchCatalog([], 'CR32-5')[0].code).toBe('96122015');
    expect(searchCatalog([own], '96122015').map((i) => i.description)).toEqual(['fiche de la base']);
  });
  it('se compresse et se relit à l’identique', async () => {
    const p = currentPayload()!;
    const back = await unpackRef(await packRef(p));
    expect(back.rows).toEqual(p.rows);
    await setRef(null);
    expect(refItem('96122015')).toBeUndefined();
  });
});

describe('commande client et référentiel SAP', () => {
  it('reconnaît un code du référentiel et lit la quantité total ÷ prix', async () => {
    const { extractOrder } = await import('../lib/orderImport');
    const m = parseSapMaster([{ name: 's', rows: sheet }] as never)!;
    await saveRefFromItems(m.items, 'test.xlsx');
    const rows = [['1 96122015 CR32-5 A-F-A-E-HQQE 3x400/690 50 HZ 1362,20 2724.40 6-8 semaines Fiche']];
    const out = extractOrder([rows], []);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ code: '96122015', quantity: 2, match: 'sap' });
    await setRef(null);
  });
});

describe('commande client : code mal lu', () => {
  it('retrouve un code du référentiel à un chiffre près', async () => {
    const { extractOrder } = await import('../lib/orderImport');
    const m = parseSapMaster([{ name: 's', rows: sheet }] as never)!;
    await saveRefFromItems(m.items, 'test.xlsx');
    const out = extractOrder([[['96122O15'.replace('O', '9') + ' CR32-5 1362,20 2724,40']]], []);
    expect(out[0]).toMatchObject({ code: '96122015', match: 'approx', quantity: 2 });
    await setRef(null);
  });
});
