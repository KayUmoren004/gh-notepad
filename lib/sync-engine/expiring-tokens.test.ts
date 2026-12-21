import { describe, expect, it } from "vitest";
import { readNote } from "@/lib/notebook-format";
import { createWorld } from "@/test/devices";

const member = "octo-member";
const notebook = "my-notes";
const HOUR = 60 * 60 * 1000;

/** A world whose OAuth App issues expiring tokens (8 h), on a clock the test moves. */
function expiringWorld() {
  let now = Date.now();
  const world = createWorld({ expiringTokens: true, now: () => now });
  return { world, advance: (ms: number) => void (now += ms) };
}

describe("a session with expiring GitHub tokens", () => {
  it("keeps syncing past the access token's expiry, refreshing it with the refresh token", async () => {
    const { world, advance } = expiringWorld();
    const laptop = await world.signIn(member);
    const id = laptop.store.createNote();
    laptop.store.rename(id, "Diary");
    laptop.store.editBody(id, "Morning\n");
    await laptop.sync();
    expect(world.github.accessTokensFor(member)).toHaveLength(1);

    advance(9 * HOUR);
    laptop.store.editBody(id, "Morning\nEvening\n");
    await laptop.sync();
    expect(laptop.engine.getStatus().state).toBe("idle");
    expect(readNote(world.github.files(member, notebook)["Diary.md"]).body).toBe("Morning\nEvening\n");
    // Refreshed once, and the browser kept the renewed session.
    expect(world.github.accessTokensFor(member)).toHaveLength(2);

    // The next day too: the refresh token the renewed session holds works in its turn.
    advance(9 * HOUR);
    laptop.store.editBody(id, "Morning\nEvening\nNext day\n");
    await laptop.sync();
    expect(readNote(world.github.files(member, notebook)["Diary.md"]).body).toBe("Morning\nEvening\nNext day\n");
    expect(world.github.accessTokensFor(member)).toHaveLength(3);
  });

  it("refreshes once for requests that arrive together", async () => {
    const { world, advance } = expiringWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    advance(9 * HOUR);

    const [, listed] = await Promise.all([laptop.sync(), world.callApi("/api/notebooks", { as: laptop })]);

    expect(laptop.engine.getStatus().state).toBe("idle");
    expect(listed.status).toBe(200);
    expect(world.github.accessTokensFor(member)).toHaveLength(2);
  });

  it("pauses sync and asks to sign in again when the refresh fails, leaving the device's notes alone", async () => {
    const { world, advance } = expiringWorld();
    const laptop = await world.signIn(member);
    const id = laptop.store.createNote();
    laptop.store.rename(id, "Diary");
    laptop.store.editBody(id, "Morning\n");
    await laptop.sync();

    // The member revoked the app on github.com: the refresh token stops working too.
    world.github.revokeAccessTokens(member);
    advance(9 * HOUR);
    laptop.store.editBody(id, "Morning\nEvening\n");
    await expect(laptop.sync()).rejects.toThrow();

    expect(laptop.engine.getStatus()).toEqual({ state: "signed-out" });
    expect(laptop.store.note(id)).toMatchObject({ title: "Diary", body: "Morning\nEvening\n", synced: false });
    const response = await world.callApi(`/api/notebooks/${member}/${notebook}/head?branch=main`, { as: laptop });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "signed_out" });
  });

  it("asks to sign in again once the refresh token itself has expired", async () => {
    const { world, advance } = expiringWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();

    advance(185 * 24 * HOUR);
    await expect(laptop.sync()).rejects.toThrow();
    expect(laptop.engine.getStatus()).toEqual({ state: "signed-out" });
  });
});
