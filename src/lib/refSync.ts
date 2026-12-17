import { loadCloud, pullRef, pullRefMeta, pushRef } from './cloud';
import { currentPayload, loadRefLocal, packRef, refMeta, setRef, unpackRef } from './sapRef';

/** au démarrage : référentiel local, puis version plus récente de l'espace partagé s'il y en a une */
export async function syncRefOnStart(): Promise<void> {
  await loadRefLocal();
  const cloud = loadCloud();
  if (!cloud) return;
  try {
    const remote = await pullRefMeta(cloud.code);
    const local = refMeta();
    if (!remote) return;
    if (local && local.updatedAt >= remote.updatedAt) return;
    const data = await pullRef(cloud.code);
    if (data) await setRef(await unpackRef(data));
  } catch {
    /* hors ligne : le référentiel local suffit */
  }
}

/** envoie le référentiel courant (ou sa suppression) à l'espace partagé */
export async function publishRef(): Promise<'ok' | 'local' | 'error'> {
  const cloud = loadCloud();
  if (!cloud) return 'local';
  try {
    const p = currentPayload();
    await pushRef(cloud.code, p ? await packRef(p) : null, p?.meta);
    return 'ok';
  } catch {
    return 'error';
  }
}
