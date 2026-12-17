import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAppUpdate } from '@/lib/app-update';
import { space, useColors } from '@/lib/theme';

import { Button, Txt } from './ui';

// Asks instead of reloading by itself so a half-filled form is not lost. Sits below the screens
// rather than over them, so it never covers a form's save button.
export function UpdateBanner() {
  const c = useColors();
  const insets = useSafeAreaInsets();
  const outdated = useAppUpdate();
  if (!outdated) return null;
  return (
    <View
      accessibilityRole="alert"
      style={[styles.banner, { backgroundColor: c.surface, borderTopColor: c.line, paddingBottom: insets.bottom + space.md }]}>
      <Txt size={15} weight={600}>
        Versão nova disponível
      </Txt>
      <Button title="Atualizar" size="sm" icon="refresh" onPress={() => window.location.reload()} />
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.md,
    paddingTop: space.md,
    paddingHorizontal: space.lg,
    borderTopWidth: 1,
  },
});
