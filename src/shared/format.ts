/** Text formatting that must read the same in the app, its documents and its dialogs. */

export type AppLanguage = 'fr' | 'en';

/**
 * How an unrenamed speaker is shown. The stored label ("Speaker A", or
 * "Chunk 0 – Speaker 1" for split recordings) is a database key and stays in English.
 */
export function speakerName(label: string, lang: AppLanguage): string {
  if (lang !== 'fr') return label;
  return label
    .replace(/^Chunk (\d+) – /, (_m, index: string) => `Partie ${Number(index) + 1} – `)
    .replace(/(^|– )Speaker (?=\S+$)/, '$1Intervenant ');
}

/** Follows the app's language, not the one Windows happens to be set to. */
export function formatDateTime(timestamp: number, lang: AppLanguage): string {
  return new Date(timestamp).toLocaleString(lang === 'fr' ? 'fr-FR' : undefined, {
    day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}
