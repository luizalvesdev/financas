import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import {
  Button,
  Card,
  EmptyState,
  ErrorNote,
  MoneyField,
  MonthSwitcher,
  Note,
  ProgressBar,
  Screen,
  SectionTitle,
  Skeleton,
  Txt,
} from '@/components/ui';
import { api } from '@/lib/api';
import { useAppData, useRemote } from '@/lib/data';
import { formatDayHeader, formatMoney } from '@/lib/format';
import { radius, space, useColors, useIsDesktop } from '@/lib/theme';
import type { Contribution, ContributionGoal, Contributions, InvestmentsMonth } from '@/shared/types';

import { DesktopPage } from './desktop/shell';
import { useEntryActions } from './navigation';
import { PortfolioCard } from './portfolio';

function byDay(items: Contribution[]): [string, Contribution[]][] {
  const groups = new Map<string, Contribution[]>();
  for (const item of items) groups.set(item.date, [...(groups.get(item.date) ?? []), item]);
  return [...groups.entries()];
}

function GoalForm({ goal, onDone }: { goal: ContributionGoal | null; onDone: () => void }) {
  const { changed } = useAppData();
  const desktop = useIsDesktop();
  const [fixed, setFixed] = useState<number | null>(goal?.fixedCents ?? null);
  const [variable, setVariable] = useState<number | null>(goal?.variableCents ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setLoading(true);
    setError(null);
    try {
      await api('/contribution-goal', { method: 'POST', body: { fixedCents: fixed ?? 0, variableCents: variable ?? 0 } });
      changed();
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erro ao salvar');
      setLoading(false);
    }
  };
  return (
    <View style={{ gap: space.md }}>
      <View style={{ flexDirection: desktop ? 'row' : 'column', gap: space.md }}>
        <View style={desktop && { flex: 1 }}>
          <MoneyField label="Fixo por mês" cents={fixed} onChange={setFixed} />
        </View>
        <View style={desktop && { flex: 1 }}>
          <MoneyField label="Variável por mês" cents={variable} onChange={setVariable} />
        </View>
      </View>
      <Note>Vale deste mês em diante. Os meses passados ficam com a meta que tinham.</Note>
      <ErrorNote>{error}</ErrorNote>
      <View style={{ flexDirection: 'row', gap: space.sm }}>
        <Button title="Cancelar" variant="outline" size="sm" onPress={onDone} />
        <Button title={`Salvar meta de ${formatMoney((fixed ?? 0) + (variable ?? 0))}`} size="sm" loading={loading} onPress={() => void save()} />
      </View>
    </View>
  );
}

function GoalRow({ label, cents, goalCents }: { label: string; cents: number; goalCents: number | null }) {
  const c = useColors();
  return (
    <View style={{ gap: 6 }}>
      <View style={styles.between}>
        <Txt size={14} weight={600} style={{ flex: 1 }}>
          {label}
        </Txt>
        <Txt size={14} weight={700} numeric>
          {formatMoney(cents)}
        </Txt>
        {goalCents !== null && (
          <Txt size={13} color={c.text3} numeric>
            {`de ${formatMoney(goalCents)}`}
          </Txt>
        )}
      </View>
      {Boolean(goalCents) && <ProgressBar ratio={cents / (goalCents ?? 1)} tone={cents >= (goalCents ?? 0) ? 'ok' : 'primary'} thin />}
    </View>
  );
}

function MonthCard({ data }: { data: Contributions }) {
  const c = useColors();
  const [editing, setEditing] = useState(false);
  const { goal, items, doneCents } = data;
  const sumOf = (group: Contribution['group']) => items.filter((i) => i.group === group).reduce((sum, i) => sum + i.amountCents, 0);
  const recurring = items.filter((i) => i.recurring).reduce((sum, i) => sum + i.amountCents, 0);
  const typed = sumOf(null) - recurring;
  const goalCents = goal && goal.fixedCents + goal.variableCents;
  const left = (goalCents ?? 0) - doneCents;
  return (
    <Card style={{ gap: space.lg }}>
      <View style={styles.between}>
        <View style={{ flex: 1 }}>
          <Txt size={24} weight={800} numeric>
            {formatMoney(doneCents)}
          </Txt>
          <Txt size={13} color={c.text2}>
            {goalCents === null
              ? 'Defina quanto você quer investir por mês'
              : `de ${formatMoney(goalCents)} de meta${left > 0 ? `, faltam ${formatMoney(left)}` : recurring > 0 ? `, contando ${formatMoney(recurring)} da recorrência` : ', meta batida'}`}
          </Txt>
        </View>
        {!editing && <Button title={goal ? 'Mudar meta' : 'Definir meta'} variant="outline" size="sm" onPress={() => setEditing(true)} />}
      </View>
      {editing && <GoalForm goal={goal} onDone={() => setEditing(false)} />}
      {goal && (
        <>
          <GoalRow label="Fixo" cents={sumOf('fixo')} goalCents={goal.fixedCents} />
          <GoalRow label="Variável" cents={sumOf('variavel')} goalCents={goal.variableCents} />
          {typed !== 0 && <GoalRow label="Lançado à mão" cents={typed} goalCents={null} />}
          {recurring !== 0 && <GoalRow label="Recorrente" cents={recurring} goalCents={null} />}
        </>
      )}
    </Card>
  );
}

function Row({ item, first, owner }: { item: Contribution; first: boolean; owner: string }) {
  const c = useColors();
  const actions = useEntryActions();
  const out = item.amountCents < 0;
  const details = [item.bank ? (out ? 'Resgate ou venda' : 'Compra') : item.recurring ? 'Recorrente' : 'Lançado à mão', item.bank, owner];
  return (
    <Pressable
      // What came from the bank is not edited here.
      disabled={item.bank !== null}
      onPress={() => actions.editInvestment(item.id)}
      style={({ pressed }) => [styles.row, !first && { borderTopWidth: 1, borderTopColor: c.line }, pressed && { backgroundColor: c.surface2 }]}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Txt size={15} weight={700} numberOfLines={1}>
          {item.description}
        </Txt>
        <Txt size={13} color={c.text3}>
          {details.filter(Boolean).join(' · ')}
        </Txt>
      </View>
      <Txt size={16} weight={700} numeric color={out ? c.text2 : undefined}>
        {formatMoney(item.amountCents)}
      </Txt>
    </Pressable>
  );
}

function Content() {
  const c = useColors();
  const { lookups, month } = useAppData();
  const { data, error } = useRemote<InvestmentsMonth>(`/investments?month=${month}`);
  const nameOf = (id: string | null) => lookups?.members.find((m) => m.id === id)?.name ?? 'Casa';

  if (!data || !lookups) return error ? <ErrorNote>{error}</ErrorNote> : <Skeleton height={140} r={18} />;
  const { items } = data.contributions;
  return (
    <>
      <MonthCard data={data.contributions} />
      <ErrorNote>{error}</ErrorNote>
      {items.length === 0 && (
        <EmptyState
          icon="trending-up"
          title="Nenhum aporte neste mês"
          text="As compras nos bancos conectados chegam sozinhas. O que for de outro lugar, lance em Novo investimento."
        />
      )}
      {byDay(items).map(([day, list]) => (
        <View key={day} style={{ gap: space.sm }}>
          <Txt size={13} weight={700} color={c.text2} style={{ paddingHorizontal: 4 }}>
            {formatDayHeader(day)}
          </Txt>
          <View style={[styles.group, { backgroundColor: c.surface, borderColor: c.line }]}>
            {list.map((item, index) => (
              <Row key={item.id} item={item} first={index === 0} owner={nameOf(item.memberId)} />
            ))}
          </View>
        </View>
      ))}
    </>
  );
}

export function InvestmentsPage() {
  const desktop = useIsDesktop();
  const { month, shiftMonth } = useAppData();
  const actions = useEntryActions();

  if (desktop) {
    return (
      <DesktopPage title="Investimentos">
        <PortfolioCard />
        <SectionTitle right={<Button title="Novo investimento" icon="add" variant="secondary" onPress={() => actions.newInvestment()} />}>
          Aportes do mês
        </SectionTitle>
        <Content />
      </DesktopPage>
    );
  }
  return (
    <Screen>
      <PortfolioCard />
      <SectionTitle>Aportes do mês</SectionTitle>
      <MonthSwitcher month={month} onShift={shiftMonth} />
      <Button title="Novo investimento" icon="add" onPress={() => actions.newInvestment()} full />
      <Content />
    </Screen>
  );
}

const styles = StyleSheet.create({
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm },
  group: { borderWidth: 1, borderRadius: radius.lg, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: 64, paddingVertical: 12, paddingHorizontal: 14 },
});
