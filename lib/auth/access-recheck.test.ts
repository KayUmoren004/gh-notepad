import { describe, expect, it } from "vitest";
import { createGitHubGateway } from "@/lib/github-gateway";
import { createWorld, type World } from "@/test/devices";

// The access gate after sign-in: someone the owner takes off the allow list,
// or whose invitation-based access ends, loses their session without waiting
// out the cookie, while their notes stay on the device. The allow list costs
// nothing to check, so it is checked on every request; invitations are asked
// of GitHub again at most once an hour.

const owner = "octo-owner";
const member = "octo-member";
const stranger = "octo-stranger";
const HOUR = 60 * 60 * 1000;

/** A shared notebook as the app creates it: tagged, with the app's description. */
const notebook = {
  owner,
  name: "book-club",
  description: "A shared notebook, kept by gh-notepad",
  topics: ["gh-notepad-notebook"],
  files: { "README.md": "# book-club\n" },
};

function clockedWorld() {
  let now = Date.now();
  const world = createWorld({ members: [owner, member], now: () => now });
  return { world, advance: (ms: number) => void (now += ms) };
}

/** The owner acting on GitHub, as on github.com. */
function asOwner(world: World) {
  const gateway = createGitHubGateway({ clientId: "unused", clientSecret: "unused", fetch: world.github.fetch });
  return gateway.forMember({ login: owner, accessToken: world.github.issueAccessToken(owner) });
}

const invitationChecks = (world: World) =>
  world.github.requests().filter(({ path }) => path.startsWith("/user/repository_invitations")).length;

describe("access after sign-in", () => {
  it("ends at the next request for a member taken off the allow list, leaving the device's notes alone", async () => {
    const { world } = clockedWorld();
    const laptop = await world.signIn(member);
    const id = laptop.store.createNote();
    laptop.store.rename(id, "Diary");
    laptop.store.editBody(id, "Morning\n");
    await laptop.sync();

    world.redeploy({ ALLOWED_GITHUB_USERS: "" });
    laptop.store.editBody(id, "Morning\nEvening\n");
    await expect(laptop.sync()).rejects.toThrow();

    expect(laptop.engine.getStatus()).toEqual({ state: "signed-out" });
    expect(laptop.store.note(id)).toMatchObject({ title: "Diary", body: "Morning\nEvening\n", synced: false });
    // The session is over: its cookie is gone, so the member is asked to sign in again from now on.
    expect(laptop.cookies.get("gh-notepad-session")).toBeUndefined();
    expect((await world.callApi("/api/notebooks", { as: laptop })).status).toBe(401);
  });

  it("never asks GitHub about an allowed member's access", async () => {
    const { world, advance } = clockedWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    advance(2 * HOUR);
    await laptop.sync();

    expect(invitationChecks(world)).toBe(0);
  });

  it("ends within the hour for someone let in by invitation once the owner cancels it, asking GitHub once an hour at most", async () => {
    const { world, advance } = clockedWorld();
    world.github.addRepo(notebook);
    const invitation = world.github.invite(owner, "book-club", stranger);
    const phone = await world.signIn(stranger);
    const atSignIn = invitationChecks(world);
    await phone.sync();
    const id = phone.store.createNote();
    phone.store.rename(id, "Ideas");

    await asOwner(world).cancelInvitation({ owner, repo: "book-club" }, invitation.id);
    advance(30 * 60 * 1000);
    await phone.sync();
    expect(phone.engine.getStatus().state).toBe("idle");
    expect(invitationChecks(world)).toBe(atSignIn);

    advance(31 * 60 * 1000);
    await expect(phone.sync()).rejects.toThrow();
    expect(phone.engine.getStatus()).toEqual({ state: "signed-out" });
    expect(invitationChecks(world)).toBe(atSignIn + 1);
    expect(phone.store.note(id)).toMatchObject({ title: "Ideas" });
    expect(phone.cookies.get("gh-notepad-session")).toBeUndefined();
  });

  it("goes on for someone whose invitation is still pending, or who has accepted it, when the hour comes round", async () => {
    const { world, advance } = clockedWorld();
    world.github.addRepo(notebook);
    world.github.addRepo({ ...notebook, name: "recipes", collaborators: ["octo-guest"] });
    world.github.invite(owner, "book-club", stranger);
    const pending = await world.signIn(stranger);
    const accepted = await world.signIn("octo-guest");

    advance(2 * HOUR);
    await pending.sync();
    await accepted.sync();

    expect(pending.engine.getStatus().state).toBe("idle");
    expect(accepted.engine.getStatus().state).toBe("idle");
    // Renewed: the next check is an hour from this one.
    advance(30 * 60 * 1000);
    const before = invitationChecks(world);
    await pending.sync();
    expect(invitationChecks(world)).toBe(before);
  });

  it("ends for someone the owner removed from the notebook they joined by invitation", async () => {
    const { world, advance } = clockedWorld();
    world.github.addRepo({ ...notebook, collaborators: [stranger] });
    const phone = await world.signIn(stranger);
    await phone.sync();

    await asOwner(world).removeCollaborator({ owner, repo: "book-club" }, stranger);
    advance(HOUR + 1);
    await expect(phone.sync()).rejects.toThrow();

    expect(phone.engine.getStatus()).toEqual({ state: "signed-out" });
  });

  it("goes on when GitHub can't answer the check, asking again a few minutes later rather than at every request", async () => {
    const { world, advance } = clockedWorld();
    world.github.addRepo(notebook);
    world.github.invite(owner, "book-club", stranger);
    const phone = await world.signIn(stranger);
    await phone.sync();
    advance(HOUR + 1);

    world.failGitHub((request) => new URL(request.url).pathname === "/user/repository_invitations");
    await phone.sync();
    expect(phone.engine.getStatus().state).toBe("idle");
    const afterFailure = invitationChecks(world);

    // Not asked again at once: a GitHub that is struggling (or rate limiting) isn't asked twice as often.
    await phone.sync();
    advance(4 * 60 * 1000);
    await phone.sync();
    expect(invitationChecks(world)).toBe(afterFailure);

    advance(2 * 60 * 1000);
    await phone.sync();
    expect(phone.engine.getStatus().state).toBe("idle");
    expect(invitationChecks(world)).toBe(afterFailure + 1);
    // GitHub answered this time: the next check is an hour from now.
    advance(30 * 60 * 1000);
    await phone.sync();
    expect(invitationChecks(world)).toBe(afterFailure + 1);
  });
});
