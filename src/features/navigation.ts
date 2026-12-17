import { router } from 'expo-router';

import { type DraftEdit, draftStore } from '@/lib/data';

import { useDesktop } from './desktop/shell';

export function useEntryActions() {
  const desktop = useDesktop();
  return {
    newExpense(edit?: DraftEdit) {
      if (desktop) return desktop.open({ kind: 'new-expense', edit });
      draftStore.set(edit ?? null);
      router.push('/expense/new');
    },
    newInstallment() {
      if (desktop) return desktop.open({ kind: 'new-expense', installments: true });
      draftStore.set(null);
      router.push('/expense/new?installments=1');
    },
    newIncome(edit?: DraftEdit) {
      if (desktop) return desktop.open({ kind: 'new-income', edit });
      draftStore.set(edit ?? null);
      router.push('/income/new');
    },
    editExpense(id: string) {
      if (desktop) return desktop.open({ kind: 'expense', id });
      router.push(`/expense/${id}`);
    },
    editIncome(id: string) {
      if (desktop) return desktop.open({ kind: 'income', id });
      router.push(`/income/${id}`);
    },
    newInvestment() {
      if (desktop) return desktop.open({ kind: 'new-investment' });
      router.push('/investment/new');
    },
    editInvestment(id: string) {
      if (desktop) return desktop.open({ kind: 'investment', id });
      router.push(`/investment/${id}`);
    },
    openPlan(id: string, title = 'Parcelamento') {
      if (desktop) return desktop.open({ kind: 'plan', id, title });
      router.push(`/installment/${id}`);
    },
  };
}
