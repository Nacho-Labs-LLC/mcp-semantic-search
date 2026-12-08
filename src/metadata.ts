import { z } from 'zod';

const MAX_LENGTH = 1_000_000;
const MAX_ITEMS = 100;
const valueSchema = z.union([
  z.string().max(MAX_LENGTH),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(MAX_LENGTH)).max(MAX_ITEMS),
]);
const reserved: Record<string, z.ZodType> = {
  timestamp: z.number().int().min(-8_640_000_000_000_000).max(8_640_000_000_000_000),
  tags: z.array(z.string().max(MAX_LENGTH)).max(MAX_ITEMS),
  kind: z.string().max(MAX_LENGTH),
  parentId: z.string().max(MAX_LENGTH),
  chunkIndex: z.number().int().nonnegative(),
};

/** Validate both tool paths before any embedding or persistent mutation. Custom
 * primitive/string-array fields remain supported, with a bounded total payload. */
export const metadataSchema = z.record(z.string().max(256), valueSchema).superRefine((metadata, ctx) => {
  if (Object.keys(metadata).length > MAX_ITEMS || JSON.stringify(metadata).length > MAX_LENGTH) {
    ctx.addIssue({ code: 'custom', message: 'Metadata exceeds 100 fields or 1000000 serialized characters' });
  }
  for (const [key, schema] of Object.entries(reserved)) {
    if (Object.hasOwn(metadata, key) && !schema.safeParse(metadata[key]).success) {
      ctx.addIssue({ code: 'custom', path: [key], message: `Invalid reserved metadata field: ${key}` });
    }
  }
});
