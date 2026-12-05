import { GitHubClient } from "~/lib/Github/GitHubClient";
import { validGitHubRepoName } from "~/lib/profilePicSecurity.server";

export function githubRepoForProfile(): string {
  const env = (typeof process !== "undefined" && process.env.GITHUB_REPO?.trim()) || "Memories";
  return validGitHubRepoName(env) ? env : "Memories";
}

/** Repo where the user's current profile picture file lives (matches Go upload target). */
export function githubRepoForProfilePath(userGithubRepo: string | null | undefined): string {
  const t = typeof userGithubRepo === "string" ? userGithubRepo.trim() : "";
  if (t && validGitHubRepoName(t)) return t;
  return githubRepoForProfile();
}

function profilePicRepoPath(stored: string): string | null {
  let path = stored.trim();
  if (/^https?:\/\//i.test(path)) {
    let url: URL;
    try {
      url = new URL(path);
    } catch {
      return null;
    }
    if (url.hostname !== "raw.githubusercontent.com") return null;
    const m = url.pathname.match(/^\/[^/]+\/[^/]+\/main\/(.+)$/);
    if (!m) return null;
    try {
      path = decodeURIComponent(m[1]);
    } catch {
      return null;
    }
  }
  path = path.replace(/^\/+/, "");
  if (!path || path.length > 300 || /[\\%\u0000-\u001f]/.test(path)) return null;
  if (path.split("/").some((s) => s === "" || s === "." || s === "..")) return null;
  return path;
}

export async function deleteOldProfilePicIfNeeded(
  githubClient: GitHubClient,
  currentProfilePic: string | null | undefined,
  newPath: string,
  username: string,
) {
  if (!currentProfilePic) return;
  const oldPath = profilePicRepoPath(currentProfilePic);
  // Only ever delete inside the user's own folder, whatever the stored value says.
  if (!oldPath || oldPath === newPath || !oldPath.startsWith(`${username}/`)) return;
  const oldSha = await githubClient.getFileSha(oldPath);
  if (oldSha) {
    try {
      await githubClient.deleteFile(oldPath, `Update profile picture for ${username}`);
    } catch {
      /* best-effort */
    }
  }
}
