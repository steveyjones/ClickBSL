import type { Session } from '@supabase/supabase-js';
import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { supabase } from './supabase';

export type Role = 'client' | 'booker' | 'interpreter' | 'ops' | 'finance' | 'admin';
export type Person = {
  id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  roles: Role[];
  on_demand_online: boolean | null;
  professions?: ('interpreter' | 'csw')[] | null;
  contact_preference?: string | null;
};

type Ctx = {
  session: Session | null;
  person: Person | null;
  loading: boolean;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
  isClient: boolean;
  isInterpreter: boolean;
  isStaff: boolean;
};

const SessionCtx = createContext<Ctx>({} as Ctx);

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [person, setPerson] = useState<Person | null>(null);
  const [loading, setLoading] = useState(true);

  const loadPerson = useCallback(async (s: Session | null) => {
    if (!s) { setPerson(null); return; }
    const sel = 'id,first_name,last_name,email,phone,roles,on_demand_online,professions,contact_preference';
    let { data } = await supabase.from('people').select(sel).eq('auth_user_id', s.user.id).maybeSingle();
    if (!data) {
      // First sign-in: link an existing record by email, or create a client profile.
      await supabase.rpc('ensure_profile', {});
      ({ data } = await supabase.from('people').select(sel).eq('auth_user_id', s.user.id).maybeSingle());
    }
    setPerson((data as Person) ?? null);
  }, []);

  useEffect(() => {
    supabase.auth.getSession().then(async ({ data }) => {
      setSession(data.session);
      await loadPerson(data.session);
      setLoading(false);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => {
      setSession(s);
      loadPerson(s);
    });
    return () => sub.subscription.unsubscribe();
  }, [loadPerson]);

  const roles = person?.roles ?? [];
  const isStaff = roles.some((r) => r === 'admin' || r === 'ops' || r === 'finance');
  const value: Ctx = {
    session,
    person,
    loading,
    refresh: () => loadPerson(session),
    signOut: async () => { await supabase.auth.signOut(); },
    isStaff,
    isInterpreter: roles.includes('interpreter'),
    // The app has no staff view (staff work in the web portals); staff see the client tabs so they can test. People with no role yet are treated as clients.
    isClient: roles.includes('client') || roles.includes('booker') || roles.length === 0 || isStaff,
  };
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}

export const useSession = () => useContext(SessionCtx);

export const fullName = (p?: Pick<Person, 'first_name' | 'last_name'> | null) =>
  [p?.first_name, p?.last_name].filter(Boolean).join(' ');
