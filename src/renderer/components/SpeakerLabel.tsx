import React, { useState, useRef } from 'react';
import { useI18n } from '../hooks/useI18n';
import RenameButton from './RenameButton';

interface Props {
  displayName: string;
  onRename: (name: string) => void;
  onSeek: () => void;
}

export default function SpeakerLabel({ displayName, onRename, onSeek }: Props): React.ReactElement {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(displayName);
  const inputRef = useRef<HTMLInputElement>(null);

  const startEdit = () => {
    setValue(displayName);
    setEditing(true);
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  const commit = () => {
    setEditing(false);
    const trimmed = value.trim();
    if (trimmed && trimmed !== displayName) onRename(trimmed);
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        className="speaker-rename-input"
        value={value}
        onChange={e => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={e => {
          if (e.key === 'Enter') commit();
          if (e.key === 'Escape') setEditing(false);
        }}
        aria-label={t('rename_input_label')}
      />
    );
  }

  return (
    <span className="speaker-label">
      <span
        className="speaker-name"
        onClick={onSeek}
        onDoubleClick={startEdit}
        title={t('transcript_seek')}
        role="button"
        tabIndex={0}
        onKeyDown={e => (e.key === 'Enter' || e.key === ' ') && onSeek()}
        aria-label={`${displayName} — ${t('transcript_seek')}`}
      >
        {displayName}
      </span>
      <RenameButton label={t('transcript_rename_speaker')} onClick={startEdit} />
    </span>
  );
}
