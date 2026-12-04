import type { State } from '../app/state';
import { useStore } from './hooks';
import { Icon } from './icons';
import { SearchBox } from './search';

export function RailTools({ compact, palette }: { compact: boolean; palette: State['ui']['palette'] }) {
  const store = useStore();
  if (!compact) return <SearchBox />;
  return <>
    {palette && <SearchBox float />}
    <div class="rtools">
      <button type="button" class="railx" id="rt-search" aria-label="Search" title="Search (Ctrl K)"
        onMouseDown={(event) => event.preventDefault()} onClick={() => store.ui({ palette: !store.get().ui.palette })}>
        <Icon name="search" size={15} sw={2} />
      </button>
      <button type="button" class="railx" id="rt-settings" aria-label="Settings" title="Settings" aria-haspopup="dialog"
        onClick={() => store.ui({ settings: true })}><Icon name="gear" size={15} /></button>
    </div>
  </>;
}
