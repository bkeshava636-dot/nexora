/**
 * Lightweight version counter for invalidating the AI assistant's in-memory
 * catalog cache immediately whenever site content is created, updated, or deleted.
 */
let aiCacheVersion = 0;

export function getAiCacheVersion(): number {
  return aiCacheVersion;
}

export function invalidateAiCatalogCache(): void {
  aiCacheVersion += 1;
}
