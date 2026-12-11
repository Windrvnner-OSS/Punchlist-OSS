import { failedWith } from '../domain/result';

export const requestFailed = (error: unknown) => failedWith('The Punchlist host request failed', error);
