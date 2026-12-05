/**
 * The drop zone: it takes a dropped file and lights up while a file is dragged over it. Every drop zone shows the
 * import icon above its words (design.md, drop areas).
 */
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { Icon } from './icons';

/**
 * The drop zone: its words and the "choose a file…" button come in as children. `compact` is the one-line area
 * under a list, with the icon at 16px before its words (Folders). `onDrop` takes the whole drop, for folders,
 * in place of `onFile`.
 */
export function DropZone({ id, onFile, onDrop, compact, children }: {
  id: string;
  onFile?: (file: File) => void;
  onDrop?: (e: DragEvent) => void;
  compact?: boolean;
  children: ComponentChildren;
}) {
  const [over, setOver] = useState(false);
  const dragOver = (e: DragEvent) => {
    e.preventDefault();
    setOver(true);
  };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOver(false);
    if (onDrop) {
      onDrop(e);
      return;
    }
    const file = e.dataTransfer?.files[0];
    if (file) onFile?.(file);
  };
  const leave = () => setOver(false);
  return (
    <div class={`dropzone${over ? ' over' : ''}${compact ? ' row' : ''}`}
      id={id} onDragOver={dragOver} onDragLeave={leave} onDrop={drop}>
      <Icon name="import" size={compact ? 16 : 20} />
      <div>{children}</div>
    </div>
  );
}
