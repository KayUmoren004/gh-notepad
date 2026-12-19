/**
 * GitHub's naming rules for the accounts and repositories a notebook lives
 * in, shared by the route APIs and the device's own checks so they agree.
 */

/** Where a notebook lives: a repository and the branch the app reads and writes. */
export interface NotebookRef {
  owner: string;
  repo: string;
  branch: string;
}

/** A notebook's repository, for what names a commit (or nothing on a branch) rather than a branch. */
export type NotebookRepository = Pick<NotebookRef, "owner" | "repo">;

/** The personal notebook's repository name: `<login>/my-notes`. */
export const PERSONAL_NOTEBOOK = "my-notes";

/** The longest repository name GitHub takes. */
export const MAX_REPOSITORY_NAME = 100;

/** An existing account named in a path: looser than `isUsername`, since some logins predate that rule. */
const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
/** GitHub's rule for a username being invited: letters, digits and single hyphens, not at either end, at most 39. */
const USERNAME = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const REPOSITORY = new RegExp(`^[A-Za-z0-9._-]{1,${MAX_REPOSITORY_NAME}}$`);

export function isAccountName(name: string): boolean {
  return ACCOUNT.test(name);
}

export function isUsername(name: string): boolean {
  return USERNAME.test(name);
}

/** A repository name GitHub keeps as given (it would silently rewrite anything else): not `.`, `..` or ending in `.git`. */
export function isRepositoryName(name: string): boolean {
  return REPOSITORY.test(name) && name !== "." && name !== ".." && !name.toLowerCase().endsWith(".git");
}

/** Whether two logins name the same account: GitHub matches logins case-insensitively. */
export function sameLogin(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Whether `owner/repo` is the personal notebook of `login`. */
export function isPersonalNotebook({ owner, repo }: NotebookRepository, login: string): boolean {
  return sameLogin(owner, login) && repo.toLowerCase() === PERSONAL_NOTEBOOK;
}

/** A notebook's id: its repository's full name, lowercased (GitHub matches names case-insensitively). */
export function notebookId(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}

/** The repository a notebook id names, as the id has it (lowercased). */
export function repositoryOfId(id: string): NotebookRepository {
  const slash = id.indexOf("/");
  return { owner: id.slice(0, slash), repo: id.slice(slash + 1) };
}
