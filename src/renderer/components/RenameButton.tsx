import React from 'react';

/** The visible way to rename something; double-clicking the name still works. */
export default function RenameButton({ label, onClick }: { label: string; onClick: () => void }): React.ReactElement {
  return (
    <button
      type="button"
      className="rename-btn"
      onClick={e => { e.stopPropagation(); onClick(); }}
      aria-label={label}
      title={label}
    >
      ✎
    </button>
  );
}
