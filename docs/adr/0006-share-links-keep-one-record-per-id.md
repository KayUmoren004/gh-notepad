# Share links keep one record per share id in the share store

A share link's published copy lives in the share store (Vercel Blob), not in GitHub, so whether a link is up, and which notebook may change it, has to be decided there too. Each share id gets one **share record** (`<id>/share.json`): the notebook it belongs to (GitHub's numeric repository id), and whether its link is published, taken down or stopped. Each published copy lives under a key of its own (`<id>/<copy>/…`) that is never reused, and only the copy the record names is served. Every change to a record is a conditional write over the version last read, which `@vercel/blob` 2.9 offers (`ifMatch`, `allowOverwrite: false`).

That gives the guarantees share links need while relying only on two things the store states: a read of one key after a write to it sees the write (`get` with `useCache: false`), and a conditional write is atomic on its key. Nothing relies on `list`, whose consistency the SDK doesn't state.

- After a take-down or stop has answered, nothing is served under the id, and a publish already on its way can't bring its copy back: it switches the record with a conditional write over the version it read before reading the note, which the take-down changed.
- A publish only ever removes the copy it wrote, or the copy it replaced; it can't remove a newer copy another device put up.
- Restoring a trashed note publishes again under the same id (taken down is not stopped); a stopped id is never published again.
- An id belongs to the first notebook that publishes under it or takes it down, by repository id, so a rename or transfer of the notebook changes nothing and no other notebook can publish under, take down or stop it.

## Considered options

- **Marks beside the copy** (a take-down token and a per-notebook stopped mark, checked before and after a publish): what the first version did. It needed list-then-delete to remove a copy, so it depended on `list` being current; a late publish's clean-up deleted the whole id, a newer copy included; and every take-down wrote a new token, which could kill another device's legitimate publish.
- **Keeping share state in the notebook** (a file in the repository): rejected; the public page would need a member's token to read it, and a collaborator could edit it.
- **Keying ownership on `owner/repo`**: rejected; after a rename or transfer every id read as another notebook's, so links could no longer be taken down.

## Consequences

- This is data the app owns outside GitHub, which [ADR 0004](0004-github-is-the-permission-system.md) otherwise avoids: a few hundred bytes per share id ever used. Records are never removed, because a record is what keeps a stopped id stopped and an id with its notebook; they are not cleaned up.
- The share routes ask GitHub for the notebook's repository id on every publish and take-down (one request).
- A copy whose removal failed after its record moved on is never served again, but stays in the store; nothing cleans it up.
- The device still takes a trashed note's link down a second time once the move has landed, for a publish that read the note before the move but started after the first take-down; a reload forgets a second take-down that hasn't happened yet. The Trash's purge, or deleting the note for good, stops the link either way.
- What still depends on the store's consistency: that a `get` with `useCache: false` returns the latest version of the record, and that `ifMatch` is checked atomically. If Vercel Blob ever weakened either, a take-down could be lost to a racing publish.
