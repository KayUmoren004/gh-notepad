import { invitees, members } from "./support/env";
import { expect, test } from "./support/fixtures";

// The access gate's way in for people the owner invites to a notebook. The
// fake GitHub is shared by every test and both projects, so each test seeds
// its own invitee and notebook, named after the project it runs in.

const notebookTopic = "gh-notepad-notebook";
/** What the app names every shared notebook it creates: all GitHub shows an invitee of a repository before they accept. */
const notebookDescription = "A shared notebook, kept by gh-notepad";

test("a stranger with a pending invitation to the owner's notebook signs in, lands in the app and accepts it there", async ({
  page,
  signInAs,
  fakeGitHub,
}, testInfo) => {
  const invitee = invitees.pending[testInfo.project.name];
  const notebook = `book-club-${testInfo.project.name}`;
  await fakeGitHub.addRepo({
    owner: members.owner,
    name: notebook,
    description: notebookDescription,
    topics: [notebookTopic],
    files: { "README.md": `# ${notebook}\n` },
  });
  await fakeGitHub.invite(members.owner, notebook, invitee);

  await signInAs(invitee);

  await expect(page).toHaveURL("/notes");
  await expect(page.getByRole("img", { name: invitee })).toBeVisible();
  // Signing in accepted nothing: the invitation waits in the app for the member to accept.
  expect(await fakeGitHub.collaborators(members.owner, notebook)).toEqual([]);
  const invitations = page.getByRole("region", { name: "Invitations" });
  await expect(invitations).toContainText(`${members.owner} invited you to ${notebook}`);
  await invitations.getByRole("button", { name: `Accept the invitation to ${notebook}` }).click();
  await expect(invitations).toHaveCount(0);
  expect(await fakeGitHub.collaborators(members.owner, notebook)).toEqual([invitee]);
});

test("a stranger the owner invited to a repository that isn't a notebook sees the invite-only screen, and nothing is accepted", async ({
  page,
  signInAs,
  fakeGitHub,
}, testInfo) => {
  const invitee = invitees.notANotebook[testInfo.project.name];
  const repo = `some-code-${testInfo.project.name}`;
  await fakeGitHub.addRepo({ owner: members.owner, name: repo, description: "Code", files: { "main.ts": "\n" } });
  await fakeGitHub.invite(members.owner, repo, invitee);

  await signInAs(invitee);

  await expect(page).toHaveURL(`/invite-only?login=${invitee}`);
  expect(await fakeGitHub.collaborators(members.owner, repo)).toEqual([]);
  expect(await fakeGitHub.invitations(members.owner, repo)).toHaveLength(1);
});

test("a stranger invited only by another member sees the invite-only screen", async ({
  page,
  signInAs,
  fakeGitHub,
}, testInfo) => {
  const invitee = `octo-guest-${testInfo.project.name}`;
  const notebook = `reading-${testInfo.project.name}`;
  await fakeGitHub.addRepo({
    owner: members.allowed,
    name: notebook,
    description: notebookDescription,
    topics: [notebookTopic],
    files: { "README.md": `# ${notebook}\n` },
  });
  await fakeGitHub.invite(members.allowed, notebook, invitee);

  await signInAs(invitee);

  await expect(page).toHaveURL(`/invite-only?login=${invitee}`);
  await expect(page.getByRole("heading", { name: "This notepad is invite-only" })).toBeVisible();
  expect(await fakeGitHub.collaborators(members.allowed, notebook)).toEqual([]);
});
