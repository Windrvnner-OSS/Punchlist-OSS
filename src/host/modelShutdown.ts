import type { TokenHolder } from '../backend/signInToken';

/**
 * Ends the host's model work at shutdown (#2009): the host's stop fires, sign-in waits are released, and a renewal
 * already sent finishes and saves its token before ownership passes to the next host.
 */
export async function endModelWork(parts: {
  signin: { close(): void };
  holder: Pick<TokenHolder, 'giveUp'>;
  finishRenewal: () => Promise<unknown>;
  stopHost: () => void;
}): Promise<void> {
  // The stop fires first, so a wait the release ends reads the stop that came before it as its cause.
  parts.stopHost();
  parts.signin.close();
  parts.holder.giveUp();
  await parts.finishRenewal();
}
