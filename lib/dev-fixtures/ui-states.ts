import { notePath, sanitizeFolderName, sanitizeTitle, trashPath, writeNote } from "@/lib/notebook-format";
import type { Collaborator, NotebookInvitation } from "@/lib/remote";
import type { UiStateName } from "./states";

/**
 * The data behind each state of the development-only toggle: a lived-in
 * notebook, the worst a member could put in it, none, one note and a
 * thousand. Pure data: notebooks as the files and commits GitHub would hold,
 * which `createFixtureRemote` serves to the sync engine.
 */

/** One commit of a fixture notebook: the files it writes (`null` deletes). */
export interface SeedCommit {
  message: string;
  /** ISO 8601. */
  date: string;
  author: string;
  files: Record<string, string | null>;
}

export interface FixtureNotebook {
  owner: string;
  repo: string;
  kind: "personal" | "shared";
  role: "owner" | "collaborator";
  /** ISO 8601: the notebook's first, empty commit. */
  created: string;
  /** Oldest first. */
  history: SeedCommit[];
  collaborators?: Collaborator[];
  invitations?: NotebookInvitation[];
}

export interface UiState {
  name: UiStateName;
  member: string;
  /** The personal notebook (`my-notes`) first, then shared ones. */
  notebooks: FixtureNotebook[];
  /** Invitations addressed to the member. */
  invitations: NotebookInvitation[];
  /** What the share page shows in this state. */
  sharedNote: { title: string; markdown: string; updated: string | null };
}

const DAY = 24 * 60 * 60 * 1000;

interface NoteSeed {
  title: string;
  folder?: string;
  body?: string;
  tags?: string[];
  /** Days before now; the note's `created` and `updated`. */
  age?: number;
  share?: string;
  /** Days before now it was moved to the Trash. */
  trashedDaysAgo?: number;
  /** A file written outside the app: no frontmatter at all. */
  bare?: boolean;
}

/** A deterministic note id from its title, shaped like a UUID. */
function idOf(seed: string): string {
  let hash = 2166136261;
  let hex = "";
  for (let round = 0; hex.length < 32; round++) {
    for (const char of `${round}:${seed}`) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619) >>> 0;
    hex += hash.toString(16).padStart(8, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function files(now: number, seeds: NoteSeed[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const seed of seeds) {
    const title = sanitizeTitle(seed.title);
    const folder = (seed.folder ?? "")
      .split("/")
      .filter(Boolean)
      .map((segment) => sanitizeFolderName(segment))
      .join("/");
    const body = seed.body ?? "";
    const path = notePath(folder, title);
    if (seed.bare) {
      out[path] = body;
      continue;
    }
    const stamp = new Date(now - (seed.age ?? 1) * DAY).toISOString();
    const trashed = seed.trashedDaysAgo === undefined ? null : new Date(now - seed.trashedDaysAgo * DAY).toISOString();
    const text = writeNote(body, {
      id: idOf(`${folder}/${title}`),
      tags: seed.tags ?? [],
      created: stamp,
      updated: stamp,
      share: seed.share ?? null,
      trashed,
    });
    out[trashed ? trashPath(path) : path] = text;
  }
  return out;
}

function personal(member: string, now: number, history: SeedCommit[]): FixtureNotebook {
  return {
    owner: member,
    repo: "my-notes",
    kind: "personal",
    role: "owner",
    created: new Date(now - 4 * 365 * DAY).toISOString(),
    history,
  };
}

const avatar = (login: string) => `https://avatars.githubusercontent.com/${encodeURIComponent(login)}`;
const at = (now: number, daysAgo: number) => new Date(now - daysAgo * DAY).toISOString();

// ---------------------------------------------------------------- Demo

function demo(member: string, now: number): UiState {
  const plan = (body: string) =>
    files(now, [{ title: "Plan", folder: "Projects/Garden", tags: ["home", "garden"], age: 20, body }]);
  const notes = files(now, [
    { title: "Welcome", body: "# Welcome\n\nNotes live as Markdown files in your **my-notes** repository.\n", age: 30 },
    { title: "Seeds to order", folder: "Projects/Garden", tags: ["garden"], body: "- Tomatoes\n- Basil\n- Runner beans\n", age: 12 },
    { title: "Q1 goals", folder: "Work/Quarterly planning", tags: ["work"], body: "1. Ship the new onboarding\n2. Hire a designer\n", age: 6 },
    { title: "Standup 15 Dec", folder: "Work/Meetings", tags: ["work", "meetings"], body: "Blocked on the API review.\n", age: 4 },
    { title: "Shakshuka", folder: "Recipes", tags: ["cooking"], body: "Peppers, tomatoes, eggs. 20 minutes.\n", age: 9 },
    { title: "Reading list", tags: ["books"], body: "- *The Overstory*\n- *Piranesi*\n", age: 3 },
    { title: "Lisbon trip", folder: "Travel", tags: ["travel"], body: "Tram 28 early, before the crowds.\n", age: 2 },
    { title: "Old shopping list", body: "Milk, bread.\n", age: 15, trashedDaysAgo: 3 },
  ]);
  const familyNotes = files(now, [
    { title: "Grandma's lasagne", tags: ["cooking"], body: "Béchamel, not ricotta.\n", age: 40 },
    { title: "Sunday roast", body: "Two hours at 180 °C.\n", age: 8 },
  ]);
  return {
    name: "demo",
    member,
    notebooks: [
      personal(member, now, [
        { message: "Add garden plan", date: at(now, 20), author: member, files: plan("Raised beds along the fence.\n") },
        { message: "Update Plan", date: at(now, 19.9), author: member, files: plan("Raised beds along the fence, cedar.\n") },
        { message: "Update Plan", date: at(now, 7), author: member, files: plan("Raised beds along the fence, cedar.\n\n- Compost in March\n") },
        { message: "Add notes", date: at(now, 2), author: member, files: notes },
      ]),
      {
        owner: "octo-sibling",
        repo: "family-recipes",
        kind: "shared",
        role: "collaborator",
        created: at(now, 60),
        history: [{ message: "Add recipes", date: at(now, 8), author: "octo-sibling", files: familyNotes }],
        collaborators: [
          { login: "octo-sibling", avatarUrl: avatar("octo-sibling"), role: "owner" },
          { login: member, avatarUrl: avatar(member), role: "collaborator" },
        ],
      },
    ],
    invitations: [],
    sharedNote: {
      title: "Lisbon trip",
      markdown: "Tram 28 early, before the crowds.\n\n- Pastéis de Belém\n- LX Factory on Sunday\n",
      updated: at(now, 2),
    },
  };
}

// ---------------------------------------------------------------- Worst case

/** 39 characters: the longest login GitHub allows. */
const LONGEST_LOGIN = "a-very-long-github-login-name-for-tests";
const OTHER_LONG_LOGIN = "another-maximum-length-login-1234567890";
/** 100 characters: the longest repository name GitHub allows. */
const LONGEST_REPO = "shared-notebook-for-the-northwind-industries-holdings-account-team-and-everyone-else-who-asked-for-it".slice(0, 100);

const LONG_TITLE =
  "Minutes of the quarterly planning meeting with the Northwind Industries Holdings account team, including follow-ups, open questions and the revised budget for the second half";
const LONG_FOLDER = "Work/Clients/Northwind Industries Holdings International Incorporated (EMEA region)";
const LONG_TAG = "a-tag-that-somebody-typed-without-any-spaces-x"; // 46 characters
const UNBREAKABLE = "IMG_20261219_235959_HDR_PORTRAIT_MODE_BURST_0001_COVER_FINAL_v2_reallyfinal_exported";
const MULTILINE_MESSAGE = [
  "Rewrite the budget section after the call with finance, who asked for every line item to be split by quarter and by region",
  "",
  "This also moves the hiring plan into its own section, fixes the totals in the summary table, and adds the open questions",
  "that came up at the end of the meeting, which nobody had time to answer.",
].join("\n");

function worstBody(revision: number): string {
  return [
    `Revision ${revision}.`,
    "",
    `Reach the team at northwind.industries.holdings.account.team.emea.region@very-long-subdomain.example-corporation.com or see https://example.com/a/very/long/path/that/never/breaks/because/it/has/no/spaces/at/all?with=query&and=more-parameters-${revision}`,
    "",
    UNBREAKABLE + UNBREAKABLE,
    "",
    "| Quarter | Region | Amount | Owner | Notes |",
    "| --- | --- | --- | --- | --- |",
    `| Q3 | EMEA | 1,234,567.89 | ${LONGEST_LOGIN} | ${UNBREAKABLE} |`,
    "",
    "```",
    `const aVeryLongLineOfCodeThatShouldScrollInsideItsBlockRatherThanWidenThePage = "${UNBREAKABLE}";`,
    "```",
    "",
  ].join("\n");
}

function worst(member: string, now: number): UiState {
  const longNote = (revision: number) =>
    files(now, [
      {
        title: LONG_TITLE,
        folder: LONG_FOLDER,
        tags: [
          LONG_TAG,
          "work",
          "northwind",
          "budget",
          "q3",
          "emea",
          "meetings",
          "follow-up",
          "日本語タグ",
          "🚀 launch",
          "مالية",
          "x",
        ],
        age: 3 * 365,
        body: worstBody(revision),
      },
    ]);

  // 52 versions over three years: editing sessions, a multi-line message, an empty one, an author who isn't the member.
  const history: SeedCommit[] = [];
  const span = 3 * 365;
  for (let revision = 1; revision <= 52; revision++) {
    const daysAgo = span - (span * (revision - 1)) / 52;
    const message =
      revision === 30 ? MULTILINE_MESSAGE : revision === 31 ? "" : revision % 7 === 0 ? `Update ${LONG_TITLE}` : "Update note";
    const author = revision % 5 === 0 ? LONGEST_LOGIN : member;
    history.push({ message, date: at(now, daysAgo), author, files: longNote(revision) });
  }

  const rest = files(now, [
    { title: "Compte rendu de la réunion trimestrielle", folder: "Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbauunterbeamtengesellschaft", tags: ["français"], body: "Prochaine réunion : jeudi.\n" },
    { title: "اجتماع الفريق الأسبوعي لمناقشة خطة المشروع والميزانية", folder: "ملاحظات العمل", tags: ["عمل"], body: "نناقش الخطة يوم الخميس.\n" },
    { title: "東京オフィスの四半期レビュー会議の議事録と次のステップについて", folder: "日本語のノート", tags: ["日本語タグ"], body: "次回は木曜日です。\n" },
    { title: "x", body: "x\n" },
    { title: "🎉🎉🎉 Launch party 🚀🚀🚀 checklist 👩‍👩‍👧‍👦👩‍👩‍👧‍👦", tags: ["🚀 launch"], body: "🎈🎈🎈\n" },
    { title: "Đặng Thị Ngọc Hân — ghi chú cuộc họp", folder: "Người", body: "Ghi chú.\n" },
    { title: UNBREAKABLE, folder: "Photos", body: `![${UNBREAKABLE}](https://example.com/${UNBREAKABLE}.jpg)\n` },
    { title: "Deep note", folder: "Archive/2026/12/19/Projects/Alpha/Beta/Gamma/Delta/Epsilon", body: "Ten folders down.\n" },
    { title: "Only note", folder: "Single", body: "The one note in its folder.\n" },
    { title: "Shared publicly", tags: ["public"], share: "AbCdEfGhIjKlMnOpQrStUv", body: "Anyone with the link can read this.\n" },
    { title: "Imported from elsewhere", bare: true, body: "" },
    { title: "Empty note", body: "" },
    // The Trash: a long title, a non-Latin one, and a whole folder.
    { title: `${LONG_TITLE} (old draft)`, folder: LONG_FOLDER, body: "Old draft.\n", trashedDaysAgo: 1 },
    { title: "مسودة قديمة", body: "\n", trashedDaysAgo: 29 },
    { title: "Inside a trashed folder", folder: "A folder deleted with everything in it, which has a long name too", body: "\n", trashedDaysAgo: 2 },
  ]);
  rest["An empty folder with a long name that nobody has put any notes in yet/.gitkeep"] = "";
  rest[trashPath("A folder deleted with everything in it, which has a long name too/.gitkeep")] = at(now, 2);

  const sharedNotes = files(now, [
    { title: "Agenda for the next all-hands with every team in the region", tags: ["meetings"], body: "TBD.\n" },
  ]);

  return {
    name: "worst",
    member,
    notebooks: [
      personal(member, now, [
        ...history,
        { message: "Add notes", date: at(now, 1), author: member, files: rest },
      ]),
      {
        owner: LONGEST_LOGIN,
        repo: LONGEST_REPO,
        kind: "shared",
        role: "collaborator",
        created: at(now, 400),
        history: [{ message: "Add agenda", date: at(now, 10), author: LONGEST_LOGIN, files: sharedNotes }],
        collaborators: [
          { login: LONGEST_LOGIN, avatarUrl: avatar(LONGEST_LOGIN), role: "owner" },
          { login: OTHER_LONG_LOGIN, avatarUrl: avatar(OTHER_LONG_LOGIN), role: "collaborator" },
          { login: member, avatarUrl: avatar(member), role: "collaborator" },
        ],
        invitations: [
          {
            id: 7,
            notebook: { owner: LONGEST_LOGIN, repo: LONGEST_REPO },
            invitee: OTHER_LONG_LOGIN,
            inviter: LONGEST_LOGIN,
            createdAt: at(now, 1),
            expired: false,
            markedAsNotebook: true,
          },
        ],
      },
    ],
    invitations: [
      {
        id: 8,
        notebook: { owner: OTHER_LONG_LOGIN, repo: LONGEST_REPO },
        invitee: member,
        inviter: OTHER_LONG_LOGIN,
        createdAt: at(now, 2),
        expired: false,
        markedAsNotebook: true,
      },
    ],
    sharedNote: { title: sanitizeTitle(LONG_TITLE), markdown: worstBody(52), updated: at(now, 1) },
  };
}

// ---------------------------------------------------------------- Empty, One, 1,000 notes

function empty(member: string, now: number): UiState {
  return {
    name: "empty",
    member,
    notebooks: [personal(member, now, [])],
    invitations: [],
    sharedNote: { title: "Untitled", markdown: "", updated: null },
  };
}

function one(member: string, now: number): UiState {
  return {
    name: "one",
    member,
    notebooks: [
      personal(member, now, [
        { message: "Add First note", date: at(now, 1), author: member, files: files(now, [{ title: "First note", tags: ["only"], body: "Just the one.\n" }]) },
      ]),
    ],
    invitations: [],
    sharedNote: { title: "First note", markdown: "Just the one.\n", updated: at(now, 1) },
  };
}

function thousand(member: string, now: number): UiState {
  const seeds: NoteSeed[] = [];
  for (let index = 1; index <= 1000; index++) {
    const folder = `Folder ${String(((index - 1) % 20) + 1).padStart(2, "0")}`;
    seeds.push({ title: `Note ${String(index).padStart(4, "0")}`, folder, tags: [`tag-${index % 10}`], body: `Note number ${index}.\n`, age: index / 10 });
  }
  return {
    name: "thousand",
    member,
    notebooks: [personal(member, now, [{ message: "Add 1,000 notes", date: at(now, 1), author: member, files: files(now, seeds) }])],
    invitations: [],
    sharedNote: { title: "Note 0001", markdown: "Note number 1.\n", updated: at(now, 1) },
  };
}

const builders: Record<UiStateName, (member: string, now: number) => UiState> = { demo, worst, empty, one, thousand };

/** The fixture for `name`, for `member`, with dates relative to `now` (so nothing in the Trash is old enough to purge). */
export function uiState(name: UiStateName, { member, now = Date.now() }: { member: string; now?: number }): UiState {
  return builders[name](member, now);
}
