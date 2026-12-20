import "server-only";

/**
 * The server side of share links, an entry file of its own (named in
 * `index.ts`) so that what reaches the share store stays out of client
 * chunks: publishing, taking down, and reading what is published.
 */
export {
  carriedShareId,
  publishShare,
  readSharedFile,
  readSharedNote,
  takeDownShare,
  type PublishedNote,
  type PublishOutcome,
  type ShareFile,
  type TakeDownOutcome,
} from "./publish";
export { notebookKey, type NotebookKey } from "./record";
