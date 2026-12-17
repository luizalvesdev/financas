import Ionicons from '@expo/vector-icons/Ionicons';
import { useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

import { useConfirm } from '@/components/confirm';
import { Button, Card, Chips, ErrorNote, Field, IconButton, Note, Tag, Txt } from '@/components/ui';
import { api } from '@/lib/api';
import { useAppData, useRemote } from '@/lib/data';
import { radius, space, useColors } from '@/lib/theme';
import type { Capture, CaptureStatus, DeviceKey, Lookups, NewDeviceKey } from '@/shared/types';

type Phone = 'android' | 'iphone';

const PHONES: { value: Phone; label: string }[] = [
  { value: 'android', label: 'Android' },
  { value: 'iphone', label: 'iPhone' },
];

const STEPS: Record<Phone, string[]> = {
  android: [
    'Instale o app MacroDroid pela Play Store e crie uma macro.',
    'Gatilho: notificação recebida. Escolha só o app do banco e qualquer conteúdo.',
    'Ação: requisição HTTP (HTTP Request), método POST, com o endereço abaixo.',
    'Em cabeçalhos (Header Params), adicione Authorization com o valor abaixo.',
    'Em corpo (Content Body), use text/plain e insira, pelo botão de texto mágico, o título e o texto da notificação.',
    'Nas configurações de bateria do celular, deixe o MacroDroid sem restrições.',
  ],
  iphone: [
    'Abra o app Atalhos, aba Automação, e crie uma automação.',
    'No iOS 27 ou mais novo, escolha Notificação e o app do banco. Em versões anteriores, escolha Transação ou Carteira: só pega compras pagas com Apple Pay.',
    'Marque Executar Imediatamente.',
    'Adicione a ação Obter Conteúdo de URL, com o endereço abaixo e método POST.',
    'Em cabeçalhos, adicione Authorization com o valor abaixo.',
    'No corpo, use JSON com um campo de texto chamado text, contendo o título e a mensagem da notificação (ou o comerciante e o valor da transação).',
  ],
};

const STATUS: Record<CaptureStatus, { label: string; tone: 'ok' | 'warn' | undefined }> = {
  lancado: { label: 'lançado', tone: 'ok' },
  revisar: { label: 'para conferir', tone: 'warn' },
  ignorado: { label: 'não é compra', tone: undefined },
  descartado: { label: 'descartado', tone: undefined },
};

function when(iso: string): string {
  return new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
}

function CopyValue({ label, value }: { label: string; value: string }) {
  const c = useColors();
  const [copied, setCopied] = useState(false);
  const canCopy = Platform.OS === 'web' && typeof navigator !== 'undefined' && Boolean(navigator.clipboard);
  return (
    <View style={{ gap: 4 }}>
      <Txt size={13} weight={600} color={c.text2}>
        {label}
      </Txt>
      <View style={[styles.value, { backgroundColor: c.surface2 }]}>
        <Txt size={13} selectable style={styles.valueText}>
          {value}
        </Txt>
        {canCopy && (
          <Button
            title={copied ? 'Copiado' : 'Copiar'}
            size="sm"
            variant="secondary"
            onPress={() => {
              navigator.clipboard.writeText(value).then(
                () => setCopied(true),
                () => setCopied(false),
              );
            }}
          />
        )}
      </View>
    </View>
  );
}

function Setup({ device, onDone }: { device: NewDeviceKey; onDone: () => void }) {
  const c = useColors();
  const [phone, setPhone] = useState<Phone>('android');
  return (
    <View style={{ gap: space.md }}>
      <Note tone="warn">Copie o valor do cabeçalho agora: ele não aparece de novo. Quem tiver esse valor consegue lançar compras em seu nome.</Note>
      <Chips options={PHONES} value={phone} onChange={(v) => v && setPhone(v)} />
      {STEPS[phone].map((step, i) => (
        <View key={step} style={{ flexDirection: 'row', gap: space.sm }}>
          <Txt size={14} weight={700} color={c.primaryText}>
            {i + 1}.
          </Txt>
          <Txt size={14} color={c.text2} style={{ flex: 1 }}>
            {step}
          </Txt>
        </View>
      ))}
      <CopyValue label="Endereço" value={device.url} />
      <CopyValue label="Valor do cabeçalho Authorization" value={`Bearer ${device.token}`} />
      <Button title="Já copiei" onPress={onDone} full />
    </View>
  );
}

function NewDevice({ lookups, onCreated, onCancel }: { lookups: Lookups; onCreated: (device: NewDeviceKey) => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [accountId, setAccountId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <View style={{ gap: space.md }}>
      <Field label="Nome" value={name} onChangeText={setName} placeholder="Ex.: Nubank no meu celular" />
      <Chips
        label="Cartão padrão"
        options={lookups.accounts.filter((a) => !a.archived).map((a) => ({ value: a.id, label: a.name }))}
        value={accountId}
        onChange={setAccountId}
        allowNone="Nenhum"
      />
      <ErrorNote>{error}</ErrorNote>
      <View style={{ flexDirection: 'row', gap: space.sm }}>
        <View style={{ flex: 1 }}>
          <Button title="Cancelar" variant="outline" onPress={onCancel} full />
        </View>
        <View style={{ flex: 1 }}>
          <Button
            title="Conectar"
            loading={loading}
            disabled={!name.trim()}
            full
            onPress={async () => {
              setLoading(true);
              setError(null);
              try {
                onCreated(await api<NewDeviceKey>('/devices', { method: 'POST', body: { name, accountId } }));
              } catch (e) {
                setError(e instanceof Error ? e.message : 'Erro ao conectar');
                setLoading(false);
              }
            }}
          />
        </View>
      </View>
    </View>
  );
}

// Each person connects their own phone: the purchases are entered in their name.
export function AutoEntryCard({ lookups }: { lookups: Lookups }) {
  const c = useColors();
  const ask = useConfirm();
  const { changed } = useAppData();
  const { data: devices, error } = useRemote<DeviceKey[]>('/devices');
  const { data: recent } = useRemote<Capture[]>('/captures');
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<NewDeviceKey | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const remove = async (device: DeviceKey) => {
    const ok = await ask({ title: 'Desconectar?', message: `"${device.name}" deixa de lançar compras. O que já entrou continua.`, action: 'Desconectar' });
    if (!ok) return;
    setActionError(null);
    try {
      await api(`/devices/${device.id}`, { method: 'DELETE' });
      changed();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Erro ao desconectar');
    }
  };

  return (
    <Card style={{ gap: space.md }}>
      <Txt size={16} weight={700}>
        Compras direto do celular
      </Txt>
      <Txt size={13} color={c.text2}>
        O celular envia a notificação de compra do banco e a IA lança o gasto em seu nome. O que ela não entender aparece em Lançamentos para você conferir.
      </Txt>
      {devices?.map((d) => (
        <View key={d.id} style={styles.device}>
          <Ionicons name="phone-portrait-outline" size={18} color={c.text3} />
          <View style={{ flex: 1 }}>
            <Txt size={15} weight={600}>
              {d.name}
            </Txt>
            <Txt size={13} color={c.text3}>
              {[
                lookups.accounts.find((a) => a.id === d.accountId)?.name,
                d.lastUsedAt ? `último aviso ${when(d.lastUsedAt)}` : 'nenhum aviso recebido ainda',
              ]
                .filter(Boolean)
                .join(' · ')}
            </Txt>
          </View>
          <IconButton icon="trash-outline" label={`Desconectar ${d.name}`} onPress={() => remove(d)} size={40} />
        </View>
      ))}
      <ErrorNote>{error ?? actionError}</ErrorNote>
      {created ? (
        <Setup device={created} onDone={() => setCreated(null)} />
      ) : adding ? (
        <NewDevice
          lookups={lookups}
          onCancel={() => setAdding(false)}
          onCreated={(device) => {
            setCreated(device);
            setAdding(false);
            changed();
          }}
        />
      ) : (
        <Button title="Conectar celular" variant="secondary" icon="add" onPress={() => setAdding(true)} full />
      )}
      {recent && recent.length > 0 && (
        <View style={{ gap: space.sm }}>
          <Txt size={13} weight={600} color={c.text2}>
            Últimos avisos
          </Txt>
          {recent.map((r) => (
            <View key={r.id} style={styles.device}>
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
  device: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  value: { gap: space.sm, padding: space.md, borderRadius: radius.md, alignItems: 'flex-start' },
  // The key has no spaces to wrap at.
  valueText: { maxWidth: '100%', ...(Platform.OS === 'web' && ({ wordBreak: 'break-all' } as object)) },
});
