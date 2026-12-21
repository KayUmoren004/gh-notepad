"use client";

import { createContext, use } from "react";

/**
 * Whether this deployment can publish share links (`sharingAvailable` in
 * `lib/share-store`, read on the server): a production deployment without
 * Vercel Blob can't, and the share dialog says so instead of making links
 * that would stop working. Available unless a provider says otherwise.
 */
const SharingAvailable = createContext(true);

export const SharingAvailableProvider = SharingAvailable.Provider;

export function useSharingAvailable(): boolean {
  return use(SharingAvailable);
}
