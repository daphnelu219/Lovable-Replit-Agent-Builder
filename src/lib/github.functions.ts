import { createServerFn } from "@tanstack/react-start";
import {
  b64decode,
  b64encode,
  canWriteRepo,
  describeGitHubError,
  type GitHubPermissions,
  type GitHubRepoPermission,
  githubRequest,
  isGitHubStatus,
  parsePatch,
  repoPermission,
} from "./github.server";

export type RepoDTO = {
  id: number;
  name: string;
  fullName: string;
  defaultBranch: string;
  private: boolean;
  updatedAt: string;
  canWrite: boolean;
  permission: GitHubRepoPermission;
};

export type CommitDTO = {
  sha: string;
  message: string;
  author: string;
  date: string;
  url: string;
};

export type FileDiffDTO = {
  filePath: string;
  startLine: number;
  before: string;
  after: string;
  patch: string;
};

// List repos the authenticated GitHub user can access. Sorted by recent push.
export const listRepos = createServerFn({ method: "GET" }).handler(
  async (): Promise<RepoDTO[]> => {
    const raw = await githubRequest<
      Array<{
        id: number;
        name: string;
        full_name: string;
        default_branch: string;
        private: boolean;
        updated_at: string;
        permissions?: GitHubPermissions;
      }>
    >("user/repos?per_page=100&sort=pushed");
    return raw.map((r) => ({
      id: r.id,
      name: r.name,
      fullName: r.full_name,
      defaultBranch: r.default_branch,
      private: r.private,
      updatedAt: r.updated_at,
      canWrite: canWriteRepo(repoPermission(r.permissions)),
      permission: repoPermission(r.permissions),
    }));
  }
);

// List recent commits on a repo's branch.
export const listCommits = createServerFn({ method: "POST" })
  .inputValidator((input: { fullName: string; branch: string }) => input)
  .handler(async ({ data }): Promise<CommitDTO[]> => {
    const { fullName, branch } = data;
    const raw = await githubRequest<
      Array<{
        sha: string;
        html_url: string;
        commit: {
          message: string;
          author: { name?: string; email?: string; date: string };
        };
        author?: { login?: string } | null;
      }>
    >(`repos/${fullName}/commits?sha=${encodeURIComponent(branch)}&per_page=20`);
    return raw.map((c) => ({
      sha: c.sha.slice(0, 7),
      message: c.commit.message.split("\n")[0],
      author:
        c.author?.login ?? c.commit.author.name ?? c.commit.author.email ?? "unknown",
      date: c.commit.author.date,
      url: c.html_url,
    }));
  });

// Fetch the primary file diff from a commit. Returns the biggest changed file
// reconstructed as before/after code blocks from the unified patch.
export const getCommitDiff = createServerFn({ method: "POST" })
  .inputValidator((input: { fullName: string; sha: string }) => input)
  .handler(async ({ data }): Promise<FileDiffDTO | null> => {
    const { fullName, sha } = data;
    const raw = await githubRequest<{
      files?: Array<{
        filename: string;
        patch?: string;
        additions: number;
        deletions: number;
      }>;
    }>(`repos/${fullName}/commits/${sha}`);
    const files = (raw.files ?? []).filter((f) => f.patch);
    if (files.length === 0) return null;
    // Prefer source files over lockfiles / generated
    const scored = files
      .map((f) => ({
        f,
        score:
          (/\.(tsx?|jsx?|vue|svelte|py|rb|go|rs|java|kt|swift|dart)$/.test(f.filename)
            ? 100
            : 0) +
          f.additions +
          f.deletions -
          (/lock|generated|dist\//.test(f.filename) ? 200 : 0),
      }))
      .sort((a, b) => b.score - a.score);
    const chosen = scored[0].f;
    return parsePatch(chosen.filename, chosen.patch!);
  });

export type ApplyResultDTO =
  | {
      ok: true;
      filePath: string;
      commitSha: string;
      commitUrl: string;
      branch: string;
    }
  | { ok: false; error: string };

export type WriteAccessDTO = {
  fullName: string;
  canWrite: boolean;
  permission: RepoDTO["permission"];
  message: string;
};

export const checkWriteAccess = createServerFn({ method: "POST" })
  .inputValidator((input: { fullName: string }) => input)
  .handler(async ({ data }): Promise<WriteAccessDTO> => {
    const { fullName } = data;
    try {
      const repo = await githubRequest<{ permissions?: GitHubPermissions }>(`repos/${fullName}`);
      const permission = repoPermission(repo.permissions);
      const canWrite = canWriteRepo(permission);
      return {
        fullName,
        canWrite,
        permission,
        message: canWrite
          ? "GitHub token has repo write permission."
          : "GitHub token can read this repo, but is not reporting file write permission.",
      };
    } catch (err) {
      return {
        fullName,
        canWrite: false,
        permission: "unknown",
        message: describeGitHubError(err, fullName, "check repository write access"),
      };
    }
  });

// Apply a translated change to a target repo via the GitHub Contents API.
// If the file exists, we splice the new lines into it at `startLine`
// (replacing `beforeLineCount` lines). If not, we create it with `after`.
export const applyChange = createServerFn({ method: "POST" })
  .inputValidator(
    (input: {
      fullName: string;
      branch: string;
      filePath: string;
      startLine: number;
      beforeLineCount: number;
      after: string;
      commitMessage: string;
    }) => input
  )
  .handler(async ({ data }): Promise<ApplyResultDTO> => {
    const { fullName, branch, filePath, startLine, beforeLineCount, after, commitMessage } = data;

    // 1. Try to fetch existing file
    let existingSha: string | undefined;
    let existingContent = "";
    try {
      const file = await githubRequest<{ sha: string; content: string; encoding: string }>(
        `repos/${fullName}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(branch)}`
      );
      existingSha = file.sha;
      existingContent = file.encoding === "base64" ? b64decode(file.content) : file.content;
    } catch (err) {
      // 404 is fine — new file. Other errors bubble up.
      if (!isGitHubStatus(err, 404)) {
        return { ok: false, error: describeGitHubError(err, fullName, "read the target file") };
      }
    }

    // 2. Build new content
    let newContent: string;
    if (existingSha) {
      const lines = existingContent.split("\n");
      const start = Math.max(0, startLine - 1);
      const replaceCount = Math.min(beforeLineCount, Math.max(0, lines.length - start));
      const insert = after.split("\n");
      lines.splice(start, replaceCount, ...insert);
      newContent = lines.join("\n");
    } else {
      newContent = after;
    }

    // 3. PUT to the Contents API
    const body: Record<string, unknown> = {
      message: commitMessage,
      content: b64encode(newContent),
      branch,
    };
    if (existingSha) body.sha = existingSha;

    let res: { commit: { sha: string; html_url: string } };
    try {
      res = await githubRequest<{ commit: { sha: string; html_url: string } }>(
        `repos/${fullName}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      );
    } catch (err) {
      return {
        ok: false,
        error: describeGitHubError(err, fullName, "write the accepted Bridge change"),
      };
    }

    return {
      ok: true,
      filePath,
      branch,
      commitSha: res.commit.sha.slice(0, 7),
      commitUrl: res.commit.html_url,
    };
  });
