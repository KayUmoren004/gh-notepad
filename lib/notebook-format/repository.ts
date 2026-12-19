/**
 * GitHub's naming rules for the accounts and repositories a notebook lives
 * in, shared by the route APIs and the device's own checks so they agree.
 */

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

/** Whether `owner/repo` is the personal notebook of `login`. */
export function isPersonalNotebook({ owner, repo }: { owner: string; repo: string }, login: string): boolean {
  return owner.toLowerCase() === login.toLowerCase() && repo.toLowerCase() === PERSONAL_NOTEBOOK;
}
