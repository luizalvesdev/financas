import Ionicons from '@expo/vector-icons/Ionicons';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { useConfirm } from '@/components/confirm';
import { Button, Card, Chips, ErrorNote, Field, IconButton, Note, SwitchRow, Tag, Txt } from '@/components/ui';
import { api } from '@/lib/api';
import { useAppData, useRemote } from '@/lib/data';
import { space, useColors } from '@/lib/theme';
import { monthOf, monthStart, today } from '@/shared/dates';
import type { BankConnection, Capture, CaptureStatus, Lookups } from '@/shared/types';

type Start = 'today' | 'month';

const STARTS: { value: Start; label: string }[] = [
  { value: 'today', label: 'Hoje' },
  { value: 'month', label: 'Início deste mês' },
];

const STEPS = [
  'Entre em meu.pluggy.ai e conecte o seu banco. A autorização é feita no app do banco.',
  'Abra Acesso via API, selecione esse banco e toque em Criar acesso.',
  'Copie o Client ID e o Client Secret. O Secret só aparece uma vez.',
  'Em Conexões na API, espere “Disponível na API” e copie o itemId que aparece abaixo do banco.',
];

// For someone who already has a Pluggy access saved here, since its secret cannot be seen again.
const MORE_STEPS = [
  'Em meu.pluggy.ai, conecte também esse banco.',
  'Abra Acesso via API e inclua esse banco no acesso que você já criou.',
  'Em Conexões na API, espere “Disponível na API” e copie o itemId que aparece abaixo dele.',
];

const STATUS: Record<CaptureStatus, { label: string; tone: 'ok' | 'warn' | undefined }> = {
  lancado: { label: 'lançado', tone: 'ok' },
  revisar: { label: 'para conferir', tone: 'warn' },
  ignorado: { label: 'não é compra', tone: undefined },
  descartado: { label: 'descartado', tone: undefined },
  recebido: { label: 'chegando', tone: undefined },
};

function when(iso: string): string {
  return new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
}

function ConnectForm({
  lookups,
  banks,
  onDone,
  onCancel,
}: {
  lookups: Lookups;
  banks: BankConnection[];
  onDone: () => void;
  onCancel: () => void;
}) {
  const c = useColors();
  const saved = banks.find((b) => !b.error);
  const [reuse, setReuse] = useState(Boolean(saved));
  const sameAccessAs = reuse ? saved?.id : undefined;
  const [name, setName] = useState(banks.length ? '' : 'Nubank');
  const [accountId, setAccountId] = useState<string | null>(null);
  const [start, setStart] = useState<Start>('today');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [itemId, setItemId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const code = { autoCapitalize: 'none', autoCorrect: false, autoComplete: 'off' } as const;
  return (
    <View style={{ gap: space.md }}>
      {saved && (
        <SwitchRow
          label="Usar o acesso do Pluggy já salvo"
          hint="Desligue para colar um Client ID e um Client Secret novos"
          value={reuse}
          onChange={setReuse}
        />
      )}
      {(sameAccessAs ? MORE_STEPS : STEPS).map((step, i) => (
        <View key={step} style={{ flexDirection: 'row', gap: space.sm }}>
          <Txt size={14} weight={700} color={c.primaryText}>
            {i + 1}.
          </Txt>
          <Txt size={14} color={c.text2} style={{ flex: 1 }}>
            {step}
          </Txt>
        </View>
      ))}
      {!sameAccessAs && (
        <>
          <Field label="Client ID" value={clientId} onChangeText={setClientId} {...code} />
          <Field label="Client Secret" value={clientSecret} onChangeText={setClientSecret} {...code} secureTextEntry autoComplete="new-password" />
        </>
      )}
      <Field label="Item ID" value={itemId} onChangeText={setItemId} {...code} />
      <Field label="Nome" value={name} onChangeText={setName} placeholder="Ex.: Nubank" />
      <Chips
        label="Cartão padrão"
        options={lookups.accounts.filter((a) => !a.archived).map((a) => ({ value: a.id, label: a.name }))}
        value={accountId}
        onChange={setAccountId}
        allowNone="Nenhum"
      />
      <Chips label="Trazer compras a partir de" options={STARTS} value={start} onChange={(v) => v && setStart(v)} />
      <Note>O acesso é só de leitura. O Client Secret fica guardado criptografado e não aparece de novo.</Note>
      <ErrorNote>{error}</ErrorNote>
      <View style={{ flexDirection: 'row', gap: space.sm }}>
        <View style={{ flex: 1 }}>
          <Button title="Cancelar" variant="outline" onPress={onCancel} full />
        </View>
        <View style={{ flex: 1 }}>
          <Button
            title="Conectar"
            loading={loading}
            disabled={!name.trim() || !itemId.trim() || (!sameAccessAs && (!clientId.trim() || !clientSecret.trim()))}
            full
            onPress={async () => {
              setLoading(true);
              setError(null);
              try {
                const startsOn = start === 'month' ? monthStart(monthOf(today())) : today();
                await api('/bank', { method: 'POST', body: { name, accountId, itemId, startsOn, ...(sameAccessAs ? { sameAccessAs } : { clientId, clientSecret }) } });
                onDone();
              } catch (e) {
                const message = e instanceof Error ? e.message : 'Erro ao conectar';
                setError(message === 'Dados inválidos' ? sameAccessAs ? 'Confira o Item ID.' : 'Confira o Client ID, o Client Secret e o Item ID.' : message);
                setLoading(false);
              }
            }}
          />
        </View>
      </View>
    </View>
  );
}

// Each person connects their own bank: the purchases are entered in their name.
export function BankCard({ lookups }: { lookups: Lookups }) {
  const c = useColors();
  const ask = useConfirm();
  const { changed, syncBanks } = useAppData();
  const { data: banks, error } = useRemote<BankConnection[]>('/bank');
  const { data: recent } = useRemote<Capture[]>('/captures');
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const read = async () => {
    setBusy(true);
    setResult(null);
    setActionError(null);
    const total = await syncBanks(true);
    if (!total) setActionError('Não consegui buscar as compras, tente de novo');
    else if (total.more || total.unfinished.length) {
      const names = total.unfinished.join(', ');
      setActionError(`A leitura ainda não terminou${names && `: ${names}`}. O app tenta de novo em alguns minutos.`);
    } else if (!total.problems.length) {
      const count = total.entered + total.review;
      setResult(
        count === 0
          ? 'Nenhuma compra nova.'
          : `${count === 1 ? '1 compra nova' : `${count} compras novas`}${total.review ? `, ${total.review} para conferir em Lançamentos` : ''}.`,
      );
    }
    changed();
    setBusy(false);
  };

  const update = async (bank: BankConnection, changes: Partial<Pick<BankConnection, 'inPortfolio' | 'holdsReserve'>>) => {
    setActionError(null);
    try {
      await api(`/bank/${bank.id}`, { method: 'PATCH', body: changes });
      changed();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Erro ao salvar');
    }
  };

  const remove = async (bank: BankConnection) => {
    const ok = await ask({ title: 'Desconectar?', message: `As compras de "${bank.name}" deixam de chegar, e os investimentos desse banco saem da carteira. Os gastos que já entraram continuam.`, action: 'Desconectar' });
    if (!ok) return;
    setActionError(null);
    try {
      await api(`/bank/${bank.id}`, { method: 'DELETE' });
      changed();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Erro ao desconectar');
    }
  };

  return (
    <Card style={{ gap: space.md }}>
      <Txt size={16} weight={700}>
        Compras direto do banco
      </Txt>
      <Txt size={13} color={c.text2}>
        As compras no cartão chegam sozinhas pelo Open Finance (Pluggy), uma vez por dia. A IA escolhe a categoria, e o que ficar em dúvida aparece em
        Lançamentos para você conferir. O que você tem investido aparece em Investimentos, para toda a casa.
      </Txt>
      {banks?.map((bank) => (
        <View key={bank.id} style={{ gap: space.sm }}>
          <View style={styles.row}>
            <Ionicons name="business-outline" size={18} color={c.text3} />
            <View style={{ flex: 1 }}>
              <Txt size={15} weight={600}>
                {bank.name}
              </Txt>
              <Txt size={13} color={c.text3}>
                {[
                  lookups.accounts.find((a) => a.id === bank.accountId)?.name,
                  bank.bankReadAt ? `banco lido em ${when(bank.bankReadAt)}` : !bank.error && 'aguardando a primeira leitura',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Txt>
            </View>
            <IconButton icon="trash-outline" label={`Desconectar ${bank.name}`} onPress={() => remove(bank)} size={40} />
          </View>
          <SwitchRow
            label="Mostrar na carteira"
            hint="Desligue se o que está lá é só dinheiro guardado"
            value={bank.inPortfolio}
            onChange={(inPortfolio) => void update(bank, { inPortfolio })}
          />
          {bank.inPortfolio && (
            <SwitchRow
              label="Guarda a reserva de emergência"
              hint="A renda fixa daqui conta como reserva, separada dos investimentos"
              value={bank.holdsReserve}
              onChange={(holdsReserve) => void update(bank, { holdsReserve })}
            />
          )}
          <ErrorNote>{bank.error}</ErrorNote>
        </View>
      ))}
      <ErrorNote>{error ?? actionError}</ErrorNote>
      {result && <Note tone="ok">{result}</Note>}
      {adding ? (
        <ConnectForm
          lookups={lookups}
          banks={banks ?? []}
          onCancel={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            void read();
          }}
        />
      ) : (
        <View style={{ gap: space.sm }}>
          {Boolean(banks?.length) && <Button title="Buscar agora" icon="refresh" loading={busy} onPress={() => void read()} full />}
          <Button title={banks?.length ? 'Conectar outro ou renovar' : 'Conectar banco'} variant="secondary" icon="add" onPress={() => setAdding(true)} full />
        </View>
      )}
      {recent && recent.length > 0 && (
        <View style={{ gap: space.sm }}>
          <Txt size={13} weight={600} color={c.text2}>
            Últimas compras recebidas
          </Txt>
          {recent.map((r) => (
            <View key={r.id} style={styles.row}>
              <View style={{ flex: 1 }}>
                <Txt size={13} numberOfLines={2}>
                  {r.text}
                </Txt>
                <Txt size={12} color={c.text3}>
                  {when(r.createdAt)}
                </Txt>
              </View>
              <Tag tone={STATUS[r.status].tone}>{STATUS[r.status].label}</Tag>
            </View>
          ))}
        </View>
      )}
    </Card>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md },
});
