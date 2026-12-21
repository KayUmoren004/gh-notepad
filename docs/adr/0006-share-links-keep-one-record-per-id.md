# Share links keep one record per share id in the share store

A share link's published copy lives in the share store (Vercel Blob), not in GitHub, so whether a link is up, and which notebook may change it, has to be decided there too. Each share id gets one **share record** (`<id>/share.json`): the notebook it belongs to (GitHub's numeric repository id), and whether its link is published, taken down or stopped. Each published copy lives under a key of its own (`<id>/<copy>/…`) that is never reused, and only the copy the record names is served. Every change to a record is a conditional write over the version last read, which `@vercel/blob` 3.x offers (`ifMatch`, `allowOverwrite: false`), and every write of a record carries a fresh nonce, so its bytes, and so its version, are never ones the key held before.

That gives the guarantees share links need while relying only on what the store must provide: a read of one key after a write to it sees the write, and a conditional write is atomic on its key. Nothing relies on `list`, whose consistency the SDK doesn't state.

- After a take-down or stop has answered, nothing is served under the id, and a publish already on its way can't bring its copy back: it switches the record with a conditional write over the version it read before reading the note, which the take-down changed.
- A publish only ever removes the copy it wrote, or the copy it replaced; it can't remove a newer copy another device put up.
- Restoring a trashed note publishes again under the same id (taken down is not stopped); a stopped id is never published again.
- An id belongs to the first notebook that publishes under it or takes it down, by repository id, so a rename or transfer of the notebook changes nothing and no other notebook can publish under, take down or stop it. Only a member who can push to the notebook may change its links.
- A record that can't be read counts as stopped by no notebook: nothing is served or published under it, and taking it down, or stopping it, has nothing left to do.

## Considered options

- **Marks beside the copy** (a take-down token and a per-notebook stopped mark, checked before and after a publish): what the first version did. It needed list-then-delete to remove a copy, so it depended on `list` being current; a late publish's clean-up deleted the whole id, a newer copy included; and every take-down wrote a new token, which could kill another device's legitimate publish.
- **Keeping share records in the notebook** (a file in the repository): rejected; the public page would need a member's token to read it, and a collaborator could edit it.
- **Keying ownership on `owner/repo`**: rejected; after a rename or transfer every id read as another notebook's, so links could no longer be taken down.

## Consequences

- This is data the app owns outside GitHub, which [ADR 0004](0004-github-is-the-permission-system.md) otherwise avoids: a few hundred bytes per share id ever used. Records are never removed, because a record is what keeps a stopped id stopped and an id with its notebook; they are not cleaned up.
- The share routes ask GitHub for the notebook's repository id on every publish and take-down (one request).
- A copy whose removal failed after its record moved on is never served again, but stays in the store; nothing cleans it up.
- The device still takes a trashed note's link down a second time once the move has landed, for a publish that read the note before the move but started after the first take-down; a reload forgets a second take-down that hasn't happened yet. The Trash's purge, or deleting the note for good, stops the link either way. The second take-down goes by the device's own notes, so it can also take down a link another device restored meanwhile; the link is back up after this device's next sync pulls the restore.
- A push that deletes a shared note for good (or empties or purges the Trash) only takes its link down before the commit, and stops it once the push has landed and no note carries the id: the commit may lose to another device that restored the note, which then comes back with its link. A reload before then usually leaves the link taken down. But another device's republish that read the note at head while the commit was on its way can have put it back up after the take-down; with the stop forgotten, the link is then served, with no note carrying it, until the next pull of a device that still has the note, which removes the note and so stops the link. Closing that would need the server to re-read head after every publish, or a third record state for a deletion's take-down that a racing restore couldn't lift; neither was worth it for a window that needs a reload between a commit landing and the next step of the same sync.
- A notebook's links belong to its repository: a repository deleted on GitHub and made again under the same name is another notebook, and its links can only be removed from the Blob store by hand (README, release checklist).

## What is assumed of Vercel Blob

Read from `@vercel/blob` 3.x's type declarations and changelog (first read for 2.9; 3.0 ships the same code, requiring Node.js 22 and a newer `@vercel/oidc`); what they don't state is checked against the real store by `npm run check:share-store`, required before turning sharing on, and again after any `@vercel/blob` upgrade (release checklist):

- Stated: `get` with `useCache: false` reads from origin storage, "guaranteeing the latest content"; `put` with `ifMatch` fails with `BlobPreconditionFailedError` (412) unless the blob still has that ETag; `allowOverwrite: false` refuses an existing blob; ETags are quoted as RFC 7232 has them.
- Assumed, and checked by the script: `ifMatch` is checked atomically (of simultaneous writes over one version exactly one wins); the ETag `get` reads from the blob host's `ETag` header is the one `put` answers, once both are brought to one form (the adapter strips `W/` and quotes and quotes again, and treats a missing ETag as an error rather than no condition); a stale ETag is refused, also after the blob was deleted (the real service refuses that one with a plain "The specified key does not exist" error rather than a 412, seen on 2026-12-21, so the adapter reads the key again after any failed conditional write and calls a changed or missing key a conflict); deleting a missing key is fine; private blobs can't be fetched without the token; and a create over an existing blob fails at once with a coded Blob error (the adapter reads the key again on any failure instead of relying on which, but an uncoded one is one the SDK retries). Every check must also finish within seconds.
- Bounded: the SDK retries some failures up to ten times with backoff, which could hold a route for minutes, so every call the adapter makes has a time limit (a read's body included), aborted the way the SDK gives up on at once.
- Not relied on: whether ETags are derived from the content (the nonce makes every record write's bytes new), and `list`.

If Vercel Blob ever weakened read-after-write or atomic `ifMatch`, a take-down could be lost to a racing publish.
