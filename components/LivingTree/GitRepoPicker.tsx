import React, { useContext, useEffect, useState } from 'react';
import { AppContext, AppContextType } from '../../contexts/AppContext';
import { confirmAction, isDesktop, listLocalRepos, LocalRepo, readLocalCommits } from '../../services/desktop';
import { repoWebUrl, suggestBranchForRepo } from '../../utils/sources';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const short = (path: string) => path.replace(/^\/Users\/[^/]+\//, '~/');

/**
 * Connects local git repos (~/dev) to existing leaves: each commit waters that leaf only, and its
 * branch feels it through the leaf. For each repo it suggests the leaf with a similar name;
 * nothing is connected until you press «Conectar» and confirm. Leaves are never created here.
 */
const GitRepoPicker: React.FC = () => {
  const { connections, projects, currentTasks, saveConnection, patchSourceState, updateProjectBranch } = useContext(AppContext) as AppContextType;
  const [repos, setRepos] = useState<LocalRepo[] | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [otherPath, setOtherPath] = useState('');
  const branches = projects.filter((p) => !p.deletedAt && p.status !== 'completed');
  const leaves = currentTasks.filter((t) => !t.deletedAt && branches.some((p) => p.id === t.projectId));

  useEffect(() => {
    if (!isDesktop()) return;
    listLocalRepos()
      .then((found) => {
        // Repos connected from another folder stay in the list.
        const extra = connections
          .filter((c) => c.kind === 'gitrepo' && c.repoPath && !found.some((r) => r.path === c.repoPath))
          .map((c) => ({ name: c.name, path: c.repoPath as string }));
        setRepos([...found, ...extra]);
      })
      .catch((e) => setError(errorText(e)));
    // Read once when the picker opens.
  }, []);

  if (!isDesktop()) return <div className="lt-msg err">Esto funciona en la app de Mac: el navegador no puede mirar tus carpetas.</div>;

  const connectionFor = (path: string) => connections.find((c) => c.kind === 'gitrepo' && c.repoPath === path);
  const leafOf = (taskId?: string) => (taskId ? leaves.find((t) => t.id === taskId) : undefined);
  const branchTitle = (projectId: string) => branches.find((p) => p.id === projectId)?.title || '';
  /** Your pick, else the leaf it already waters, else the suggestion by name. */
  const chosen = (repo: LocalRepo) => {
    if (choice[repo.path] !== undefined) return choice[repo.path];
    return leafOf(connectionFor(repo.path)?.taskId)?.id || suggestBranchForRepo(repo.name, leaves)?.id || '';
  };

  const connect = async (repo: LocalRepo) => {
    setMsg('');
    const leaf = leaves.find((t) => t.id === chosen(repo));
    if (!leaf) return setMsg(`Elige la hoja de ${repo.name}.`);
    const other = connections.find((c) => c.kind === 'gitrepo' && c.taskId === leaf.id && c.repoPath !== repo.path);
    const ok = await confirmAction(
      `¿Conectar ${short(repo.path)} con la hoja «${leaf.title}» (rama ${branchTitle(leaf.projectId)})? ` +
        `Cada commit que hagas a partir de ahora regará solo esa hoja.` +
        (other ? ` ${other.name} también la riega.` : '')
    );
    if (!ok) return;
    let remote = '';
    try {
      // Checks now that git can read it, so a problem shows here and not later.
      remote = (await readLocalCommits(repo.path, new Date().toISOString())).remote;
    } catch (e) {
      return setMsg(`No puedo leer ese repo: ${errorText(e)}`);
    }
    const existing = connectionFor(repo.path);
    const id = saveConnection({
      id: existing?.id,
      kind: 'gitrepo',
      name: repo.name,
      openUrl: repoWebUrl(remote) || existing?.openUrl || '',
      tracking: 'auto',
      repoPath: repo.path,
      taskId: leaf.id,
    });
    if (!existing) patchSourceState(id, { since: new Date().toISOString(), seenCommits: [] });
    else patchSourceState(id, { error: undefined });
    // Repos no longer take a whole branch (the first version did): free it for its own app.
    projects.forEach((p) => p.appId === id && updateProjectBranch({ ...p, appId: undefined }));
    setMsg(`${repo.name} riega ahora la hoja «${leaf.title}».`);
  };

  const addOther = async () => {
    const path = otherPath.trim();
    if (!path) return;
    try {
      await readLocalCommits(path, new Date().toISOString());
    } catch (e) {
      return setMsg(errorText(e));
    }
    const name = path.replace(/\/+$/, '').split('/').pop() || path;
    setRepos((prev) => [...(prev || []).filter((r) => r.path !== path), { name, path }]);
    setOtherPath('');
  };

  return (
    <>
      <p className="lt-sub">Cada commit nuevo en el repo riega su hoja, y la rama lo nota a través de ella.</p>
      <p className="lt-note">
        La app de Mac mira cada 15 minutos los commits de tus ramas locales hechos con tu usuario de git. Cada commit es un riego en la hoja que elijas,
        con su mensaje; luego puedes añadirle un comentario desde la hoja. Lo anterior a conectarlo no cuenta. Solo puedes elegir hojas que ya existan: un
        repo sin hoja no riega nada.
      </p>
      {error && <div className="lt-msg err">{error}</div>}
      {repos === null && !error && <p className="lt-note">Buscando repos en ~/dev…</p>}
      {repos && !repos.length && <p className="lt-note">No hay repos de git en ~/dev. Escribe abajo la carpeta.</p>}
      {!leaves.length && <p className="lt-note">Aún no hay hojas. Crea primero la hoja del proyecto en su rama.</p>}
      {repos && repos.length > 0 && leaves.length > 0 && (
        <div className="lt-checks">
          {repos.map((repo) => {
            const linked = connectionFor(repo.path);
            const linkedLeaf = leafOf(linked?.taskId);
            const suggested = suggestBranchForRepo(repo.name, leaves);
            const value = chosen(repo);
            const unchanged = Boolean(linkedLeaf && linkedLeaf.id === value);
            return (
              <div key={repo.path} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ flex: 1 }}>
                  {repo.name}
                  <span className="lt-note" style={{ margin: 0, display: 'block' }}>
                    {linkedLeaf
                      ? `riega «${linkedLeaf.title}»`
                      : linked
                        ? 'conectado, falta elegir su hoja'
                        : suggested && value === suggested.id
                          ? 'hoja sugerida por el nombre'
                          : short(repo.path)}
                  </span>
                </span>
                <select
                  className="lt-input"
                  style={{ maxWidth: '45%' }}
                  aria-label={`Hoja de ${repo.name}`}
                  value={value}
                  onChange={(e) => setChoice({ ...choice, [repo.path]: e.target.value })}
                >
                  <option value="">Elige la hoja…</option>
                  {branches.map((p) => {
                    const own = leaves.filter((t) => t.projectId === p.id);
                    return own.length ? (
                      <optgroup key={p.id} label={p.title}>
                        {own.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.title}
                          </option>
                        ))}
                      </optgroup>
                    ) : null;
                  })}
                </select>
                <button className="lt-btn" disabled={unchanged || !value} onClick={() => connect(repo)}>
                  {linkedLeaf ? 'Cambiar' : 'Conectar'}
                </button>
              </div>
            );
          })}
        </div>
      )}
      <label className="lt-field">
        Otra carpeta
        <span style={{ display: 'flex', gap: 8 }}>
          <input value={otherPath} placeholder="~/otra-carpeta/mi-repo" onChange={(e) => setOtherPath(e.target.value)} />
          <button className="lt-btn" disabled={!otherPath.trim()} onClick={addOther}>
            Añadir
          </button>
        </span>
      </label>
      {msg && <p className="lt-note">{msg}</p>}
    </>
  );
};

export default GitRepoPicker;
