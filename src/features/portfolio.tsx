import { Link } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button, Card, ErrorNote, Note, ProgressBar, Skeleton, Txt } from '@/components/ui';
import { useAppData, useRemote } from '@/lib/data';
import { formatDate, formatMoney, formatShortDate } from '@/lib/format';
import { space, useColors, useIsDesktop } from '@/lib/theme';
import { type Holding, HOLDING_KINDS, type HoldingKind, type Lookups, type Portfolio } from '@/shared/types';

const SHORT_LIST = 5;

type Share = { key: string; label: string; cents: number };

function sharesBy(holdings: Holding[], keyOf: (h: Holding) => string, labelOf: (h: Holding) => string): Share[] {
  const shares = new Map<string, Share>();
  for (const h of holdings) {
    const share = shares.get(keyOf(h)) ?? { key: keyOf(h), label: labelOf(h), cents: 0 };
    share.cents += h.valueCents ?? 0;
    shares.set(share.key, share);
  }
  return [...shares.values()].filter((s) => s.cents > 0).sort((a, b) => b.cents - a.cents);
}

const percentOf = (cents: number, total: number) =>
  `${((cents / total) * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;

const isExchange = (kind: HoldingKind) => kind === 'acao' || kind === 'fii' || kind === 'etf';

function ShareList({ title, shares, total }: { title: string; shares: Share[]; total: number }) {
  const c = useColors();
  const desktop = useIsDesktop();
  return (
    <View style={[{ gap: space.md }, desktop && { flex: 1 }]}>
      <Txt size={13} weight={600} color={c.text2}>
        {title}
      </Txt>
      {shares.map((s) => (
        <View key={s.key} style={{ gap: 6 }}>
          <View style={styles.between}>
            <Txt size={14} weight={600} style={{ flex: 1 }}>
              {s.label}
            </Txt>
            <Txt size={14} weight={700} numeric>
              {formatMoney(s.cents)}
            </Txt>
            <Txt size={13} color={c.text3} numeric style={{ minWidth: 48, textAlign: 'right' }}>
              {percentOf(s.cents, total)}
            </Txt>
          </View>
          <ProgressBar ratio={s.cents / total} tone="primary" thin />
        </View>
      ))}
    </View>
  );
}

// "cerca de 3 dias" or "cerca de 2,5 meses"
function coverage(reserve: number, monthly: number): string {
  const months = reserve / monthly;
  if (months >= 1) {
    const text = months.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
    return `cerca de ${text} ${text === '1' ? 'mês' : 'meses'}`;
  }
  const days = Math.round(months * 30);
  return days < 1 ? 'menos de 1 dia' : `cerca de ${days} ${days === 1 ? 'dia' : 'dias'}`;
}

function Reserve({ cents, monthly }: { cents: number; monthly: number | null }) {
  const c = useColors();
  return (
    <View style={[styles.reserve, { backgroundColor: c.surface2 }]}>
      <View style={styles.between}>
        <Txt size={14} weight={600} style={{ flex: 1 }}>
          Reserva de emergência
        </Txt>
        <Txt size={16} weight={700} numeric>
          {formatMoney(cents)}
        </Txt>
      </View>
      {Boolean(monthly) && (
        <Txt size={13} color={c.text2}>
          {`Cobre ${coverage(cents, monthly ?? 0)} de gasto da casa. Média dos últimos meses fechados: ${formatMoney(monthly ?? 0)} por mês.`}
        </Txt>
      )}
    </View>
  );
}

// `total`: what the share of this one is counted over.
function HoldingRow({ holding: h, owner, total }: { holding: Holding; owner: string | null; total: number }) {
  const c = useColors();
  const gain = h.valueCents !== null && h.investedCents ? h.valueCents - h.investedCents : null;
  const details = [
    h.reserve ? 'reserva' : total > 0 && h.valueCents ? percentOf(h.valueCents, total) : null,
    h.rate,
    isExchange(h.kind) && h.quantity ? `${h.quantity.toLocaleString('pt-BR')} ${h.quantity === 1 ? 'unidade' : 'unidades'}` : null,
    h.dueOn && `${h.positions > 1 ? 'primeiro vencimento' : 'vence'} em ${formatDate(h.dueOn)}`,
    h.positions > 1 && `${h.positions} aplicações`,
    h.bank,
    owner,
  ].filter(Boolean);
  return (
    <View style={[styles.row, { borderTopColor: c.line }]}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Txt size={15} weight={700} numberOfLines={2}>
          {h.name}
        </Txt>
        <Txt size={13} color={c.text3}>
          {details.join(' · ')}
        </Txt>
      </View>
      <View style={{ alignItems: 'flex-end' }}>
        <Txt size={15} weight={700} numeric>
          {h.valueCents === null ? 'em outra moeda' : formatMoney(h.valueCents)}
        </Txt>
        {gain !== null && gain !== 0 && (
          <Txt size={13} weight={600} numeric color={gain > 0 ? c.ok : c.err}>
            {`${gain > 0 ? '+' : ''}${formatMoney(gain)}`}
          </Txt>
        )}
      </View>
    </View>
  );
}

function Content({ data, lookups }: { data: Portfolio; lookups: Lookups }) {
  const c = useColors();
  const desktop = useIsDesktop();
  const [open, setOpen] = useState(false);
  const { holdings } = data;

  if (!data.connected) {
    return (
      <Txt size={14} color={c.text2}>
        Conecte em{' '}
        <Link href="/settings" style={{ color: c.primaryText, fontWeight: '700' }}>
          Ajustes
        </Link>{' '}
        o banco ou a corretora onde você investe, para ver aqui a sua carteira.
      </Txt>
    );
  }
  if (!holdings.length) {
    return (
      <Txt size={14} color={c.text2}>
        O banco ainda não informou nenhum investimento. Toque em Buscar agora, em{' '}
        <Link href="/settings" style={{ color: c.primaryText, fontWeight: '700' }}>
          Ajustes
        </Link>
        . Se continuar vazio, veja no Meu Pluggy se você autorizou os investimentos.
      </Txt>
    );
  }

  const total = holdings.reduce((sum, h) => sum + (h.valueCents ?? 0), 0);
  const foreign = holdings.some((h) => h.valueCents === null);
  const oldest = holdings.flatMap((h) => h.valuedOn ?? []).sort()[0];
  const nameOf = (id: string) => lookups.members.find((m) => m.id === id)?.name ?? '';
  const invested = holdings.filter((h) => !h.reserve);
  const investedTotal = invested.reduce((sum, h) => sum + (h.valueCents ?? 0), 0);
  const hasReserve = invested.length < holdings.length;
  const kinds = sharesBy(invested, (h) => h.kind, (h) => HOLDING_KINDS[h.kind]);
  const people = sharesBy(holdings, (h) => h.memberId, (h) => nameOf(h.memberId));
  const shown = open ? holdings : holdings.slice(0, SHORT_LIST);

  return (
    <>
      <View>
        <Txt size={30} weight={800} numeric>
          {formatMoney(total)}
        </Txt>
        <Txt size={13} color={c.text3}>
          {`Valor informado pelo banco, já sem os impostos${oldest ? `, em ${formatShortDate(oldest)}` : ''}`}
        </Txt>
      </View>
      {foreign && <Note>O que está em outra moeda aparece na lista, mas não entra no total.</Note>}
      {hasReserve && <Reserve cents={total - investedTotal} monthly={data.monthlySpendCents} />}
      {total > 0 && (
        <View style={{ flexDirection: desktop ? 'row' : 'column', gap: desktop ? space.xxl : space.lg }}>
          {investedTotal > 0 && (
            <ShareList
              title={hasReserve ? `Investimentos, fora a reserva: ${formatMoney(investedTotal)}` : 'Por tipo'}
              shares={kinds}
              total={investedTotal}
            />
          )}
          {people.length > 1 && <ShareList title="Por pessoa" shares={people} total={total} />}
        </View>
      )}
      <View>
        {shown.map((h) => (
          <HoldingRow key={h.id} holding={h} owner={people.length > 1 ? nameOf(h.memberId) : null} total={investedTotal} />
        ))}
      </View>
      {holdings.length > SHORT_LIST && (
        <Button
          title={open ? 'Mostrar menos' : `Ver todos (${holdings.length})`}
          variant="outline"
          size="sm"
          onPress={() => setOpen((o) => !o)}
          full={!desktop}
        />
      )}
    </>
  );
}

// What the household holds today, whatever month is open.
export function PortfolioCard() {
  const { lookups } = useAppData();
  const { data, error } = useRemote<Portfolio>('/portfolio');
  return (
    <Card style={{ gap: space.lg }}>
      <Txt size={18} weight={700}>
        Carteira hoje
      </Txt>
      <ErrorNote>{error}</ErrorNote>
      {data && lookups ? <Content data={data} lookups={lookups} /> : !error && <Skeleton height={120} r={14} />}
    </Card>
  );
}

const styles = StyleSheet.create({
  reserve: { gap: 4, padding: space.md, borderRadius: 14 },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: 12, borderTopWidth: 1 },
});
