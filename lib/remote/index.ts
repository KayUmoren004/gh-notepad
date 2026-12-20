/**
 * The remote: how the device reaches notebooks on GitHub. It calls the app's
 * own route handlers (`/api/notebooks/…`, `/api/invitations/…`), never GitHub,
 * so the token stays in the server-side session. Besides the sync calls it
 * carries the shared-notebook ones: listing and creating notebooks,
 * collaborators, invitations and leaving.
 */
export {
  createRemote,
  isOffline,
  problemOf,
  RemoteError,
  type CommitResult,
  type Remote,
  type RemoteErrorKind,
  type RemoteOptions,
} from "./remote";
export type {
  ApiErrorBody,
  ApiErrorCode,
  AttachmentBlobResponse,
  BlobsRequest,
  BlobsResponse,
  Collaborator,
  CollaboratorsResponse,
  CommitRequest,
  CommitResponse,
  FileAtResponse,
  FileChange,
  FilesResponse,
  HeadResponse,
  InvitationsResponse,
  InviteResponse,
  NotebookInvitation,
  NotebookRef,
  NotebookRepository,
  NotebookResponse,
  NotebooksResponse,
  RemoteFile,
  ShareRequest,
  ShareResponse,
  TakeDownShareRequest,
  TakeDownShareResponse,
  RemoteNotebook,
  RemoteVersion,
  SharedNotebooksErrorBody,
  SharedNotebooksErrorCode,
  VersionsResponse,
} from "./contract";
export { BLOBS_PER_REQUEST, MAX_CHANGES_PER_COMMIT, MAX_COMMIT_MESSAGE, routes } from "./contract";
