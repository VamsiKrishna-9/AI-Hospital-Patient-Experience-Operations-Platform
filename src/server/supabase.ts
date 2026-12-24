/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js';

// Sanitize connection error messages to prevent credential leakage
export function sanitizeError(err: any): string {
  if (!err) return 'Unknown error';
  const str = typeof err === 'string' ? err : err?.message || String(err);
  return str
    .replace(/(password|passwd|pwd)=[^\s&;]+/gi, '$1=******')
    .replace(/\/\/[^:/@\s]+:[^/@\s]+@/g, '//***:***@');
}

export interface SupabaseConfig {
  configured: boolean;
  supabaseUrl: string | null;
  hasServiceRoleKey: boolean;
  hasAnonKey: boolean;
}

export function isValidSupabaseUrl(value?: string | null): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (
    trimmed.includes('[PROJECT_REF]') ||
    trimmed.includes('example.com') ||
    trimmed.includes('your-')
  ) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function isValidSupabaseKey(value?: string | null): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (trimmed.length < 20) return false;
  if (
    trimmed.includes('your-') ||
    trimmed.includes('[PROJECT_REF]') ||
    trimmed.includes('placeholder')
  ) {
    return false;
  }
  return true;
}

function resolveServerSupabaseUrl(): string | null {
  const candidates = [process.env.SUPABASE_URL, process.env.VITE_SUPABASE_URL];
  for (const c of candidates) {
    if (isValidSupabaseUrl(c)) return c.trim();
  }
  return null;
}

function resolveServerSupabaseAnonKey(): string | null {
  const candidates = [process.env.SUPABASE_ANON_KEY, process.env.VITE_SUPABASE_ANON_KEY];
  for (const c of candidates) {
    if (isValidSupabaseKey(c)) return c.trim();
  }
  return null;
}

function resolveServerSupabaseServiceKey(): string | null {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return isValidSupabaseKey(key) ? key.trim() : null;
}

export function getPublicSupabaseConfig(): {
  configured: boolean;
  supabaseUrl: string | null;
  supabaseAnonKey: string | null;
} {
  const supabaseUrl = resolveServerSupabaseUrl();
  const supabaseAnonKey = resolveServerSupabaseAnonKey();
  return {
    configured: Boolean(supabaseUrl && supabaseAnonKey),
    supabaseUrl,
    supabaseAnonKey,
  };
}

// Read configuration strictly from server-side environment variables (with safe URL/anon fallback)
export function getSupabaseConfig(): SupabaseConfig {
  const supabaseUrl = resolveServerSupabaseUrl();
  const serviceRoleKey = resolveServerSupabaseServiceKey();
  const anonKey = resolveServerSupabaseAnonKey();

  return {
    configured: Boolean(supabaseUrl && serviceRoleKey),
    supabaseUrl,
    hasServiceRoleKey: Boolean(serviceRoleKey),
    hasAnonKey: Boolean(anonKey),
  };
}

let adminClient: SupabaseClient | null = null;
let anonClient: SupabaseClient | null = null;

export function getSupabaseAdmin(): SupabaseClient | null {
  const config = getSupabaseConfig();
  const serviceRoleKey = resolveServerSupabaseServiceKey();
  if (!config.configured || !config.supabaseUrl || !serviceRoleKey) return null;

  if (!adminClient) {
    adminClient = createClient(config.supabaseUrl, serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
  }
  return adminClient;
}

export function getSupabaseAnon(): SupabaseClient | null {
  const supabaseUrl = resolveServerSupabaseUrl();
  const anonKey = resolveServerSupabaseAnonKey();
  if (!supabaseUrl || !anonKey) return null;

  if (!anonClient) {
    anonClient = createClient(supabaseUrl, anonKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
  }
  return anonClient;
}

/**
 * Creates a client scoped with a specific user's JWT token
 * ensuring requests execute under that user's identity and RLS policies.
 */
export function getSupabaseUserClient(token: string): SupabaseClient | null {
  const supabaseUrl = resolveServerSupabaseUrl();
  const anonKey = resolveServerSupabaseAnonKey();
  if (!supabaseUrl || !anonKey) return null;

  return createClient(supabaseUrl, anonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
}

/**
 * Real database connectivity probe against existing canonical tables.
 * Returns true ONLY if a real query succeeds.
 */
export async function testSupabaseConnection(): Promise<{
  connected: boolean;
  message: string;
  error?: string;
}> {
  const config = getSupabaseConfig();

  if (!config.configured) {
    return {
      connected: false,
      message: 'Supabase PostgreSQL credentials pending configuration.',
      error: 'Environment variables SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are not configured.',
    };
  }

  const client = getSupabaseAdmin();
  if (!client) {
    return {
      connected: false,
      message: 'Failed to initialize Supabase administrative client.',
      error: 'Client initialization failed.',
    };
  }

  try {
    // Probe the authoritative public.app_users table with timeout protection
    const probePromise = client
      .from('app_users')
      .select('id', { count: 'exact', head: true });

    const timeoutPromise = new Promise<{ data: null; count: null; error: { message: string } }>((_, reject) => {
      setTimeout(() => reject(new Error('Supabase connection probe timed out after 3500ms')), 3500);
    });

    const { error } = (await Promise.race([probePromise, timeoutPromise])) as any;

    if (error) {
      return {
        connected: false,
        message: `Supabase connection probe failed: ${sanitizeError(error.message)}`,
        error: sanitizeError(error.message),
      };
    }

    return {
      connected: true,
      message: 'Connected to Supabase PostgreSQL database.',
    };
  } catch (err: any) {
    return {
      connected: false,
      message: `Database connection error: ${sanitizeError(err)}`,
      error: sanitizeError(err),
    };
  }
}
