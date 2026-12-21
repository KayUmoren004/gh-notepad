/**
 * The world end-to-end tests run in: the app (a production build) and the
 * fake GitHub it is pointed at, each on its own port. `E2E_APP_PORT` and
 * `E2E_FAKE_GITHUB_PORT` move them, so checkouts side by side don't reuse
 * each other's servers.
 */

export const appUrl = `http://localhost:${process.env.E2E_APP_PORT ?? 3100}`;
export const fakeGitHubUrl = `http://localhost:${process.env.E2E_FAKE_GITHUB_PORT ?? 4010}`;

/** GitHub logins with a known place at the access gate. */
export const members = {
  owner: "octo-owner",
  allowed: "octo-member",
  /** Not on the allow list: gets the invite-only screen. */
  stranger: "octo-stranger",
} as const;

/**
 * Strangers (not on the allow list) the owner invites, one per test and Playwright project: `pending` to a
 * notebook, `notANotebook` to some other repository.
 */
export const invitees: Record<"pending" | "notANotebook", Record<string, string>> = {
  pending: { desktop: "octo-invitee-desktop", phone: "octo-invitee-phone" },
  notANotebook: { desktop: "octo-coder-desktop", phone: "octo-coder-phone" },
};

/** Allowed members whose personal notebooks are seeded with v1 data, one per Playwright project. */
export const v1Members: Record<string, string> = {
  desktop: "octo-v1-desktop",
  phone: "octo-v1-phone",
};

/**
 * Allowed members whose personal notebooks the app shell specs seed, one set
 * per Playwright project: `tree` holds a few nested folders, `big` over a
 * thousand notes with worst-case titles.
 */
export const shellMembers: Record<string, { tree: string; big: string }> = {
  desktop: { tree: "octo-tree-desktop", big: "octo-big-desktop" },
  phone: { tree: "octo-tree-phone", big: "octo-big-phone" },
};

/**
 * Allowed members whose personal notebooks the tags spec seeds with tagged
 * notes: one per test and Playwright project, since each test changes them.
 */
export const tagMembers: Record<string, { field: string; filter: string; layout: string }> = {
  desktop: { field: "octo-tags-field-desktop", filter: "octo-tags-filter-desktop", layout: "octo-tags-layout-desktop" },
  phone: { field: "octo-tags-field-phone", filter: "octo-tags-filter-phone", layout: "octo-tags-layout-phone" },
};

/**
 * Allowed members whose personal notebooks the search specs seed, one set per
 * Playwright project: `notes` a few notes with words to find, `big` over a
 * thousand notes to type against, `typeAhead` a note typed at as the palette opens,
 * `dialogTypeAhead` a note typed at as a dialog opens from the palette.
 */
export const searchMembers: Record<string, { notes: string; big: string; typeAhead: string; dialogTypeAhead: string; paletteKeys: string }> = {
  desktop: {
    notes: "octo-search-desktop",
    big: "octo-search-big-desktop",
    typeAhead: "octo-search-typeahead-desktop",
    dialogTypeAhead: "octo-search-dialog-typeahead-desktop",
    paletteKeys: "octo-search-palette-keys-desktop",
  },
  phone: {
    notes: "octo-search-phone",
    big: "octo-search-big-phone",
    typeAhead: "octo-search-typeahead-phone",
    dialogTypeAhead: "octo-search-dialog-typeahead-phone",
    paletteKeys: "octo-search-palette-keys-phone",
  },
};

/**
 * Two allowed members per Playwright project who share a browser in the sign-out
 * flows, so their notebooks are theirs alone. Neither login starts with the
 * other's: the fake's account chooser is searched by name.
 */
/** Allowed members whose personal notebooks the folder specs reorganise, one per Playwright project. */
export const folderMembers: Record<string, string> = {
  desktop: "octo-folders-desktop",
  phone: "octo-folders-phone",
};

export const signOutMembers: Record<string, { first: string; second: string }> = {
  desktop: { first: "octo-signout-one-desktop", second: "octo-signout-two-desktop" },
  phone: { first: "octo-signout-one-phone", second: "octo-signout-two-phone" },
};

/**
 * Allowed members whose personal notebooks the Trash spec deletes from and
 * restores to: one per test and Playwright project, since each test changes them.
 */
export const trashMembers: Record<string, { undo: string; view: string; swipe: string }> = {
  desktop: { undo: "octo-trash-undo-desktop", view: "octo-trash-view-desktop", swipe: "octo-trash-swipe-desktop" },
  phone: { undo: "octo-trash-undo-phone", view: "octo-trash-view-phone", swipe: "octo-trash-swipe-phone" },
};

/**
 * Allowed members whose personal notebooks one spec writes uniquely named notes to and then finds again in the
 * notebook tree, one per spec and Playwright project. The tree renders only the rows in view, so a notebook every
 * spec wrote to would grow, over a full run, until the note a test looks for was scrolled out of its reach.
 */
export const notebookMembers = {
  notes: { desktop: "octo-notes-desktop", phone: "octo-notes-phone" },
  sync: { desktop: "octo-sync-desktop", phone: "octo-sync-phone" },
  attachments: { desktop: "octo-attachments-desktop", phone: "octo-attachments-phone" },
  sourceMode: { desktop: "octo-source-desktop", phone: "octo-source-phone" },
  history: { desktop: "octo-history-desktop", phone: "octo-history-phone" },
} satisfies Record<string, Record<string, string>>;

/** Allowed members whose notes the share link spec publishes, one per Playwright project. */
export const shareMembers: Record<string, string> = {
  desktop: "octo-share-desktop",
  phone: "octo-share-phone",
};

/**
 * Allowed members for the share spec's copied note, one pair per Playwright
 * project: `theirs` publishes a link, `mine` has a note carrying its id.
 */
export const copiedShareMembers: Record<string, { mine: string; theirs: string }> = {
  desktop: { mine: "octo-copied-desktop", theirs: "octo-theirs-desktop" },
  phone: { mine: "octo-copied-phone", theirs: "octo-theirs-phone" },
};

/**
 * Allowed members whose personal notebooks the title spec uses, one per
 * Playwright project, so a re-title of a fresh note there is its own doing.
 */
export const titleMembers: Record<string, string> = {
  desktop: "octo-title-desktop",
  phone: "octo-title-phone",
};

/** Allowed members whose session the sign-in-again spec takes away, one per Playwright project. */
export const signInAgainMembers: Record<string, string> = {
  desktop: "octo-again-desktop",
  phone: "octo-again-phone",
};

/** Allowed members whose personal notebooks the motion spec opens menus, dialogs and panels in, one per Playwright project. */
export const motionMembers: Record<string, string> = {
  desktop: "octo-motion-desktop",
  phone: "octo-motion-phone",
};

const oauthApp = {
  GITHUB_CLIENT_ID: "e2e-client-id",
  GITHUB_CLIENT_SECRET: "e2e-client-secret",
};

/** Environment for `npm run fake-github`. */
export const fakeGitHubEnv = {
  ...oauthApp,
  FAKE_GITHUB_PORT: new URL(fakeGitHubUrl).port,
  FAKE_GITHUB_CALLBACK_URL: `${appUrl}/api/auth/callback`,
};

/** Environment for the app under test. */
export const appEnv = {
  ...oauthApp,
  NEXT_PUBLIC_APP_URL: appUrl,
  SESSION_SECRET: "e2e-session-secret-that-is-at-least-32-characters",
  OWNER_GITHUB_USER: members.owner,
  ALLOWED_GITHUB_USERS: [
    members.allowed,
    ...Object.values(v1Members),
    ...Object.values(shellMembers).flatMap(({ tree, big }) => [tree, big]),
    ...Object.values(tagMembers).flatMap(({ field, filter, layout }) => [field, filter, layout]),
    ...Object.values(searchMembers).flatMap(({ notes, big, typeAhead, dialogTypeAhead, paletteKeys }) => [notes, big, typeAhead, dialogTypeAhead, paletteKeys]),
    ...Object.values(folderMembers),
    ...Object.values(signOutMembers).flatMap(({ first, second }) => [first, second]),
    ...Object.values(titleMembers),
    ...Object.values(shareMembers),
    ...Object.values(copiedShareMembers).flatMap(({ mine, theirs }) => [mine, theirs]),
    ...Object.values(trashMembers).flatMap(({ undo, view, swipe }) => [undo, view, swipe]),
    ...Object.values(notebookMembers).flatMap((perProject) => Object.values(perProject)),
    ...Object.values(motionMembers),
    ...Object.values(signInAgainMembers),
  ].join(","),
  GITHUB_API_BASE_URL: fakeGitHubUrl,
  GITHUB_OAUTH_BASE_URL: fakeGitHubUrl,
  // Serves the component pages under /dev (the rich text mode harness) from the production build.
  ENABLE_DEV_ROUTES: "1",
};
