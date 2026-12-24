import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().positive().default(8080),
  DENTALLY_API_BASE: z.string().url(),
  DENTALLY_AUDIENCE: z.string().url(),
  DENTALLY_API_VERSION: z.string().default('2026-01-01'),
  DENTALLY_CLIENT_ID: z.string().min(1),
  DENTALLY_CLIENT_SECRET: z.string().min(1),
  DENTALLY_PRACTICE_ID: z.string().uuid(),
  MCP_BEARER_TOKEN: z.string().min(32),
  ALLOW_WRITES: z.enum(['true', 'false']).default('false'),
  BOOKING_DRAFT_TTL_SECONDS: z.coerce.number().int().min(60).max(1800).default(600)
});

export const config = schema.parse(process.env);
export const writesEnabled = config.ALLOW_WRITES === 'true';
