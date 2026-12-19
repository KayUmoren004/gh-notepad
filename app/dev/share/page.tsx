import type { Metadata } from "next";
import { cookies } from "next/headers";
import { SharedNoteView } from "@/components/share/shared-note-view";
import { uiState } from "@/lib/dev-fixtures";
import { UI_STATE_COOKIE } from "@/lib/dev-fixtures/gate";
import { isUiStateName } from "@/lib/dev-fixtures/states";
import { renderShareHtml } from "@/lib/share";

export const metadata: Metadata = { title: "Share page" };

/**
 * The share page's layout with the data toggle's current fixture state (the
 * `dev-ui-state` cookie, or `?state=`; Demo data by default), rendered the way
 * publishing renders a note. Where a fixture's Share dialog links to.
 */
export default async function ShareDevPage({ searchParams }: PageProps<"/dev/share">) {
  const { state: param } = await searchParams;
  const cookie = (await cookies()).get(UI_STATE_COOKIE)?.value;
  const state = isUiStateName(param) ? param : isUiStateName(cookie) ? cookie : "demo";
  const { sharedNote } = uiState(state, { member: "dev" });
  const { html } = renderShareHtml(sharedNote.markdown, { attachmentSrc: () => null });
  return <SharedNoteView title={sharedNote.title} html={html} updated={sharedNote.updated} />;
}
