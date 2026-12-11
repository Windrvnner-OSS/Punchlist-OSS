import { z } from 'zod';

export const ISO = z.string().min(20); // full ISO 8601 timestamp
