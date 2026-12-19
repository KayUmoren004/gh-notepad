/**
 * Source mode's second entry (see `index.ts`): what only the editor component
 * needs, loaded on demand with it so CodeMirror and the merge stay out of the
 * chunk every note editor loads.
 */
export { mergeIncoming } from "./merge";
export { sourceTheme } from "./theme";
