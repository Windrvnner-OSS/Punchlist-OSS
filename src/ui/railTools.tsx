import { useStore } from './hooks';
import { Icon } from './icons';

/** The rail's own tools: Settings, shown while the rail is folded to its tool column. */
export function RailTools({ compact }: { compact: boolean }) {
  const store = useStore();
  if (!compact) return null;
  return (
    <div class="rtools">
      <button type="button" class="railx" id="rt-settings" aria-label="Settings" title="Settings" aria-haspopup="dialog"
        onClick={() => store.ui({ settings: true })}><Icon name="gear" size={15} /></button>
    </div>
  );
}
