import React, { useContext, useEffect, useState } from 'react';
import { AppContext, AppContextType } from '../../contexts/AppContext';
import { confirmAction, isDesktop, listLocalRepos, LocalRepo, readLocalCommits } from '../../services/desktop';
import { suggestBranchForRepo } from '../../utils/sources';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const short = (path: string) => path.replace(/^\/Users\/[^/]+\//, '~/');

/**
 * Connects local git repos (~/dev) to branches. For each repo it suggests the branch with a
 * similar name; nothing is connected until you press «Conectar» and confirm.
 */
const GitRepoPicker: React.FC = () => {
  const { connections, projects, saveConnection, patchSourceState, updateProjectBranch } = useContext(AppContext) as AppContextType;
  const [repos, setRepos] = useState<LocalRepo[] | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [otherPath, setOtherPath] = useState('');
  const branches = projects.filter((p) => !p.deletedAt && p.status !== 'completed');

  useEffect(() => {
    if (!isDesktop()) return;
    listLocalRepos()
      .then(setRepos)
      .catch((e) => setError(errorText(e)));
  }, []);

  if (!isDesktop()) return <div className="lt-msg err">Esto funciona en la app de Mac: el navegador no puede mirar tus carpetas.</div>;

  const connectionFor = (path: string) => connections.find((c) => c.kind === 'gitrepo' && c.repoPath === path);
  const branchOf = (connectionId?: string) => (connectionId ? branches.find((p) => p.appId === connectionId) : undefined);
  /** Your pick, else the branch it already waters, else the suggestion by name. */
  const chosen = (repo: LocalRepo) => {
    if (choice[repo.path] !== undefined) return choice[repo.path];
    return branchOf(connectionFor(repo.path)?.id)?.id || suggestBranchForRepo(repo.name, branches)?.id || '';
  };

  const connect = async (repo: LocalRepo) => {
    setMsg('');
    const branch = branches.find((p) => p.id === chosen(repo));
    if (!branch) return setMsg(`Elige la rama de ${repo.name}.`);
    const previous = branch.appId ? connections.find((c) => c.id === branch.appId && c.id !== connectionFor(repo.path)?.id) : undefined;
    const ok = await confirmAction(
      `¿Conectar ${short(repo.path)} con la rama «${branch.title}»? Cada commit que hagas a partir de ahora regará esa rama.` +
        (previous ? ` La rama dejará de estar enlazada con ${previous.name}.` : '')
    );
    if (!ok) return;
    try {
      // Checks now that git can read it, so a problem shows here and not later.
      await readLocalCommits(repo.path, new Date().toISOString());
    } catch (e) {
      return setMsg(`No puedo leer ese repo: ${errorText(e)}`);
    }
    const existing = connectionFor(repo.path);
    const id = saveConnection({ id: existing?.id, kind: 'gitrepo', name: repo.name, openUrl: existing?.openUrl || '', tracking: 'auto', repoPath: repo.path });
    if (!existing) patchSourceState(id, { since: new Date().toISOString(), seenCommits: [] });
    projects.forEach((p) => {
      if (p.id === branch.id && p.appId !== id) updateProjectBranch({ ...p, appId: id });
      if (p.id !== branch.id && p.appId === id) updateProjectBranch({ ...p, appId: undefined });
    });
    setMsg(`${repo.name} riega ahora «${branch.title}».`);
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
      <p className="lt-sub">Cada commit nuevo en el repo riega su rama.</p>
      <p className="lt-note">
        La app de Mac mira cada 15 minutos los commits de tus ramas locales hechos con tu usuario de git. Cada commit es un riego en la hoja más reciente
        de la rama, con su mensaje, y luego puedes añadirle un comentario desde la hoja. Lo anterior a conectarlo no cuenta.
      </p>
      {error && <div className="lt-msg err">{error}</div>}
      {repos === null && !error && <p className="lt-note">Buscando repos en ~/dev…</p>}
      {repos && !repos.length && <p className="lt-note">No hay repos de git en ~/dev. Escribe abajo la carpeta.</p>}
      {repos && repos.length > 0 && (
        <div className="lt-checks">
          {repos.map((repo) => {
            const linked = connectionFor(repo.path);
            const linkedBranch = branchOf(linked?.id);
            const suggested = suggestBranchForRepo(repo.name, branches);
            const value = chosen(repo);
            const unchanged = Boolean(linkedBranch && linkedBranch.id === value);
            return (
              <div key={repo.path} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ flex: 1 }}>
                  {repo.name}
                  <span className="lt-note" style={{ margin: 0, display: 'block' }}>
                    {linkedBranch ? `riega «${linkedBranch.title}»` : suggested && value === suggested.id ? 'rama sugerida por el nombre' : short(repo.path)}
                  </span>
                </span>
                <select
                  className="lt-input"
                  style={{ maxWidth: '45%' }}
                  aria-label={`Rama de ${repo.name}`}
                  value={value}
                  onChange={(e) => setChoice({ ...choice, [repo.path]: e.target.value })}
                >
                  <option value="">Elige la rama…</option>
                  {branches.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
                <button className="lt-btn" disabled={unchanged || !value} onClick={() => connect(repo)}>
                  {linked ? 'Cambiar' : 'Conectar'}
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
