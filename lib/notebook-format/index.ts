/**
 * The notebook format (ADR 0001): how notes are laid out as files in a
 * notebook's repository. Pure functions, used on the device and on the server.
 *
 * - A note is `<folder path>/<title>.md`: Markdown with optional YAML
 *   frontmatter holding `id`, `tags`, `created`, `updated` and, while the
 *   note has a share link, `share`; while it is in the Trash, `trashed`.
 * - Reading and writing never disturb what they don't change: an unchanged
 *   note serialises to the original bytes. In `NoteChanges` a field left out
 *   or `null` keeps what the file has, and an empty `share` or `trashed`
 *   removes the key.
 * - A folder is a directory; one that holds no notes is kept by a `.gitkeep`
 *   (`folders.ts`). Folder names follow the rules of titles.
 * - The Trash is `.trash/`, mirroring original paths (`trash.ts`): a trashed
 *   note records when in `trashed`, a trashed folder in its `.gitkeep`.
 * - A notebook is a repository (`repository.ts`): where it lives
 *   (`NotebookRef`), its id on the device (`owner/repo`, lowercased), GitHub's
 *   rules for account and repository names and logins, and the personal
 *   notebook's name, `my-notes`. A shared notebook's name as the member types
 *   it becomes its repository name, or says why it can't (`notebook-name.ts`).
 */
export {
  FOLDER_KEEP,
  NEW_FOLDER,
  folderKeepPath,
  folderName,
  folderOfKeepPath,
  isInFolder,
  isInsideOrSelf,
  movedPath,
  sanitizeFolderName,
  uniqueFolderName,
} from "./folders";
export { checkNotebookName, notebookSlug, usernameToInvite, type NotebookNameCheck } from "./notebook-name";
export { readNote, writeNote, type NoteChanges, type NoteFields } from "./note-file";
export {
  fallbackNoteId,
  folderOfPath,
  isNotePath,
  isSafePath,
  isUntitled,
  notePath,
  sanitizeTitle,
  titleOfPath,
  uniqueTitle,
  UNTITLED,
} from "./paths";
export {
  isAccountName,
  isPersonalNotebook,
  isRepositoryName,
  isUsername,
  MAX_REPOSITORY_NAME,
  notebookId,
  PERSONAL_NOTEBOOK,
  repositoryOfId,
  sameLogin,
  type NotebookRef,
  type NotebookRepository,
} from "./repository";
export {
  folderOfTrashedKeepPath,
  isTrashPath,
  isTrashedNotePath,
  originalPath,
  purgeTime,
  trashPath,
  TRASH_DIR,
  TRASH_RETENTION_DAYS,
  TRASH_RETENTION_MS,
} from "./trash";
export { isV1Path, migrateV1, type TextFile, type V1Migration } from "./v1-migration";
