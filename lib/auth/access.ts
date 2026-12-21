import type { SharedNotebooksGitHub } from "@/lib/github-gateway";
import { sameLogin } from "@/lib/notebook-format";

/**
 * Who may sign in (ADR 0004): the owner and the logins in the allow list.
 * GitHub logins are case-insensitive; a leading `@` is tolerated.
 */
export interface AccessList {
  /** The owner's login (trimmed, without `@`), whose notebook invitations also let people in. */
  owner: string;
  allows: (login: string) => boolean;
}

export function accessList(owner: string, allowed: string = ""): AccessList {
  const logins = new Set([owner, ...allowed.split(/[\s,]+/)].map(normalize).filter(Boolean));
  return { owner: owner.trim().replace(/^@/, ""), allows: (login) => logins.has(normalize(login)) };
}

/** A login as typed in the environment, ready for the set: trimmed, without `@`, lowercased as `sameLogin` compares. */
function normalize(login: string): string {
  return login.trim().replace(/^@/, "").toLowerCase();
}

/**
 * The access gate's second check, for someone who isn't on the list: they may
 * sign in if they have a pending invitation to one of the owner's notebooks,
 * or have accepted one. Invitations from anyone else never count, and nothing
 * is accepted here: the member accepts in the app.
 *
 * Until an invitation is accepted GitHub shows the invitee the repository's
 * owner and description, not its topics, so a pending invitation counts when
 * its repository carries the description the app gives every notebook it
 * creates (ADR 0005); the gateway's `listNotebooks` gives it to any shared
 * notebook of the owner's that lacks it whenever the owner's app lists their
 * notebooks. An accepted one counts when the member can open a
 * notebook (topic-tagged) the owner owns. `owner` is `AccessList.owner`.
 */
export async function admittedByInvitation(github: SharedNotebooksGitHub, owner: string): Promise<boolean> {
  const isOwner = (login: string) => sameLogin(login, owner);
  const invitations = await github.listMyInvitations();
  if (invitations.some((invitation) => !invitation.expired && invitation.markedAsNotebook && isOwner(invitation.notebook.owner))) {
    return true;
  }
  const notebooks = await github.listNotebooks();
  return notebooks.some((notebook) => notebook.role === "collaborator" && isOwner(notebook.owner));
}
