import { useCallback, useContext, useEffect, useRef } from 'react';
import { AppContext, AppContextType } from '../../contexts/AppContext';
import type { AppConnection } from '../../types';
import { fetchYoutubeFeed, isDesktop, readLocalCommits } from '../../services/desktop';
import { readWritersLens } from '../../services/writersLens';
import { commitUrl, describeWritersLensEdit, diffWritersLens, newCommits, newVideos, parseGitLog, parseYoutubeFeed, WritersLensEdit } from '../../utils/sources';
import { norm } from '../../utils/activityLink';

/** A Writer's Lens project whose branch is not known yet: ask once ("¿Estabas con…?"). */
export interface SourceQuestion {
  connectionId: string;
  edit: WritersLensEdit;
}

const EVERY_MS = 15 * 60 * 1000;
const ON_FOCUS_AFTER_MS = 5 * 60 * 1000;
export const WRITERS_LENS_APP = 'Writer’s Lens';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Checks the automatic sources (Mac app): every 15 minutes, on start and when coming
 * back to the window. YouTube videos become fruits; Writer's Lens edits and commits in
 * local repos water a leaf.
 */
export const useAutoSources = ({ onToast, onAsk }: { onToast: (text: string) => void; onAsk: (question: SourceQuestion) => void }) => {
  const ctx = useContext(AppContext) as AppContextType;
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const handlers = useRef({ onToast, onAsk });
  handlers.current = { onToast, onAsk };
  const running = useRef(false);
  const lastRun = useRef(0);
  const asked = useRef(new Set<string>());

  const branchFor = (connection: AppConnection) =>
    ctxRef.current.projects.find((p) => p.appId === connection.id && !p.deletedAt && p.status !== 'completed');

  const checkYoutube = async (connection: AppConnection) => {
    const { patchSourceState, sproutFruit, achievements } = ctxRef.current;
    if (!connection.channelId) throw new Error('Falta el ID del canal.');
    const videos = parseYoutubeFeed(await fetchYoutubeFeed(connection.channelId));
    const fresh = newVideos(videos, connection.sourceState?.seenVideos);
    const branch = branchFor(connection);
    if (fresh.length && !branch) throw new Error('Marca en qué rama va el canal para recoger sus vídeos como frutos.');
    fresh.forEach((video) => {
      const already = achievements.some((a) => !a.deletedAt && a.link && a.link.includes(video.videoId));
      if (!already && branch) sproutFruit(branch.id, { title: video.title, harvested: true, link: video.url });
    });
    if (fresh.length && branch) {
      handlers.current.onToast(
        fresh.length === 1 ? `Nuevo fruto en ${branch.title}: «${fresh[0].title}».` : `${fresh.length} vídeos nuevos recogidos como frutos en ${branch.title}.`
      );
    }
    const seen = [...new Set([...(connection.sourceState?.seenVideos || []), ...fresh.map((v) => v.videoId)])].slice(-500);
    patchSourceState(connection.id, { seenVideos: seen, checkedAt: new Date().toISOString(), error: undefined });
  };

  const checkWritersLens = async (connection: AppConnection) => {
    const { patchSourceState, recordExternalActivity, projects, currentTasks } = ctxRef.current;
    const rows = await readWritersLens();
    const { snapshot, edits } = diffWritersLens(connection.sourceState?.sections, rows);
    patchSourceState(connection.id, { sections: snapshot, checkedAt: new Date().toISOString(), error: undefined });
    const map = { ...(connection.sourceState?.projectBranch || {}) };
    let moved = false;
    const hasLeaf = (branchId: string, title: string) =>
      currentTasks.some((t) => t.projectId === branchId && !t.deletedAt && norm(t.title) === norm(title));
    edits.forEach((edit) => {
      let branchId = map[edit.projectId];
      if (branchId === '') return; // "not a project": never water
      // The leaf grew into a branch of its own (a twig turned into a branch): follow it there.
      if (branchId && !hasLeaf(branchId, edit.projectName)) {
        const grown = projects.find((p) => p.grownFrom === branchId && !p.deletedAt && hasLeaf(p.id, edit.projectName));
        if (grown) {
          branchId = grown.id;
          map[edit.projectId] = grown.id;
          moved = true;
        }
      }
      const branch = branchId ? projects.find((p) => p.id === branchId && !p.deletedAt) : undefined;
      if (!branch) {
        const key = `${connection.id}:${edit.projectId}`;
        if (asked.current.has(key)) return;
        asked.current.add(key);
        handlers.current.onAsk({ connectionId: connection.id, edit });
        return;
      }
      const result = recordExternalActivity({ branch: branch.id, task: edit.projectName, app: WRITERS_LENS_APP, note: describeWritersLensEdit(edit) });
      if (result.ok) handlers.current.onToast(`Writer’s Lens regó «${edit.projectName}» en ${branch.title}.`);
    });
    if (moved) patchSourceState(connection.id, { projectBranch: map });
  };

  // One watering per commit, on the repo's own leaf only: its branch feels it through that leaf.
  // Only commits made after connecting count.
  const checkGitRepo = async (connection: AppConnection) => {
    const { patchSourceState, recordExternalActivity, currentTasks, projects } = ctxRef.current;
    if (!connection.repoPath) throw new Error('Falta la carpeta del repo.');
    if (!connection.taskId) throw new Error('Elige la hoja que riega este repo (Editar).');
    const leaf = currentTasks.find((t) => t.id === connection.taskId && !t.deletedAt);
    if (!leaf) throw new Error('Su hoja ya no está: elige otra (Editar).');
    const since = connection.sourceState?.since || connection.createdAt;
    const { log, remote } = await readLocalCommits(connection.repoPath, since);
    const fresh = newCommits(parseGitLog(log), connection.sourceState?.seenCommits);
    const branch = projects.find((p) => p.id === leaf.projectId && !p.deletedAt);
    if (!branch) throw new Error('La rama de su hoja ya no está: elige otra hoja (Editar).');
    const watered: string[] = [];
    fresh.forEach((commit) => {
      const result = recordExternalActivity({
        branch: branch.id,
        task: leaf.id,
        app: connection.name,
        note: commit.subject,
        url: commitUrl(remote, commit.hash),
        at: commit.at,
      });
      if (result.ok) watered.push(commit.hash);
    });
    if (watered.length) {
      handlers.current.onToast(
        watered.length === 1 ? `${connection.name} regó «${leaf.title}»: «${fresh[0].subject}».` : `${watered.length} commits de ${connection.name} regaron «${leaf.title}».`
      );
    }
    const seen = [...new Set([...(connection.sourceState?.seenCommits || []), ...watered])].slice(-500);
    patchSourceState(connection.id, { seenCommits: seen, since, checkedAt: new Date().toISOString(), error: undefined });
  };

  const runNow = useCallback(async () => {
    if (!isDesktop() || running.current) return;
    running.current = true;
    lastRun.current = Date.now();
    try {
      const sources = ctxRef.current.connections.filter((c) => c.tracking === 'auto' && ['youtube', 'writerslens', 'gitrepo'].includes(c.kind));
      for (const connection of sources) {
        try {
          if (connection.kind === 'youtube') await checkYoutube(connection);
          else if (connection.kind === 'gitrepo') await checkGitRepo(connection);
          else await checkWritersLens(connection);
        } catch (error) {
          ctxRef.current.patchSourceState(connection.id, { error: errorText(error), checkedAt: new Date().toISOString() });
        }
      }
    } finally {
      running.current = false;
    }
  }, []);

  useEffect(() => {
    if (!isDesktop()) return undefined;
    const first = window.setTimeout(runNow, 4000);
    const timer = window.setInterval(runNow, EVERY_MS);
    const onFocus = () => Date.now() - lastRun.current > ON_FOCUS_AFTER_MS && runNow();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [runNow]);

  return { runNow };
};
