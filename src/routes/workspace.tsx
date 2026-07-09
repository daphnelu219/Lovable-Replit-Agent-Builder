import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  listRepos,
  listCommits,
  getCommitDiff,
  applyChange,
  checkWriteAccess,
  type RepoDTO,
  type CommitDTO,
  type FileDiffDTO,
  type WriteAccessDTO,
} from "@/lib/github.functions";

export const Route = createFileRoute("/workspace")({
  head: () => ({
    meta: [
      { title: "Workspace — Bridge" },
      {
        name: "description",
        content:
          "Connect your real Lovable and Replit GitHub repos. Bridge watches for new commits, detects the diff, summarizes the feature, and ports it to the other platform.",
      },
    ],
  }),
  component: Workspace,
});

// ---------- Types ----------

type Platform = "lovable" | "replit";

type ProcessedCommit = {
  id: string;
  sha: string;
  platform: Platform;
  message: string;
  author: string;
  url: string;
  detectedAt: number;
  diff: FileDiffDTO;
  status:
    | "detecting"
    | "summarizing"
    | "translating"
    | "proposed"
    | "applying"
    | "applied"
    | "failed";
  featureSummary?: string;
  translated?: {
    filePath: string;
    startLine: number;
    before: string;
    after: string;
    notes: string;
  };
  appliedCommit?: { sha: string; url: string };
  error?: string;
};

type Connection = {
  lovableRepo: RepoDTO | null;
  replitRepo: RepoDTO | null;
  connected: boolean;
  autoSync: boolean;
};

type LogEntry = { id: string; ts: number; message: string; platform?: Platform };

type State = {
  connection: Connection;
  commits: ProcessedCommit[];
  log: LogEntry[];
  writeAccess: { lovable: WriteAccessDTO | null; replit: WriteAccessDTO | null };
  seenShas: { lovable: string[]; replit: string[] };
  // Source-side logical changes Bridge has already proposed. This prevents
  // duplicate proposals when a platform emits a new commit SHA for the same diff.
  processedFingerprints: { lovable: string[]; replit: string[] };
  // SHAs Bridge itself produced on the target repo. When these later appear
  // in the poll feed we ignore them so we never propose a change back to the
  // originating platform (loop prevention).
  bridgeShas: { lovable: string[]; replit: string[] };
  // Target-side logical changes Bridge generated or reserved as Bridge output.
  // This catches mirrored saves even if their SHA/message differs.
  bridgeFingerprints: { lovable: string[]; replit: string[] };
};

const STORAGE_KEY = "bridge_workspace_v5";
const BRIDGE_COMMIT_TAG = "[bridge-sync]";

const DEFAULT_STATE: State = {
  connection: { lovableRepo: null, replitRepo: null, connected: false, autoSync: true },
  commits: [],
  log: [],
  writeAccess: { lovable: null, replit: null },
  seenShas: { lovable: [], replit: [] },
  processedFingerprints: { lovable: [], replit: [] },
  bridgeShas: { lovable: [], replit: [] },
  bridgeFingerprints: { lovable: [], replit: [] },
};

// ---------- Storage ----------

function loadState(): State {
  if (typeof window === "undefined") return DEFAULT_STATE;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_STATE;
    return normalizeState(JSON.parse(raw));
  } catch {
    return DEFAULT_STATE;
  }
}

function normalizeState(value: Partial<State>): State {
  return {
    ...DEFAULT_STATE,
    ...value,
    connection: { ...DEFAULT_STATE.connection, ...value.connection },
    writeAccess: { ...DEFAULT_STATE.writeAccess, ...value.writeAccess },
    seenShas: { ...DEFAULT_STATE.seenShas, ...value.seenShas },
    processedFingerprints: {
      ...DEFAULT_STATE.processedFingerprints,
      ...value.processedFingerprints,
    },
    bridgeShas: { ...DEFAULT_STATE.bridgeShas, ...value.bridgeShas },
    bridgeFingerprints: {
      ...DEFAULT_STATE.bridgeFingerprints,
      ...value.bridgeFingerprints,
    },
  };
}

function saveState(s: State) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {}
}

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

function compactForFingerprint(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function changeFingerprint(platform: Platform, filePath: string, before: string, after: string) {
  return [
    platform,
    filePath,
    compactForFingerprint(before),
    compactForFingerprint(after),
  ].join("::");
}

function diffFingerprint(platform: Platform, diff: FileDiffDTO) {
  return changeFingerprint(platform, diff.filePath, diff.before, diff.after);
}

function contentFingerprint(platform: Platform, filePath: string, after: string) {
  return [platform, filePath, compactForFingerprint(after)].join("::after::");
}

function diffContentFingerprint(platform: Platform, diff: FileDiffDTO) {
  return contentFingerprint(platform, diff.filePath, diff.after);
}

// ---------- Agent (translation + summarization) ----------

type Rule = [RegExp, string | ((substring: string, ...args: string[]) => string)];

const WEB_TO_RN: Rule[] = [
  [/<div(\s|>|\/)/g, "<View$1"],
  [/<\/div>/g, "</View>"],
  [/<span(\s|>|\/)/g, "<Text$1"],
  [/<\/span>/g, "</Text>"],
  [/<p(\s|>|\/)/g, "<Text$1"],
  [/<\/p>/g, "</Text>"],
  [/<h[1-6](\s|>|\/)/g, "<Text$1"],
  [/<\/h[1-6]>/g, "</Text>"],
  [/<button(\s|>|\/)/g, "<Pressable$1"],
  [/<\/button>/g, "</Pressable>"],
  [/<img(\s|\/>)/g, "<Image$1"],
  [/<a(\s|>|\/)/g, "<Pressable$1"],
  [/<\/a>/g, "</Pressable>"],
  [/onClick=/g, "onPress="],
  [
    /className="([^"]*)"/g,
    (_m: string, cls: string) =>
      `style={styles.${(cls.split(/\s+/)[0] || "root").replace(/-/g, "_")}}`,
  ],
];

const RN_TO_WEB: Rule[] = [
  [/<View(\s|>|\/)/g, "<div$1"],
  [/<\/View>/g, "</div>"],
  [/<Text(\s|>|\/)/g, "<span$1"],
  [/<\/Text>/g, "</span>"],
  [/<Pressable(\s|>|\/)/g, "<button$1"],
  [/<\/Pressable>/g, "</button>"],
  [/<TouchableOpacity(\s|>|\/)/g, "<button$1"],
  [/<\/TouchableOpacity>/g, "</button>"],
  [/<Image\s+source=\{\{\s*uri:\s*([^}]+)\}\}([^/]*)\/>/g, "<img src={$1}$2/>"],
  [/<Image(\s|\/>)/g, "<img$1"],
  [/onPress=/g, "onClick="],
  [/style=\{styles\.([a-zA-Z0-9_]+)\}/g, 'className="$1"'],
];

function applyRules(code: string, rules: Rule[]): string {
  let out = code;
  for (const [pattern, replacement] of rules) {
    out =
      typeof replacement === "string"
        ? out.replace(pattern, replacement)
        : out.replace(pattern, replacement);
  }
  return out;
}

function translatePath(path: string, from: Platform): string {
  if (from === "lovable") {
    if (path.startsWith("src/routes/")) {
      return path.replace("src/routes/", "app/").replace(/\./g, "/").replace(/\/tsx$/, ".tsx");
    }
    return path.replace(/^src\//, "");
  }
  if (path.startsWith("app/")) {
    return "src/routes/" + path.replace(/^app\//, "").replace(/\//g, ".");
  }
  if (!path.startsWith("src/")) return `src/${path}`;
  return path;
}

function summarizeFeature(diff: FileDiffDTO, commitMessage: string): string {
  const added = diff.after.length - diff.before.length;
  const kind = diff.before.trim() === "" ? "adds a new" : added > 0 ? "extends" : "refactors";
  const target = /button|Pressable|onPress|onClick/.test(diff.after)
    ? "an interactive action"
    : /Image|<img/.test(diff.after)
    ? "media/imagery"
    : /badge|Badge/.test(diff.after)
    ? "a visual indicator"
    : "UI content";
  return `“${commitMessage}” ${kind} ${target} in ${diff.filePath}. Bridge will mirror it on the other platform.`;
}

function planTranslation(c: ProcessedCommit): ProcessedCommit["translated"] {
  const rules = c.platform === "lovable" ? WEB_TO_RN : RN_TO_WEB;
  const targetPath = translatePath(c.diff.filePath, c.platform);
  const before = applyRules(c.diff.before, rules);
  const after = applyRules(c.diff.after, rules);
  const notes =
    c.platform === "lovable"
      ? "Mapped web JSX to React Native primitives (View/Text/Pressable/Image), onClick→onPress, className→StyleSheet."
      : "Mapped React Native primitives to web JSX (div/span/button/img), onPress→onClick, StyleSheet→className.";
  return { filePath: targetPath, startLine: c.diff.startLine, before, after, notes };
}

// ---------- Component ----------

function Workspace() {
  const [state, setState] = useState<State>(DEFAULT_STATE);
  const stateRef = useRef<State>(DEFAULT_STATE);
  const [hydrated, setHydrated] = useState(false);
  const listReposFn = useServerFn(listRepos);
  const listCommitsFn = useServerFn(listCommits);
  const getDiffFn = useServerFn(getCommitDiff);
  const checkWriteAccessFn = useServerFn(checkWriteAccess);

  useEffect(() => {
    const loaded = loadState();
    stateRef.current = loaded;
    setState(loaded);
    setHydrated(true);
  }, []);

  useEffect(() => {
    stateRef.current = state;
    if (hydrated) saveState(state);
  }, [state, hydrated]);

  const update = (fn: (s: State) => State) => {
    const next = fn(stateRef.current);
    stateRef.current = next;
    setState(next);
  };

  function log(message: string, platform?: Platform) {
    update((s) => ({
      ...s,
      log: [{ id: uid(), ts: Date.now(), message, platform }, ...s.log].slice(0, 100),
    }));
  }

  function pickRepo(platform: Platform, repo: RepoDTO | null) {
    update((s) => ({
      ...s,
      connection: {
        ...s.connection,
        [platform === "lovable" ? "lovableRepo" : "replitRepo"]: repo,
      },
      writeAccess: { ...s.writeAccess, [platform]: null },
    }));
  }

  async function connect() {
    const current = stateRef.current;
    if (!current.connection.lovableRepo || !current.connection.replitRepo) return;
    // Seed baseline: record existing top commits so we only react to NEW pushes.
    log("Priming baseline from GitHub…");
    const [lv, rp, lvAccess, rpAccess] = await Promise.all([
      listCommitsFn({
        data: {
          fullName: current.connection.lovableRepo.fullName,
          branch: current.connection.lovableRepo.defaultBranch,
        },
      }).catch(() => [] as CommitDTO[]),
      listCommitsFn({
        data: {
          fullName: current.connection.replitRepo.fullName,
          branch: current.connection.replitRepo.defaultBranch,
        },
      }).catch(() => [] as CommitDTO[]),
      checkWriteAccessFn({ data: { fullName: current.connection.lovableRepo.fullName } }),
      checkWriteAccessFn({ data: { fullName: current.connection.replitRepo.fullName } }),
    ]);
    update((s) => ({
      ...s,
      connection: { ...s.connection, connected: true },
      writeAccess: { lovable: lvAccess, replit: rpAccess },
      seenShas: {
        lovable: lv.map((c) => c.sha),
        replit: rp.map((c) => c.sha),
      },
    }));
    if (!lvAccess.canWrite) log(lvAccess.message, "lovable");
    if (!rpAccess.canWrite) log(rpAccess.message, "replit");
    log(
      `Bridge watching ${current.connection.lovableRepo.fullName} (Lovable) and ${current.connection.replitRepo.fullName} (Replit).`
    );
  }

  function disconnect() {
    update((s) => ({ ...s, connection: { ...s.connection, connected: false } }));
    log("Bridge disconnected.");
  }

  async function processCommit(platform: Platform, repo: RepoDTO, commit: CommitDTO) {
    const c: ProcessedCommit = {
      id: uid(),
      sha: commit.sha,
      platform,
      message: commit.message,
      author: commit.author,
      url: commit.url,
      detectedAt: Date.now(),
      diff: { filePath: "", startLine: 1, before: "", after: "", patch: "" },
      status: "detecting",
    };
    update((s) => ({ ...s, commits: [c, ...s.commits] }));
    log(`Detected commit ${commit.sha} on ${platform} — "${commit.message}"`, platform);

    try {
      const diff = await getDiffFn({ data: { fullName: repo.fullName, sha: commit.sha } });
      if (!diff) {
        update((s) => ({
          ...s,
          commits: s.commits.map((x) =>
            x.id === c.id ? { ...x, status: "proposed", diff: c.diff } : x
          ),
        }));
        log(`Commit ${commit.sha} has no source-file changes to translate.`);
        return;
      }
      const sourceFingerprint = diffFingerprint(platform, diff);
      const sourceContentFingerprint = diffContentFingerprint(platform, diff);
      const targetPlatform: Platform = platform === "lovable" ? "replit" : "lovable";
      const current = stateRef.current;
      if (
        current.bridgeFingerprints[platform].includes(sourceFingerprint) ||
        current.bridgeFingerprints[platform].includes(sourceContentFingerprint)
      ) {
        update((s) => ({
          ...s,
          commits: s.commits.filter((x) => x.id !== c.id),
          seenShas: {
            ...s.seenShas,
            [platform]: [commit.sha, ...s.seenShas[platform]].slice(0, 200),
          },
        }));
        log(
          `Ignoring mirrored Bridge patch ${commit.sha} on ${platform}; it was already generated for this side.`,
          platform
        );
        return;
      }
      if (
        current.processedFingerprints[platform].includes(sourceFingerprint) ||
        current.processedFingerprints[platform].includes(sourceContentFingerprint)
      ) {
        update((s) => ({
          ...s,
          commits: s.commits.filter((x) => x.id !== c.id),
          seenShas: {
            ...s.seenShas,
            [platform]: [commit.sha, ...s.seenShas[platform]].slice(0, 200),
          },
        }));
        log(`Ignoring duplicate ${platform} patch ${commit.sha}; it was already proposed once.`, platform);
        return;
      }
      update((s) => ({
        ...s,
        commits: s.commits.map((x) => (x.id === c.id ? { ...x, diff, status: "summarizing" } : x)),
      }));
      const summary = summarizeFeature(diff, commit.message);
      log(`Feature: ${summary}`);

      update((s) => ({
        ...s,
        commits: s.commits.map((x) =>
          x.id === c.id ? { ...x, featureSummary: summary, status: "translating" } : x
        ),
      }));
      const withDiff: ProcessedCommit = { ...c, diff };
      const translated = planTranslation(withDiff);
      if (!translated) return;
      const targetFingerprint = changeFingerprint(
        targetPlatform,
        translated.filePath,
        translated.before,
        translated.after
      );
      const targetContentFingerprint = contentFingerprint(
        targetPlatform,
        translated.filePath,
        translated.after
      );
      update((s) => ({
        ...s,
        commits: s.commits.map((x) =>
          x.id === c.id ? { ...x, translated, status: "proposed" } : x
        ),
        processedFingerprints: {
          ...s.processedFingerprints,
          [platform]: [sourceFingerprint, sourceContentFingerprint, ...s.processedFingerprints[platform]].slice(0, 200),
        },
        bridgeFingerprints: {
          ...s.bridgeFingerprints,
          [targetPlatform]: [targetFingerprint, targetContentFingerprint, ...s.bridgeFingerprints[targetPlatform]].slice(0, 200),
        },
      }));
      log(
        `Proposed ${platform === "lovable" ? "Replit" : "Lovable"} change: ${translated.filePath}:${translated.startLine}`
      );
    } catch (err) {
      log(`Failed to translate ${commit.sha}: ${(err as Error).message}`);
    }
  }

  async function pollOnce() {
    const { lovableRepo, replitRepo } = stateRef.current.connection;
    if (!lovableRepo || !replitRepo) return;
    try {
      const [lv, rp] = await Promise.all([
        listCommitsFn({
          data: { fullName: lovableRepo.fullName, branch: lovableRepo.defaultBranch },
        }),
        listCommitsFn({
          data: { fullName: replitRepo.fullName, branch: replitRepo.defaultBranch },
        }),
      ]);
      const current = stateRef.current;
      const isBridge = (c: CommitDTO, side: Platform) =>
        current.bridgeShas[side].includes(c.sha) ||
        c.message.includes(BRIDGE_COMMIT_TAG) ||
        c.message.startsWith("Bridge:");
      const skippedLv = lv.filter((c) => !current.seenShas.lovable.includes(c.sha) && isBridge(c, "lovable"));
      const skippedRp = rp.filter((c) => !current.seenShas.replit.includes(c.sha) && isBridge(c, "replit"));
      const newLv = lv.filter((c) => !current.seenShas.lovable.includes(c.sha) && !isBridge(c, "lovable")).reverse();
      const newRp = rp.filter((c) => !current.seenShas.replit.includes(c.sha) && !isBridge(c, "replit")).reverse();
      for (const c of skippedLv) log(`Ignoring Bridge-generated commit ${c.sha} on Lovable (loop guard).`, "lovable");
      for (const c of skippedRp) log(`Ignoring Bridge-generated commit ${c.sha} on Replit (loop guard).`, "replit");
      if (newLv.length === 0 && newRp.length === 0) {
        if (skippedLv.length || skippedRp.length) {
          update((s) => ({
            ...s,
            seenShas: { lovable: lv.map((c) => c.sha), replit: rp.map((c) => c.sha) },
          }));
        }
        return;
      }

      update((s) => ({
        ...s,
        seenShas: {
          lovable: lv.map((c) => c.sha),
          replit: rp.map((c) => c.sha),
        },
      }));
      for (const c of newLv) await processCommit("lovable", lovableRepo, c);
      for (const c of newRp) await processCommit("replit", replitRepo, c);
    } catch (err) {
      log(`Poll failed: ${(err as Error).message}`);
    }
  }

  // Auto-poll every 20 seconds when connected and auto-sync is on.
  const pollRef = useRef<(() => void) | null>(null);
  pollRef.current = pollOnce;
  useEffect(() => {
    if (!state.connection.connected || !state.connection.autoSync) return;
    const t = setInterval(() => pollRef.current?.(), 20000);
    return () => clearInterval(t);
  }, [state.connection.connected, state.connection.autoSync]);

  function toggleAutoSync() {
    update((s) => ({ ...s, connection: { ...s.connection, autoSync: !s.connection.autoSync } }));
  }

  const applyChangeFn = useServerFn(applyChange);

  async function acceptChange(id: string) {
    const current = stateRef.current;
    const c = current.commits.find((x) => x.id === id);
    if (!c || !c.translated) return;
    const translated = c.translated;
    const targetRepo =
      c.platform === "lovable" ? current.connection.replitRepo : current.connection.lovableRepo;
    if (!targetRepo) return;
    const targetSide: Platform = c.platform === "lovable" ? "replit" : "lovable";
    const targetAccess = current.writeAccess[targetSide];
    if (targetAccess && !targetAccess.canWrite) {
      update((s) => ({
        ...s,
        commits: s.commits.map((x) =>
          x.id === id ? { ...x, status: "failed", error: targetAccess.message } : x
        ),
      }));
      log(`Apply blocked for ${c.sha}: ${targetAccess.message}`, targetSide);
      return;
    }

    update((s) => ({
      ...s,
      commits: s.commits.map((x) =>
        x.id === id ? { ...x, status: "applying", error: undefined } : x
      ),
    }));
    log(`Applying change to ${targetRepo.fullName}:${translated.filePath}…`);
    try {
      const beforeLineCount = translated.before ? translated.before.split("\n").length : 0;
      const result = await applyChangeFn({
        data: {
          fullName: targetRepo.fullName,
          branch: targetRepo.defaultBranch,
          filePath: translated.filePath,
          startLine: translated.startLine,
          beforeLineCount,
          after: translated.after,
          commitMessage: `Bridge: ${c.message} ${BRIDGE_COMMIT_TAG}\n\nMirrored from ${c.platform === "lovable" ? "Lovable" : "Replit"} commit ${c.sha}. Do not re-propose.`,
        },
      });
      if (!result.ok) {
        update((s) => ({
          ...s,
          commits: s.commits.map((x) =>
            x.id === id ? { ...x, status: "failed", error: result.error } : x
          ),
        }));
        log(`Apply failed for ${c.sha}: ${result.error}`);
        return;
      }
      update((s) => ({
        ...s,
        commits: s.commits.map((x) =>
          x.id === id
            ? {
                ...x,
                status: "applied",
                appliedCommit: { sha: result.commitSha, url: result.commitUrl },
              }
            : x
        ),
        // Tag the generated commit so the next poll skips it instead of
        // treating it as a new source event on the target platform.
        bridgeShas: {
          ...s.bridgeShas,
          [targetSide]: [result.commitSha, ...s.bridgeShas[targetSide]].slice(0, 200),
        },
        bridgeFingerprints: {
          ...s.bridgeFingerprints,
          [targetSide]: [
            changeFingerprint(
              targetSide,
              translated.filePath,
              translated.before,
              translated.after
            ),
            contentFingerprint(targetSide, translated.filePath, translated.after),
            ...s.bridgeFingerprints[targetSide],
          ].slice(0, 200),
        },
        // Also pre-seed seenShas so a fast poll after apply doesn't race.
        seenShas: {
          ...s.seenShas,
          [targetSide]: [result.commitSha, ...s.seenShas[targetSide]].slice(0, 200),
        },
      }));
      log(`Committed ${result.commitSha} to ${targetRepo.fullName} (${result.filePath}). Tagged as Bridge-generated — will not loop back.`);
    } catch (err) {
      const message = (err as Error).message;
      update((s) => ({
        ...s,
        commits: s.commits.map((x) =>
          x.id === id ? { ...x, status: "failed", error: message } : x
        ),
      }));
      log(`Apply failed for ${c.sha}: ${message}`);
    }
  }

  async function acceptAll() {
    const pending = state.commits.filter((c) => c.status === "proposed" && c.translated);
    for (const c of pending) {
      // Sequential to avoid racing GitHub SHA updates on the same file.
      await acceptChange(c.id);
    }
  }

  function clearFeed() {
    update((s) => ({ ...s, commits: [] }));
  }

  const connected = state.connection.connected;

  return (
    <main className="min-h-screen bg-background text-foreground">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
          <Link to="/" className="flex items-center gap-2">
            <div className="grid h-8 w-8 place-items-center rounded-md bg-foreground text-background text-sm font-bold">
              B
            </div>
            <span className="font-semibold tracking-tight">Bridge</span>
            <span className="ml-2 rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground">
              Workspace
            </span>
          </Link>
          <div className="flex items-center gap-3 text-sm">
            <StatusDot ok={connected} />
            <span className="text-muted-foreground">
              {connected ? "Watching GitHub" : "Not connected"}
            </span>
            {connected && (
              <>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" checked={state.connection.autoSync} onChange={toggleAutoSync} />
                  Auto-poll
                </label>
                <button
                  onClick={() => pollOnce()}
                  className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted"
                >
                  Check now
                </button>
                <button
                  onClick={disconnect}
                  className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted"
                >
                  Disconnect
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-6 py-8">
        {!connected ? (
          <RepoSelector
            state={state}
            listReposFn={listReposFn as unknown as () => Promise<RepoDTO[]>}
            onPickRepo={pickRepo}
            onConnect={connect}
          />
        ) : (
          <ConnectedView
            state={state}
            onAccept={acceptChange}
            onAcceptAll={acceptAll}
            onClear={clearFeed}
            onPoll={pollOnce}
          />
        )}
      </div>
    </main>
  );
}

// ---------- Repo selector (real GitHub repos) ----------

function RepoSelector({
  state,
  listReposFn,
  onPickRepo,
  onConnect,
}: {
  state: State;
  listReposFn: () => Promise<RepoDTO[]>;
  onPickRepo: (p: Platform, r: RepoDTO | null) => void;
  onConnect: () => void;
}) {
  const [repos, setRepos] = useState<RepoDTO[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  useEffect(() => {
    let alive = true;
    setLoading(true);
    listReposFn()
      .then((r) => {
        if (alive) setRepos(r);
      })
      .catch((e) => alive && setError((e as Error).message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [listReposFn]);

  const filtered = useMemo(() => {
    if (!repos) return [];
    const q = query.trim().toLowerCase();
    return q ? repos.filter((r) => r.fullName.toLowerCase().includes(q)) : repos;
  }, [repos, query]);

  const ready = state.connection.lovableRepo && state.connection.replitRepo;

  return (
    <div className="mx-auto max-w-4xl">
      <h1 className="text-2xl font-semibold tracking-tight">Connect your repositories</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        Both Lovable and Replit sync to GitHub. Pick the web repo and the mobile
        repo Bridge should watch. New commits on either side will be detected,
        summarized, and translated for the other platform.
      </p>

      <div className="mt-6 rounded-xl border border-border bg-background p-5">
        <div className="mb-3 flex items-center justify-between gap-3">
          <div>
            <div className="text-sm font-medium">GitHub repositories</div>
            <div className="text-xs text-muted-foreground">
              {loading
                ? "Loading from GitHub…"
                : repos
                ? `${repos.length} accessible repos`
                : ""}
            </div>
          </div>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter…"
            className="w-56 rounded-md border border-border bg-background px-3 py-1.5 text-sm outline-none focus:border-foreground"
          />
        </div>

        {error && (
          <div className="mb-3 rounded-md border border-destructive bg-destructive/10 p-3 text-xs text-destructive">
            {error}
          </div>
        )}

        <div className="max-h-96 overflow-auto rounded-md border border-border">
          {loading && !repos ? (
            <div className="p-6 text-center text-sm text-muted-foreground">Loading…</div>
          ) : filtered.length === 0 ? (
            <div className="p-6 text-center text-sm text-muted-foreground">No repos.</div>
          ) : (
            <ul className="divide-y divide-border">
              {filtered.map((r) => {
                const isLv = state.connection.lovableRepo?.id === r.id;
                const isRp = state.connection.replitRepo?.id === r.id;
                return (
                  <li key={r.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">{r.fullName}</div>
                      <div className="text-xs text-muted-foreground">
                        <span className="font-mono">{r.defaultBranch}</span>
                        {r.private && " · private"} · updated{" "}
                        {new Date(r.updatedAt).toLocaleDateString()}
                        {" · "}
                        <span className={r.canWrite ? "text-emerald-700" : "text-amber-700"}>
                          {r.canWrite ? "write access" : `${r.permission} access`}
                        </span>
                      </div>
                    </div>
                    <div className="flex shrink-0 gap-1.5">
                      <button
                        onClick={() => onPickRepo("lovable", isLv ? null : r)}
                        className={`rounded-md border px-2.5 py-1 text-xs ${
                          isLv
                            ? "border-pink-500 bg-pink-50 text-pink-900"
                            : "border-border hover:bg-muted"
                        }`}
                      >
                        {isLv ? "✓ Lovable" : "Set as Lovable"}
                      </button>
                      <button
                        onClick={() => onPickRepo("replit", isRp ? null : r)}
                        className={`rounded-md border px-2.5 py-1 text-xs ${
                          isRp
                            ? "border-orange-500 bg-orange-50 text-orange-900"
                            : "border-border hover:bg-muted"
                        }`}
                      >
                        {isRp ? "✓ Replit" : "Set as Replit"}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="mt-4 grid gap-3 text-xs md:grid-cols-2">
          <SelectedRepoRow label="Lovable · web" dot="bg-pink-500" repo={state.connection.lovableRepo} />
          <SelectedRepoRow label="Replit · mobile" dot="bg-orange-500" repo={state.connection.replitRepo} />
        </div>
      </div>

      <button
        disabled={!ready}
        onClick={onConnect}
        className="mt-4 w-full rounded-md bg-foreground px-4 py-3 text-sm font-medium text-background hover:opacity-90 disabled:opacity-40"
      >
        {ready ? "Start watching for commits" : "Pick a repo for both platforms"}
      </button>
    </div>
  );
}

function SelectedRepoRow({
  label,
  dot,
  repo,
}: {
  label: string;
  dot: string;
  repo: RepoDTO | null;
}) {
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
      <span className="text-muted-foreground">{label}:</span>
      <span className="truncate font-medium">{repo ? repo.fullName : "not selected"}</span>
    </div>
  );
}

// ---------- Connected view ----------

function ConnectedView({
  state,
  onAccept,
  onAcceptAll,
  onClear,
  onPoll,
}: {
  state: State;
  onAccept: (id: string) => void;
  onAcceptAll: () => void;
  onClear: () => void;
  onPoll: () => void;
}) {
  const stats = useMemo(() => {
    const proposedCount = state.commits.filter(
      (c) => c.status === "proposed" && c.translated
    ).length;
    return {
      total: state.commits.length,
      proposed: proposedCount,
      pending: state.commits.filter(
        (c) => c.status !== "applied" && c.status !== "failed"
      ).length,
      applied: state.commits.filter((c) => c.status === "applied").length,
    };
  }, [state.commits]);

  return (
    <>
      <div className="grid gap-4 md:grid-cols-2">
        <RepoCard platform="lovable" repo={state.connection.lovableRepo!} access={state.writeAccess.lovable} />
        <RepoCard platform="replit" repo={state.connection.replitRepo!} access={state.writeAccess.replit} />
      </div>

      <section className="mt-10">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold">Detected commits</h2>
            <p className="text-xs text-muted-foreground">
              {stats.total} detected · {stats.proposed} awaiting review · {stats.applied} applied
            </p>
          </div>
          <div className="flex gap-2">
            <button
              onClick={onPoll}
              className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted"
            >
              Check for new commits
            </button>
            {stats.proposed > 0 && (
              <button
                onClick={onAcceptAll}
                className="rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
              >
                Accept all changes ({stats.proposed})
              </button>
            )}
            {stats.total > 0 && (
              <button
                onClick={onClear}
                className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted"
              >
                Clear feed
              </button>
            )}
          </div>
        </div>

        {state.commits.length === 0 ? (
          <Empty>
            Bridge is polling both repos every 20 seconds. Push a commit to
            either repo and it will appear here — detected, summarized, and
            translated automatically.
          </Empty>
        ) : (
          <ul className="space-y-3">
            {state.commits.map((c) => (
              <CommitCard
                key={c.id}
                commit={c}
                lovableRepo={state.connection.lovableRepo!}
                replitRepo={state.connection.replitRepo!}
                onAccept={() => onAccept(c.id)}
              />
            ))}
          </ul>
        )}
      </section>


      <section className="mt-10">
        <h2 className="mb-3 text-lg font-semibold">Agent activity</h2>
        {state.log.length === 0 ? (
          <Empty>Activity from the Bridge agent will appear here.</Empty>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border bg-muted/30">
            {state.log.map((l) => (
              <li key={l.id} className="flex items-start gap-4 px-4 py-3 text-sm">
                <span className="w-20 shrink-0 font-mono text-xs text-muted-foreground">
                  {new Date(l.ts).toLocaleTimeString()}
                </span>
                {l.platform && (
                  <span
                    className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${
                      l.platform === "lovable" ? "bg-pink-500" : "bg-orange-500"
                    }`}
                  />
                )}
                <span>{l.message}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function RepoCard({ platform, repo, access }: { platform: Platform; repo: RepoDTO; access: WriteAccessDTO | null }) {
  const dot = platform === "lovable" ? "bg-pink-500" : "bg-orange-500";
  const label = platform === "lovable" ? "Lovable · web" : "Replit · mobile";
  const canWrite = access?.canWrite ?? repo.canWrite;
  const permission = access?.permission ?? repo.permission ?? "unknown";
  return (
    <div className="rounded-xl border border-border bg-background p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
            <span>{label}</span>
          </div>
          <a
            href={`https://github.com/${repo.fullName}`}
            target="_blank"
            rel="noreferrer"
            className="mt-1 block truncate font-semibold hover:underline"
          >
            {repo.fullName}
          </a>
          <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
            <span className="font-mono">{repo.defaultBranch}</span>
            <span>·</span>
            <span>GitHub · watching via connector</span>
          </div>
        </div>
        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${
            canWrite ? "bg-emerald-100 text-emerald-900" : "bg-amber-100 text-amber-900"
          }`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${canWrite ? "bg-emerald-500" : "bg-amber-500"}`} />
          {canWrite ? "Can apply" : "Read only"}
        </span>
      </div>
      <p className="mt-3 text-xs text-muted-foreground">
        GitHub token permission: <span className="font-medium text-foreground">{permission}</span>.{" "}
        {access?.message ??
          (canWrite
            ? "Accept can commit generated patches here."
            : "Accept is blocked until the token has file write access.")}
      </p>
    </div>
  );
}

// ---------- Commit card ----------

function CommitCard({
  commit,
  lovableRepo,
  replitRepo,
  onAccept,
}: {
  commit: ProcessedCommit;
  lovableRepo: RepoDTO;
  replitRepo: RepoDTO;
  onAccept: () => void;
}) {
  const sourceRepo = commit.platform === "lovable" ? lovableRepo : replitRepo;
  const targetRepo = commit.platform === "lovable" ? replitRepo : lovableRepo;
  const sourceName = commit.platform === "lovable" ? "Lovable" : "Replit";
  const targetName = commit.platform === "lovable" ? "Replit" : "Lovable";

  return (
    <li className="rounded-xl border border-border bg-background p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                commit.platform === "lovable" ? "bg-pink-500" : "bg-orange-500"
              }`}
            />
            <span>{sourceName}</span>
            <span>·</span>
            <span className="font-mono">{sourceRepo.fullName}</span>
            <span>·</span>
            <a href={commit.url} target="_blank" rel="noreferrer" className="font-mono hover:underline">
              {commit.sha}
            </a>
            <span>·</span>
            <span>{commit.author}</span>
            <span>·</span>
            <span>{new Date(commit.detectedAt).toLocaleTimeString()}</span>
          </div>
          <div className="mt-1 font-medium">{commit.message}</div>
          {commit.featureSummary && (
            <p className="mt-1 text-sm text-muted-foreground">
              <span className="font-medium text-foreground">Feature: </span>
              {commit.featureSummary}
            </p>
          )}
          {commit.appliedCommit && (
            <p className="mt-1 text-xs text-emerald-700">
              Committed to {targetRepo.fullName} ·{" "}
              <a href={commit.appliedCommit.url} target="_blank" rel="noreferrer" className="font-mono hover:underline">
                {commit.appliedCommit.sha}
              </a>
            </p>
          )}
          {commit.error && (
            <p className="mt-1 text-xs text-destructive">Error: {commit.error}</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <StatusPill status={commit.status} />
          {(commit.status === "proposed" || commit.status === "failed") && commit.translated && (
            <button
              onClick={onAccept}
              className="rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
            >
              {commit.status === "failed" ? "Retry accept" : `Accept changes → ${targetName}`}
            </button>
          )}
        </div>
      </div>


      {commit.diff.filePath && (
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <DiffBlock
            heading={`Detected on ${sourceName}`}
            repoLabel={sourceRepo.fullName}
            filePath={commit.diff.filePath}
            startLine={commit.diff.startLine}
            before={commit.diff.before}
            after={commit.diff.after}
          />
          {commit.translated ? (
            <DiffBlock
              heading={`Proposed on ${targetName}`}
              repoLabel={targetRepo.fullName}
              filePath={commit.translated.filePath}
              startLine={commit.translated.startLine}
              before={commit.translated.before}
              after={commit.translated.after}
              notes={commit.translated.notes}
            />
          ) : (
            <div className="grid place-items-center rounded-md border border-dashed border-border bg-muted/30 p-6 text-center text-xs text-muted-foreground">
              {commit.status === "summarizing" && "Summarizing feature intent…"}
              {commit.status === "translating" && `Generating ${targetName} implementation…`}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function DiffBlock({
  heading,
  repoLabel,
  filePath,
  startLine,
  before,
  after,
  notes,
}: {
  heading: string;
  repoLabel: string;
  filePath: string;
  startLine: number;
  before: string;
  after: string;
  notes?: string;
}) {
  const beforeLines = before ? before.split("\n") : [];
  const afterLines = after ? after.split("\n") : [];
  const rows: Array<{ sign: "-" | "+"; text: string; ln: number }> = [];
  beforeLines.forEach((t, i) => rows.push({ sign: "-", text: t, ln: startLine + i }));
  afterLines.forEach((t, i) => rows.push({ sign: "+", text: t, ln: startLine + i }));
  return (
    <div className="overflow-hidden rounded-md border border-border">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5">
        <span className="text-xs font-medium">{heading}</span>
        <span className="font-mono text-xs text-muted-foreground">
          {repoLabel} · {filePath}:{startLine}
        </span>
      </div>
      <div className="max-h-72 overflow-auto bg-background font-mono text-xs leading-5">
        {rows.length === 0 ? (
          <div className="px-3 py-4 text-muted-foreground">(no source changes)</div>
        ) : (
          rows.map((r, i) => (
            <div
              key={i}
              className={r.sign === "+" ? "bg-emerald-50 text-emerald-900" : "bg-rose-50 text-rose-900"}
            >
              <span className="inline-block w-10 select-none border-r border-border bg-muted/40 px-2 text-right text-muted-foreground">
                {r.ln}
              </span>
              <span className="inline-block w-6 select-none text-center text-muted-foreground">{r.sign}</span>
              <span className="whitespace-pre">{r.text}</span>
            </div>
          ))
        )}
      </div>
      {notes && (
        <div className="border-t border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {notes}
        </div>
      )}
    </div>
  );
}

// ---------- Small UI atoms ----------

function StatusPill({ status }: { status: ProcessedCommit["status"] }) {
  const map: Record<ProcessedCommit["status"], { label: string; cls: string }> = {
    detecting: { label: "Fetching diff…", cls: "bg-slate-100 text-slate-900" },
    summarizing: { label: "Summarizing…", cls: "bg-amber-100 text-amber-900" },
    translating: { label: "Translating…", cls: "bg-amber-100 text-amber-900" },
    proposed: { label: "Proposed", cls: "bg-sky-100 text-sky-900" },
    applying: { label: "Committing to GitHub…", cls: "bg-amber-100 text-amber-900" },
    applied: { label: "Applied", cls: "bg-emerald-100 text-emerald-900" },
    failed: { label: "Failed", cls: "bg-rose-100 text-rose-900" },
  };
  const s = map[status];
  return <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${s.cls}`}>{s.label}</span>;
}

function StatusDot({ ok }: { ok: boolean }) {
  return (
    <span className={`h-2 w-2 rounded-full ${ok ? "bg-emerald-500" : "bg-muted-foreground/50"}`} />
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

