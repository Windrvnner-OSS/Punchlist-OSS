import { useState } from 'preact/hooks';

/** Start-up failed for a reason other than a lost connection (which the offline bar covers): say what, and offer Retry. */
export function BootFailed({ message, retry }: { message: string; retry: () => void | Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <div class="home firstrun" role="alert">
      <div class="center">
        <h1 class="ttl">Punchlist couldn’t start</h1>
        <p class="fr-line" id="boot-error">
          {message}{' '}
          <button
            type="button"
            class="linkb"
            id="boot-retry"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try { await retry(); } finally { setBusy(false); }
            }}
          >
            Retry
          </button>
        </p>
      </div>
    </div>
  );
}
