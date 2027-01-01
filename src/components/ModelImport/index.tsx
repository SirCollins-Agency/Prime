import React, { useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import { FolderOpen, LinkSimple, X } from 'phosphor-react-native';
import usePalette from '@/hooks/usePalette';
import {
  cancelLocalGGUFImport,
  LocalImportError,
  LocalImportProgress,
  pickAndImportLocalGGUF,
} from '@/utils/models/localImport';
import { buildRemoteGGUFModel } from '@/utils/models/importSource';
import type { ImportedModel } from '@/utils/models/imported';

const CARD_BORDER = { borderWidth: 1, borderStyle: 'dashed' as const };

/**
 * Opens the system document picker, streams the chosen GGUF into Prime's private model storage
 * (SAF on Android) and notifies the parent when it is ready to select.
 */
export function LocalModelImportCard({
  onImported,
  disabled = false,
}: {
  onImported?: (model: ImportedModel) => void | Promise<void>;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const palette = usePalette();
  const [progress, setProgress] = useState<LocalImportProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const importIdRef = useRef<string | null>(null);

  const start = async () => {
    if (busy || disabled) return;
    setBusy(true);
    setProgress(null);
    try {
      const result = await pickAndImportLocalGGUF({
        onImportId: id => { importIdRef.current = id; },
        onProgress: update => {
          setProgress(update);
        },
      });
      if (!result) return;
      await onImported?.(result.model);
    } catch (error) {
      const importError = error instanceof LocalImportError ? error : null;
      if (importError?.code !== 'IMPORT_CANCELLED') {
        Alert.alert(
          t('models.local_import.failed_title'),
          importError?.message || t('models.local_import.failed'),
          [{ text: t('common.ok'), style: 'default' }],
        );
      }
    } finally {
      importIdRef.current = null;
      setBusy(false);
      setProgress(null);
    }
  };

  const cancel = async () => {
    await cancelLocalGGUFImport(importIdRef.current);
  };

  const percent = Math.max(0, Math.min(100, Math.round(progress?.progress ?? 0)));

  return (
    <>
      <TouchableOpacity
        onPress={start}
        disabled={busy || disabled}
        style={{ ...CARD_BORDER, borderColor: palette.border, opacity: busy || disabled ? 0.6 : 1 }}
        className="w-full p-4 rounded-xl flex-row items-center bg-[#1B1B1E] light:bg-[#EDF2FA]">
        <View className="w-[38px] h-[38px] rounded-lg justify-center items-center bg-white/10 light:bg-black/10">
          <FolderOpen size={22} color={palette.icon} weight="bold" />
        </View>
        <View className="flex-1 ml-2">
          <Text className="text-white light:text-[#0E0F0F] text-base font-medium">{t('models.local_import.title')}</Text>
          <Text className="text-sm text-[#9F9FA0] light:text-[#6F6F71]">{t('models.local_import.hint')}</Text>
        </View>
      </TouchableOpacity>

      <Modal visible={busy} transparent animationType="fade" onRequestClose={cancel}>
        <View className="flex-1 justify-center items-center bg-black/60 px-6">
          <View className="w-full max-w-[420px] rounded-2xl p-5" style={{ backgroundColor: palette.surface }}>
            <View className="flex-row items-center justify-between mb-3">
              <Text className="text-white light:text-[#0E0F0F] text-lg font-semibold">
                {t('models.local_import.importing_title')}
              </Text>
              <TouchableOpacity onPress={cancel} accessibilityRole="button" accessibilityLabel={t('common.cancel')}>
                <X size={22} color={palette.icon} />
              </TouchableOpacity>
            </View>
            <Text className="text-sm text-[#9F9FA0] light:text-[#6F6F71] mb-4">
              {t('models.local_import.importing_message')}
            </Text>
            <View className="h-2 rounded-full bg-white/10 light:bg-black/10 overflow-hidden mb-2">
              <View style={{ width: `${percent}%`, backgroundColor: palette.accent || '#4F8EF7' }} className="h-full rounded-full" />
            </View>
            <View className="flex-row justify-between items-center">
              <Text className="text-xs text-[#9F9FA0] light:text-[#6F6F71]">
                {progress?.totalBytes ? `${percent}%` : t('common.loading')}
              </Text>
              <TouchableOpacity onPress={cancel} className="px-3 py-2">
                <Text className="text-sm font-medium" style={{ color: palette.danger }}>
                  {t('models.local_import.cancel')}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

/** Lets the user paste a direct .gguf link and routes it through the normal download flow. */
export function DirectUrlModelCard({
  onImport,
  disabled = false,
}: {
  onImport: (model: ImportedModel) => Promise<boolean | void> | boolean | void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const palette = usePalette();
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const reset = () => {
    setUrl('');
    setError(null);
    setSaving(false);
    setOpen(false);
  };

  const submit = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const model = buildRemoteGGUFModel({ url });
      const accepted = await onImport(model);
      if (accepted === false) {
        // Keep the modal open so the user can edit the URL, but let them press Add again.
        setSaving(false);
        return;
      }
      reset();
    } catch (e: any) {
      setError(
        e?.message === 'invalid_file'
          ? t('models.direct_url.invalid_file')
          : e?.message === 'invalid_url'
            ? t('models.direct_url.invalid_url')
            : t('models.direct_url.failed'),
      );
      setSaving(false);
    }
  };

  return (
    <>
      <TouchableOpacity
        onPress={() => setOpen(true)}
        disabled={disabled}
        style={{ ...CARD_BORDER, borderColor: palette.border, opacity: disabled ? 0.6 : 1 }}
        className="w-full p-4 rounded-xl flex-row items-center bg-[#1B1B1E] light:bg-[#EDF2FA]">
        <View className="w-[38px] h-[38px] rounded-lg justify-center items-center bg-white/10 light:bg-black/10">
          <LinkSimple size={22} color={palette.icon} weight="bold" />
        </View>
        <View className="flex-1 ml-2">
          <Text className="text-white light:text-[#0E0F0F] text-base font-medium">{t('models.direct_url.title')}</Text>
          <Text className="text-sm text-[#9F9FA0] light:text-[#6F6F71]">{t('models.direct_url.hint')}</Text>
        </View>
      </TouchableOpacity>

      <Modal visible={open} transparent animationType="fade" onRequestClose={reset}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          className="flex-1 justify-center items-center bg-black/60 px-6">
          <View className="w-full max-w-[420px] rounded-2xl p-5" style={{ backgroundColor: palette.surface }}>
            <View className="flex-row items-center justify-between mb-3">
              <Text className="text-white light:text-[#0E0F0F] text-lg font-semibold">
                {t('models.direct_url.title')}
              </Text>
              <TouchableOpacity onPress={reset} accessibilityRole="button" accessibilityLabel={t('common.close')}>
                <X size={22} color={palette.icon} />
              </TouchableOpacity>
            </View>
            <Text className="text-sm text-[#9F9FA0] light:text-[#6F6F71] mb-3">{t('models.direct_url.description')}</Text>
            <TextInput
              value={url}
              onChangeText={value => { setUrl(value); setError(null); }}
              placeholder={t('models.direct_url.placeholder')}
              placeholderTextColor={palette.placeholder}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              className="w-full rounded-xl px-3 py-3 text-white light:text-[#0E0F0F] bg-white/10 light:bg-black/5"
            />
            {error && <Text className="text-sm mt-2" style={{ color: palette.danger }}>{error}</Text>}
            <View className="flex-row justify-end mt-4" style={{ gap: 10 }}>
              <TouchableOpacity onPress={reset} className="px-4 py-2 rounded-lg">
                <Text className="text-white light:text-[#0E0F0F]">{t('common.cancel')}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={submit}
                disabled={!url.trim() || saving}
                style={{ opacity: !url.trim() || saving ? 0.5 : 1, backgroundColor: palette.accent || '#4F8EF7' }}
                className="px-4 py-2 rounded-lg flex-row items-center">
                {saving && <ActivityIndicator size="small" color="#fff" style={{ marginRight: 6 }} />}
                <Text className="text-white font-medium">{t('common.add')}</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </>
  );
}
