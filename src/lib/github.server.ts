const GATEWAY = "https://connector-gateway.lovable.dev/github";

export class GitHubRequestError extends Error {
  status: number;
  body: string;
  permissionsHint?: string;

  constructor(status: number, body: string, permissionsHint?: string | null) {
    super(`GitHub ${status}: ${body}`);
    this.name = "GitHubRequestError";
    this.status = status;
    this.body = body;
    this.permissionsHint = permissionsHint ?? undefined;
  }
}

export type GitHubPermissions = {
  admin?: boolean;
  maintain?: boolean;
  push?: boolean;
  pull?: boolean;
};

export type GitHubRepoPermission = "admin" | "maintain" | "write" | "read" | "unknown";

export function repoPermission(permissions?: GitHubPermissions): GitHubRepoPermission {
  if (!permissions) return "unknown";
  if (permissions.admin) return "admin";
  if (permissions.maintain) return "maintain";
  if (permissions.push) return "write";
  if (permissions.pull) return "read";
  return "unknown";
}

export function canWriteRepo(permission: GitHubRepoPermission) {
  return permission === "admin" || permission === "maintain" || permission === "write";
}

function headers() {
  const lovableKey = process.env.LOVABLE_API_KEY;
  const githubKey = process.env.GITHUB_API_KEY;
  if (!lovableKey) throw new Error("LOVABLE_API_KEY is not configured");
  if (!githubKey) throw new Error("GITHUB_API_KEY is not configured");
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${lovableKey}`,
    "X-Connection-Api-Key": githubKey,
  } as Record<string, string>;
}

export async function githubRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${GATEWAY}/${path}`, {
    ...init,
    headers: { ...headers(), ...(init?.headers as Record<string, string> | undefined) },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new GitHubRequestError(
      res.status,
      body,
      res.headers.get("x-accepted-github-permissions")
    );
  }
  return (await res.json()) as T;
}

export function b64encode(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function b64decode(b64: string): string {
  const bin = atob(b64.replace(/\n/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function parseProviderMessage(body: string) {
  try {
    const parsed = JSON.parse(body) as { message?: string; errors?: unknown };
    if (parsed.message) return parsed.message;
  } catch {}
  return body || "Unknown GitHub error";
}

export function isGitHubStatus(err: unknown, status: number) {
  return err instanceof GitHubRequestError && err.status === status;
}

export function describeGitHubError(err: unknown, repoFullName: string, action: string) {
  if (!(err instanceof GitHubRequestError)) {
    return (err as Error).message;
  }

  const providerMessage = parseProviderMessage(err.body);
  const permissionHint = err.permissionsHint ? ` GitHub says this endpoint needs: ${err.permissionsHint}.` : "";

  if (err.status === 403 && /personal access token|resource not accessible|contents/i.test(providerMessage)) {
    return `GitHub blocked ${action} for ${repoFullName}. The connected token can read the repo, but it does not have file write access. Update Daphne's GitHub API token with Contents: Read and write for this repo, or use a classic token with the repo scope, then retry.${permissionHint}`;
  }

  if (err.status === 404) {
    return `GitHub could not find ${repoFullName} or the target file/branch while trying to ${action}. Check that the repo and default branch still exist.`;
  }

  return `GitHub ${err.status} while trying to ${action}: ${providerMessage}${permissionHint}`;
}

export function parsePatch(filename: string, patch: string) {
  const lines = patch.split("\n");
  const before: string[] = [];
  const after: string[] = [];
  let startLine = 1;
  const header = lines.find((l) => l.startsWith("@@"));
  if (header) {
    const match = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(header);
    if (match) startLine = Number(match[2]);
  }
  for (const line of lines) {
    if (line.startsWith("@@") || line.startsWith("---") || line.startsWith("+++")) continue;
    if (line.startsWith("+")) after.push(line.slice(1));
    else if (line.startsWith("-")) before.push(line.slice(1));
    else if (line.startsWith(" ")) {
      before.push(line.slice(1));
      after.push(line.slice(1));
    }
  }
  return {
    filePath: filename,
    startLine,
    before: before.join("\n"),
    after: after.join("\n"),
    patch,
  };
}