import { z } from 'zod';

export const nonempty = z.string().refine((value) => value.trim().length > 0, 'Must not be empty');
export const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
