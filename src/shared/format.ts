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

const FILE_ERRORS: Array<{ code: RegExp; fr: string; en: string }> = [
  { code: /\bENOSPC\b|No space left on device/i,
    fr: 'le disque est plein (libérez de la place)',
    en: 'the disk is full (free up some space)' },
  { code: /\b(EACCES|EPERM|EBUSY|EROFS)\b/,
    fr: 'accès refusé (le fichier est peut-être ouvert dans un autre programme)',
    en: 'access denied (the file may be open in another program)' },
  { code: /\b(ENOENT|ENODEV|ENXIO|EIO)\b/,
    fr: 'fichier ou dossier introuvable (vérifiez que la clé USB ou le disque est bien branché)',
    en: 'file or folder not found (check that the USB stick or drive is plugged in)' },
];

/** What a file system error means, as a phrase to put after a colon; null if it is not one. */
export function fileErrorReason(raw: string, lang: AppLanguage): string | null {
  return FILE_ERRORS.find(e => e.code.test(raw))?.[lang] ?? null;
}
