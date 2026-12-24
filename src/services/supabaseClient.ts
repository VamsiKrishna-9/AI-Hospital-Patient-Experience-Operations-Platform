/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createClient, SupabaseClient, AuthChangeEvent, Session } from '@supabase/supabase-js';

let client: SupabaseClient | null = null;
let initPromise: Promise<SupabaseClient | null> | null = null;
let resolvedProjectHost: string | null = null;

function isValidPublicUrl(value?: string | null): value is string {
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

function isValidPublicKey(value?: string | null): value is string {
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

function readStaticViteConfig(): { url: string | null; anonKey: string | null } {
  // Static property reads allow Vite to inline build-time VITE_* variables cleanly
  const rawUrl = import.meta.env?.VITE_SUPABASE_URL as string | undefined;
  const rawAnon = import.meta.env?.VITE_SUPABASE_ANON_KEY as string | undefined;
  return {
    url: isValidPublicUrl(rawUrl) ? rawUrl.trim() : null,
    anonKey: isValidPublicKey(rawAnon) ? rawAnon.trim() : null,
  };
}

export const getSupabaseBrowserClient = async (): Promise<SupabaseClient | null> => {
  if (client) return client;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const staticCfg = readStaticViteConfig();
    let url = staticCfg.url;
    let anon = staticCfg.anonKey;

    if (!url || !anon) {
      try {
        const configEndpoint =
          typeof window !== 'undefined' ? '/api/config' : 'http://localhost:3000/api/config';
        const res = await fetch(configEndpoint);
        const data = await res.json().catch(() => ({}));
        if (
          data?.success &&
          isValidPublicUrl(data?.supabaseUrl) &&
          isValidPublicKey(data?.supabaseAnonKey)
        ) {
          url = data.supabaseUrl.trim();
          anon = data.supabaseAnonKey.trim();
        }
      } catch (err) {
        console.warn('Failed to fetch public Supabase config from /api/config:', err);
      }
    }

    if (url && anon) {
      try {
        client = createClient(url, anon, {
          auth: {
            flowType: 'pkce',
            persistSession: true,
            autoRefreshToken: true,
            detectSessionInUrl: false,
          },
        });
        try {
          resolvedProjectHost = new URL(url).host;
        } catch {
          resolvedProjectHost = null;
        }
      } catch (err) {
        console.error('Failed to create Supabase browser client instance:', err);
      }
    }

    if (!client) {
      // Allow re-attempt if configuration was temporarily missing
      initPromise = null;
    }

    return client;
  })();

  return initPromise;
};

export const isSupabaseConfigured = async (): Promise<boolean> => {
  const cli = await getSupabaseBrowserClient();
  return Boolean(cli);
};

export const getSupabaseClientStatus = async (): Promise<{
  configured: boolean;
  projectHost: string | null;
}> => {
  const cli = await getSupabaseBrowserClient();
  return {
    configured: Boolean(cli),
    projectHost: cli ? resolvedProjectHost : null,
  };
};

export const supabase = {
  auth: {
    signInWithOAuth: async (options: {
      provider: 'google';
      options?: {
        redirectTo?: string;
        skipBrowserRedirect?: boolean;
        queryParams?: Record<string, string>;
      };
    }) => {
      const cli = await getSupabaseBrowserClient();
      if (!cli) {
        return {
          data: { provider: options.provider, url: null },
          error: {
            name: 'SupabaseNotConfiguredError',
            message:
              'Supabase is not configured. Please configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY (or server SUPABASE_URL and SUPABASE_ANON_KEY) to enable Google Sign-In.',
            isUnconfigured: true,
          },
        };
      }
      return cli.auth.signInWithOAuth(options);
    },
    getSession: async () => {
      const cli = await getSupabaseBrowserClient();
      if (!cli) return { data: { session: null }, error: null };
      return cli.auth.getSession();
    },
    exchangeCodeForSession: async (code: string) => {
      const cli = await getSupabaseBrowserClient();
      if (!cli) {
        return {
          data: { session: null, user: null },
          error: {
            name: 'SupabaseNotConfiguredError',
            message: 'Supabase client is not configured.',
          },
        };
      }
      return cli.auth.exchangeCodeForSession(code);
    },
    getUser: async (jwt?: string) => {
      const cli = await getSupabaseBrowserClient();
      if (!cli) {
        return {
          data: { user: null },
          error: { name: 'SupabaseNotConfiguredError', message: 'Supabase client is not configured.' },
        };
      }
      return cli.auth.getUser(jwt);
    },
    refreshSession: async () => {
      const cli = await getSupabaseBrowserClient();
      if (!cli) {
        return {
          data: { session: null, user: null },
          error: { name: 'SupabaseNotConfiguredError', message: 'Supabase client is not configured.' },
        };
      }
      return cli.auth.refreshSession();
    },
    setSession: async (currentSession: { access_token: string; refresh_token: string }) => {
      const cli = await getSupabaseBrowserClient();
      if (!cli) {
        return {
          data: { session: null, user: null },
          error: { name: 'SupabaseNotConfiguredError', message: 'Supabase client is not configured.' },
        };
      }
      return cli.auth.setSession(currentSession);
    },
    signOut: async (options?: { scope?: 'global' | 'local' | 'others' }) => {
      const cli = await getSupabaseBrowserClient();
      if (!cli) return { error: null };
      return cli.auth.signOut(options);
    },
    onAuthStateChange: (
      callback: (event: AuthChangeEvent, session: Session | null) => void
    ) => {
      let unsubscribed = false;
      let realSubscription: { unsubscribe: () => void } | null = null;

      getSupabaseBrowserClient().then((cli) => {
        if (!cli || unsubscribed) return;
        const { data } = cli.auth.onAuthStateChange(callback);
        if (unsubscribed) {
          data?.subscription?.unsubscribe();
        } else {
          realSubscription = data?.subscription || null;
        }
      });

      return {
        data: {
          subscription: {
            unsubscribe: () => {
              unsubscribed = true;
              if (realSubscription) {
                realSubscription.unsubscribe();
                realSubscription = null;
              }
            },
          },
        },
      };
    },
  },
};
