import { useMemo, useRef, useState } from 'react';
import type { CatalogItem } from '../types';
import { norm } from '../lib/detect';
import { exportCatalogXlsx, exportDesignationsXlsx } from '../lib/exporters';
import { hasSapDesignation } from '../lib/variants';
import { isRefItem, refRows, rowItem, useSapRef } from '../lib/sapRef';
import { uid as newId } from '../lib/normalize';
import { mergeCatalog, uid } from '../lib/normalize';
import ItemEditor from './ItemEditor';
import { useCan } from '../lib/access';
import InfoTip from './InfoTip';
import BoxIcon from './BoxIcon';
import { dimsText, packLabel, useLang } from '../lib/i18n';
import { listSnapshots, snapshotCatalog, useSafety } from '../lib/safety';
import { sanitizeCatalog } from '../lib/validate';
import { hasError, itemIssues, needsCheck } from '../lib/quality';
import { downloadCatalogBackup } from '../lib/backup';
import { catalogHealth, HEALTH_LABEL, HEALTH_ORDER, type HealthStatus } from '../lib/health';

interface Props {
  catalog: CatalogItem[];
  setCatalog: (c: CatalogItem[], o?: { allowEmpty?: boolean }) => void;
  toast: (msg: string) => void;
}

type Filter = 'all' | 'health' | 'errors' | 'check' | 'variants' | 'nosap' | 'sapref';
const PAGE = 60;


export default function CatalogPanel({ catalog, setCatalog, toast }: Props) {
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  // liste repliée à l'ouverture : elle s'affiche dès qu'on cherche, qu'on choisit un filtre ou qu'on la demande
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [editing, setEditing] = useState<{ item: CatalogItem; isNew: boolean } | null>(null);
  const can = useCan();
  const canEdit = can('catalogEdit');
  const canExport = can('catalogExport');
  const canBackup = can('catalogBackup');
  const canLoad = can('catalogLoad');
  const canRestore = can('catalogRestore');
  const canClear = can('catalogClear');
  const backupRef = useRef<HTMLInputElement>(null);
  const lang = useLang();
  const { ask, notify } = useSafety();
  const [snapKey, setSnapKey] = useState(0);
  const snapshots = useMemo(() => listSnapshots(), [snapKey, catalog]); // eslint-disable-line react-hooks/exhaustive-deps
  const hasMenu = canExport || canBackup || (canRestore && snapshots.length > 0) || canClear;

  const health = useMemo(() => catalogHealth(catalog), [catalog]);
  const ref = useSapRef();
  // référentiel SAP : articles absents de la base, consultables et ajoutables
  const refList = useMemo(() => {
    if (!ref) return [];
    const known = new Set(catalog.flatMap((c) => [norm(c.code), norm(c.pn)]));
    return refRows().filter((r) => !known.has(norm(r[0])));
  }, [catalog, ref]);
  const filtered = useMemo(() => {
    const tokens = norm(q).split(' ').filter(Boolean);
    const refMatch = () =>
      refList
        .filter((r) => {
          if (!tokens.length) return true;
          const hay = norm(`${r[0]} ${r[1]}`);
          return tokens.every((t) => hay.includes(t));
        })
        .map(rowItem);
    if (filter === 'sapref') return refMatch();
    const rank = (c: CatalogItem) => HEALTH_ORDER.indexOf(health.map.get(c.id)?.status ?? 'ok');
    const list = catalog
      .filter((c) =>
        filter === 'health'
          ? health.map.get(c.id)?.status !== 'ok'
          : filter === 'errors'
            ? hasError(c)
            : filter === 'check'
              ? needsCheck(c)
              : filter === 'variants'
                ? (c.variants?.length ?? 0) > 1
                : filter === 'nosap'
                  ? !hasSapDesignation(c)
                  : true,
      )
      .filter((c) => {
        if (!tokens.length) return true;
        const hay = norm(`${c.code} ${c.pn} ${c.description}`);
        return tokens.every((t) => hay.includes(t));
      })
      .sort((a, b) => String(a.description || a.code || '').localeCompare(String(b.description || b.code || '')));
    // santé : les plus graves d'abord, puis les articles les plus expédiés
    if (filter === 'health') return list.sort((a, b) => rank(a) - rank(b) || (health.map.get(b.id)?.seen ?? 0) - (health.map.get(a.id)?.seen ?? 0));
    // recherche dans « Tous » : la base d'abord, puis le référentiel SAP
    return filter === 'all' && tokens.length ? [...list, ...refMatch()] : list;
  }, [catalog, q, filter, health, refList]);
  const toCheck = useMemo(() => catalog.filter(needsCheck).length, [catalog]);
  const errorsCount = useMemo(() => catalog.filter(hasError).length, [catalog]);
  const noSap = useMemo(() => catalog.filter((c) => !hasSapDesignation(c)), [catalog]);
  // liste à extraire de SAP (Material + Material description), réimportable telle quelle
  const exportNoSap = () => void exportDesignationsXlsx([...new Set(noSap.map((c) => c.pn || c.code))].sort());
  const withVariants = useMemo(() => catalog.filter((c) => (c.variants?.length ?? 0) > 1).length, [catalog]);

  const clearAll = async () => {
    const ok = await ask({
      title: 'Vider toute la base ?',
      message: `Les ${catalog.length} articles seront supprimés de cet appareil. Une sauvegarde automatique est faite avant, et vous pourrez annuler juste après.`,
      confirmLabel: 'Vider la base',
      typeToConfirm: 'VIDER',
    });
    if (!ok) return;
    const before = catalog;
    snapshotCatalog(before, 'avant « Vider la base »');
    setSnapKey((k) => k + 1);
    setCatalog([], { allowEmpty: true });
    notify(`${before.length} articles supprimés`, () => setCatalog(before));
  };

  const restoreSnapshot = async (id: string) => {
    const s = listSnapshots().find((x) => x.id === id);
    if (!s) return;
    const ok = await ask({
      title: 'Restaurer cette sauvegarde ?',
      message: `La base actuelle (${catalog.length} articles) sera remplacée par la sauvegarde du ${new Date(s.createdAt).toLocaleString('fr-FR')} (${s.catalog.length} articles). La base actuelle est elle-même sauvegardée avant.`,
      confirmLabel: 'Restaurer',
    });
    if (!ok) return;
    const before = catalog;
    snapshotCatalog(before, 'avant restauration');
    setSnapKey((k) => k + 1);
    setCatalog(s.catalog);
    notify(`Base restaurée (${s.catalog.length} articles)`, () => setCatalog(before));
  };

  const save = (item: CatalogItem) => {
    const exists = catalog.some((c) => c.id === item.id);
    setCatalog(exists ? catalog.map((c) => (c.id === item.id ? item : c)) : [item, ...catalog]);
    setEditing(null);
    toast('Article enregistré');
  };

  const newItem = (): CatalogItem => ({
    id: uid(), code: '', pn: '', description: '', unit: 'PCS', qtyPerPackage: 1, packageType: 'Carton',
    length: 0, width: 0, height: 0, volumePerPackage: 0, netWeightPerUnit: 0, grossWeightPerUnit: 0,
    hsCode: '', origin: '', source: 'Saisie manuelle', updatedAt: new Date().toISOString(), manual: true,
  });

  const downloadBackup = () => {
    downloadCatalogBackup(catalog);
    toast('Base sauvegardée : gardez le fichier dans vos Fichiers ou sur un cloud');
  };

  const restoreBackup = async (f: File | undefined) => {
    if (!f) return;
    try {
      const { items: data, rejected } = sanitizeCatalog(JSON.parse(await f.text()));
      if (!data.length) return toast("Ce fichier ne contient aucun article valide (code ou PN manquant)");
      const skipped = rejected ? ` — ${rejected} élément(s) invalide(s) ignoré(s)` : '';
      if (!catalog.length) {
        setCatalog(data);
        return toast(`${data.length} articles chargés${skipped}`);
      }
      const before = catalog;
      snapshotCatalog(before, 'avant chargement JSON');
      setSnapKey((k) => k + 1);
      const r = mergeCatalog(catalog, data);
      setCatalog(r.catalog);
      notify(`${r.added} ajoutés, ${r.updated} complétés${skipped}`, () => setCatalog(before));
    } catch {
      toast('Fichier de base invalide');
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h2>Base d'articles</h2>
          <p className="hint">
            {catalog.length} articles{refList.length ? ` (+ ${refList.length.toLocaleString('fr-FR')} dans le référentiel SAP)` : ''} · {withVariants} avec plusieurs emballages <InfoTip k="variants" /> · {toCheck} à
            vérifier <InfoTip k="toCheck" />
          </p>
        </div>
        <div className="row wrap">
          {canEdit && (
            <button className="btn primary" onClick={() => setEditing({ item: newItem(), isNew: true })}>
              + Article
            </button>
          )}
          {canLoad && (
            <button className="btn" onClick={() => backupRef.current?.click()}>
              Charger une base JSON
            </button>
          )}
          <input
            ref={backupRef}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(e) => {
              void restoreBackup(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          {hasMenu && <details className="menu">
            <summary className="btn ghost">Plus…</summary>
            <div className="menu-list" onClick={(e) => ((e.currentTarget.closest('details') as HTMLDetailsElement).open = false)}>
              {canBackup && (
                <button onClick={downloadBackup} disabled={!catalog.length}>
                  Sauvegarder la base (JSON)
                </button>
              )}
              {canExport && (
                <button onClick={() => exportCatalogXlsx(catalog)} disabled={!catalog.length}>
                  Exporter en Excel
                </button>
              )}
              {canRestore && snapshots.length > 0 && <div className="menu-sep">Sauvegardes automatiques</div>}
              {(canRestore ? snapshots : []).map((s) => (
                <button key={s.id} onClick={() => restoreSnapshot(s.id)}>
                  Restaurer : {s.catalog.length} articles · {new Date(s.createdAt).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}
                  <small className="hint"> ({s.reason})</small>
                </button>
              ))}
              {canClear && <div className="menu-sep danger">Zone sensible</div>}
              {canClear && (
                <button className="danger" disabled={!catalog.length} onClick={() => void clearAll()}>
                  Vider la base…
                </button>
              )}
            </div>
          </details>}
        </div>
      </div>

      {catalog.length > 0 && (
        <section className="health-card" aria-labelledby="health-title">
          <div className="health-main">
            <div className={`health-score ${health.okPct >= 90 ? 'good' : health.okPct >= 70 ? 'mid' : 'low'}`}>
              <b>{health.okPct} %</b>
              <small>fiable</small>
            </div>
            <div>
              <h3 id="health-title" className="section-title">
                Santé de la base <InfoTip k="health" />
              </h3>
              <p className="hint">
                {health.toFix === 0
                  ? 'Tous les articles reposent sur un emballage réellement relevé.'
                  : `${health.counts.ok} articles fiables · ${health.toFix} reposent sur une estimation : saisissez leurs vraies dimensions pour fiabiliser vos PL.`}
              </p>
            </div>
            {health.toFix > 0 && (
              <button
                className={filter === 'health' ? 'btn' : 'btn primary'}
                onClick={() => {
                  setFilter(filter === 'health' ? 'all' : 'health');
                  setLimit(PAGE);
                }}
              >
                {filter === 'health' ? 'Afficher tous les articles' : `Corriger les ${health.toFix} articles`}
              </button>
            )}
          </div>
          {health.toFix > 0 && (
            <div className="health-chips">
              {HEALTH_ORDER.filter((k) => k !== 'ok' && health.counts[k] > 0).map((k) => (
                <span key={k} className={`chip health-${k}`}>
                  {HEALTH_LABEL[k]} : {health.counts[k]}
                </span>
              ))}
            </div>
          )}
        </section>
      )}

      <div className="filter-bar">
        <div className="search-box small">
          <span className="search-icon">⌕</span>
          <input
            placeholder="Rechercher…"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setLimit(PAGE);
            }}
          />
        </div>
        <div className="segmented">
          {(
            [
              ['all', 'Tous'],
              ...(health.toFix ? ([['health', `À fiabiliser (${health.toFix})`]] as [Filter, string][]) : []),
              ...(errorsCount ? ([['errors', `Données suspectes (${errorsCount})`]] as [Filter, string][]) : []),
              ['check', `À vérifier (${toCheck})`],
              ['variants', `Multi-emballages (${withVariants})`],
              ...(noSap.length ? ([['nosap', `Désignation non SAP (${noSap.length})`]] as [Filter, string][]) : []),
              ...(refList.length ? ([['sapref', `Référentiel SAP (${refList.length.toLocaleString('fr-FR')})`]] as [Filter, string][]) : []),
            ] as [Filter, string][]
          ).map(([k, label]) => (
            <button
              key={k}
              className={filter === k ? 'on' : ''}
              onClick={() => {
                setFilter(k);
                setLimit(PAGE);
                setOpen(true);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {catalog.length === 0 ? (
        <div className="empty-state">
          <div className="empty-icon">🗂️</div>
          <p>
            <b>Aucun article.</b>
            <br />
            Importez vos Packing Lists ou chargez une base JSON.
          </p>
        </div>
      ) : (
        !(open || q.trim() || filter !== 'all') ? (
          <button className="btn list-toggle" onClick={() => setOpen(true)}>
            Afficher les {catalog.length.toLocaleString('fr-FR')} articles ▾
          </button>
        ) : null
      )}
      {catalog.length > 0 && !(open || q.trim() || filter !== 'all') && refList.length > 0 && (
        <button
          className="btn list-toggle"
          onClick={() => {
            setFilter('sapref');
            setLimit(PAGE);
            setOpen(true);
          }}
        >
          Parcourir le référentiel SAP : {refList.length.toLocaleString('fr-FR')} articles ▾
        </button>
      )}
      {catalog.length === 0 || !(open || q.trim() || filter !== 'all') ? null : (
        <div className="item-list">
          {!q.trim() && (
            <button
              className="link-btn list-toggle-up"
              onClick={() => {
                // replier depuis n'importe quel filtre : retour à la vue de départ
                setOpen(false);
                setFilter('all');
                setLimit(PAGE);
              }}
            >
              Replier la liste ▴
            </button>
          )}
          {filter === 'nosap' && (
            <p className="hint">
              Ces désignations viennent des PL (souvent tronquées). Importez un extrait SAP (colonnes « PN » et « Désignation ») pour les remplacer : la désignation SAP fait foi.{' '}
              <button className="link-btn" onClick={exportNoSap}>
                Télécharger la liste des codes
              </button>
            </p>
          )}
          {filter === 'sapref' && (
            <p className="hint">
              Articles de l'extrait SAP qui ne sont pas encore dans la base. Ils sont déjà utilisables dans les PL ; touchez-en un pour
              le vérifier et l'ajouter à la base.
            </p>
          )}
          {filtered.slice(0, limit).map((c) => (
            <button
              key={c.id}
              className="item-row"
              onClick={() =>
                // fiche du référentiel : ouverte comme un nouvel article, enregistrée dans la base
                isRefItem(c)
                  ? setEditing({ item: { ...c, id: newId(), source: 'Référentiel SAP', updatedAt: new Date().toISOString(), fromRef: undefined } as CatalogItem, isNew: true })
                  : setEditing({ item: c, isNew: false })
              }
            >
              <BoxIcon l={c.length} w={c.width} h={c.height} size={38} />
              <div className="item-main">
                <b>{c.description || '(sans désignation)'}</b>
                <span className="mono">
                  {c.code}
                  {c.pn && c.pn !== c.code ? ` · ${c.pn}` : ''}
                </span>
                {filter === 'health' && <span className="health-reason">{health.map.get(c.id)?.reason}</span>}
              </div>
              <div className="item-pack">
                <span>
                  {c.qtyPerPackage} / {packLabel(c.packageType, lang)}
                </span>
                <span className="hint">
                  {c.length ? dimsText(c.length, c.width, c.height, 'fr', '×') : c.volumePerPackage ? `${c.volumePerPackage} m³` : '—'} ·{' '}
                  {c.grossWeightPerUnit} kg/u
                </span>
              </div>
              <div className="item-flags">
                {(c.variants?.length ?? 0) > 1 && <span className="chip">{c.variants!.length} emb.</span>}
                {c.manual && <span className="chip chip-accent">manuel</span>}
                {isRefItem(c) && <span className="chip chip-accent">SAP · hors base</span>}
                {(() => {
                  const st: HealthStatus = health.map.get(c.id)?.status ?? 'ok';
                  return st !== 'ok' && st !== 'suspect' ? <span className={`chip health-${st}`}>{HEALTH_LABEL[st]}</span> : null;
                })()}
                {hasError(c) ? (
                  <span className="chip chip-danger" title={itemIssues(c).filter((i) => i.severity === 'error').map((i) => i.message).join(' ; ')}>
                    données suspectes
                  </span>
                ) : (
                  needsCheck(c) && <span className="chip chip-warn">à vérifier</span>
                )}
              </div>
            </button>
          ))}
          {filtered.length > limit && (
            <button className="btn ghost" onClick={() => setLimit(limit + PAGE)}>
              Afficher plus ({filtered.length - limit} restants)
            </button>
          )}
          {filtered.length === 0 && <p className="hint center">Aucun article ne correspond.</p>}
        </div>
      )}

      {editing && (
        <ItemEditor
          readOnly={!canEdit}
          item={editing.item}
          isNew={editing.isNew}
          onSave={save}
          onDelete={async () => {
            const it = editing.item;
            const ok = await ask({
              title: 'Supprimer cet article ?',
              message: `« ${it.description || it.code} » (${it.code}) et ses ${it.variants?.length ?? 1} emballage(s) enregistré(s) seront retirés de la base.`,
              confirmLabel: 'Supprimer',
            });
            if (!ok) return;
            const before = catalog;
            setCatalog(catalog.filter((c) => c.id !== it.id));
            setEditing(null);
            notify('Article supprimé', () => setCatalog(before));
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}
