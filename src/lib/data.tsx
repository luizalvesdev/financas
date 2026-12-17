import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { AppState } from 'react-native';

import { addMonths, monthOf, today } from '@/shared/dates';
import type { BankSync, Draft, Lookups } from '@/shared/types';

import { api } from './api';

// Someone else may have entered something meanwhile, so coming back to the app reloads the screens.
const STALE_AFTER_MS = 15_000;
// Each round is one short step. Enough for several banks and a first read with many purchases.
const MAX_SYNC_ROUNDS = 60;

type AppData = {
  lookups: Lookups | null;
  lookupsError: string | null;
  reloadLookups: () => Promise<void>;
  month: string;
  setMonth: (month: string) => void;
  shiftMonth: (delta: number) => void;
  version: number;
  changed: () => void;
  // Asks the server to read the banks that are due. `force` does not wait for the next hour.
  syncBanks: (force?: boolean) => Promise<BankSync | null>;
  bankProblems: string[];
};

const AppDataContext = createContext<AppData | null>(null);

export function AppDataProvider({ children }: { children: ReactNode }) {
  const [lookups, setLookups] = useState<Lookups | null>(null);
  const [lookupsError, setLookupsError] = useState<string | null>(null);
  const [month, setMonth] = useState(() => monthOf(today()));
  const [version, setVersion] = useState(0);
  const [bankProblems, setBankProblems] = useState<string[]>([]);

  const syncBanks = useCallback(async (force = false) => {
    const total: BankSync = { entered: 0, review: 0, more: true, holdings: false, problems: [], unfinished: [] };
    try {
      for (let round = 0; total.more && round < MAX_SYNC_ROUNDS; round++) {
        const result = await api<BankSync>('/bank/sync', { method: 'POST', body: { force: force && round === 0 } });
        total.entered += result.entered;
        total.review += result.review;
        total.more = result.more;
        total.holdings ||= result.holdings;
        total.problems = result.problems;
        total.unfinished = result.unfinished;
        setBankProblems(result.problems);
        if (result.entered + result.review > 0 || result.holdings) setVersion((v) => v + 1);
      }
      return total;
    } catch {
      return null;
    }
  }, []);

  const reloadLookups = useCallback(async () => {
    try {
      setLookups(await api<Lookups>('/lookups'));
      setLookupsError(null);
    } catch (error) {
      setLookupsError(error instanceof Error ? error.message : 'Erro ao carregar');
    }
  }, []);

  useEffect(() => {
    let active = true;
    api<Lookups>('/lookups')
      .then((result) => active && setLookups(result))
      .catch((error: unknown) => active && setLookupsError(error instanceof Error ? error.message : 'Erro ao carregar'));
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    // Runs after the screens load, and never holds them.
    const timer = setTimeout(() => void syncBanks(), 0);
    return () => clearTimeout(timer);
  }, [syncBanks]);

  useEffect(() => {
    let leftAt = 0;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') {
        leftAt = leftAt || Date.now();
        return;
      }
      if (leftAt && Date.now() - leftAt > STALE_AFTER_MS) {
        setVersion((v) => v + 1);
        void syncBanks();
      }
      leftAt = 0;
    });
    return () => subscription.remove();
  }, [syncBanks]);

  const value = useMemo<AppData>(
    () => ({
      lookups,
      lookupsError,
      reloadLookups,
      month,
      setMonth,
      shiftMonth: (delta) => setMonth((m) => addMonths(m, delta)),
      version,
      changed: () => setVersion((v) => v + 1),
      syncBanks,
      bankProblems,
    }),
    [lookups, lookupsError, reloadLookups, month, version, syncBanks, bankProblems],
  );
  return <AppDataContext.Provider value={value}>{children}</AppDataContext.Provider>;
}

export function useAppData(): AppData {
  const value = useContext(AppDataContext);
  if (!value) throw new Error('useAppData outside AppDataProvider');
  return value;
}

export function useRemote<T>(path: string | null) {
  const { version } = useAppData();
  const [tick, setTick] = useState(0);
  const key = `${path}|${version}|${tick}`;
  const [state, setState] = useState<{ key: string; data: T | null; error: string | null }>({
    key: '',
    data: null,
    error: null,
  });

  useEffect(() => {
    if (!path) return;
    let active = true;
    api<T>(path)
      .then((data) => active && setState({ key, data, error: null }))
      .catch(
        (e: unknown) =>
          active && setState((s) => ({ key, data: s.data, error: e instanceof Error ? e.message : 'Erro ao carregar' })),
      );
    return () => {
      active = false;
    };
  }, [path, key]);

  return {
    data: state.data,
    error: state.error,
    loading: Boolean(path) && state.key !== key,
    reload: () => setTick((t) => t + 1),
  };
}

// A draft being edited. onSaved takes it off the list it came from, where it stays until then.
export type DraftEdit = { draft: Draft; onSaved: () => void };

let openEdit: DraftEdit | null = null;

// Hands the draft to the screen about to open. Every opening sets it, and reading keeps it:
// React can start that screen more than once, and the last start has to find the draft too.
export const draftStore = {
  set(edit: DraftEdit | null) {
    openEdit = edit;
  },
  get: () => openEdit,
};
