import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowLeft, ShieldCheck } from 'phosphor-react-native';
import SafeView, { usePageColumn } from '@/components/SafeView';
import useHighjackBackButtonPress from '@/hooks/useHighjackBackButtonPress';
import usePalette from '@/hooks/usePalette';
import { showToast } from '@/utils/Notification';
import { getOfflineReadiness, type OfflineComponentStatus, type OfflineReadiness as Readiness } from '@/utils/offline/readiness';
import getEmbedder from '@/utils/Embedder';
import ToolReranker from '@/utils/ToolsManager/toolReranker';
import { useTranslation } from 'react-i18next';
import useLLMPreference from '@/hooks/useLLMPreference';
import { IWorkspacePageKey } from '../index';

/**
 * Settings > Offline Readiness: shows which local components are installed and lets the user
 * explicitly download/remove the optional on-device packs. Nothing on this screen starts a
 * download until the user taps the button.
 */
export default function OfflineReadiness({ goToPage }: { goToPage: (page: IWorkspacePageKey) => void }) {
  const { t } = useTranslation();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const column = usePageColumn();
  const { llmPreferences } = useLLMPreference();
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const onDeviceModel = llmPreferences?.provider === 'native'
    ? (llmPreferences?.config?.model as string | undefined) ?? null
    : null;

  const refresh = useCallback(async () => {
    const next = await getOfflineReadiness(onDeviceModel);
    setReadiness(next);
  }, [onDeviceModel]);

  useEffect(() => { refresh(); }, [refresh]);

  const goBack = () => {
    goToPage('main');
    return true;
  };
  useHighjackBackButtonPress(goBack);

  async function download(component: OfflineComponentStatus) {
    setBusy(component.id);
    try {
      let ok = false;
      if (component.id === 'embedding') {
        ok = await getEmbedder('native').downloadModel();
      } else if (component.id === 'reranker') {
        ok = await new ToolReranker().downloadModel();
      }
      if (ok) showToast(t('settings.offline_readiness.downloaded'));
      else showToast(t('settings.offline_readiness.download_failed'));
    } catch {
      showToast(t('settings.offline_readiness.download_failed'));
    } finally {
      setBusy(null);
      await refresh();
    }
  }

  async function remove(component: OfflineComponentStatus) {
    setBusy(component.id);
    try {
      if (component.id === 'embedding') await getEmbedder('native').deleteModel();
      else if (component.id === 'reranker') await new ToolReranker().deleteModel();
      showToast(t('settings.offline_readiness.removed'));
    } catch {
      showToast(t('settings.offline_readiness.remove_failed'));
    } finally {
      setBusy(null);
      await refresh();
    }
  }

  const labelFor = (component: OfflineComponentStatus) => {
    switch (component.id) {
      case 'chat': return t('settings.offline_readiness.chat_model');
      case 'templates': return t('settings.offline_readiness.templates');
      case 'embedding': return t('settings.offline_readiness.embedding');
      case 'reranker': return t('settings.offline_readiness.reranker');
    }
  };
  const descriptionFor = (component: OfflineComponentStatus) => {
    switch (component.id) {
      case 'chat': return t('settings.offline_readiness.chat_model_description');
      case 'templates': return t('settings.offline_readiness.templates_description');
      case 'embedding': return t('settings.offline_readiness.embedding_description');
      case 'reranker': return t('settings.offline_readiness.reranker_description');
    }
  };

  return (
    <SafeView
      scrollable={false}
      safeAreaClassNames="pt-[21px]"
      containerClassNames="flex flex-col flex-1"
      safeAreaStyle={{ backgroundColor: palette.bgElevated }}>
      <View
        style={[{ paddingTop: insets.top, paddingBottom: 20 }, column]}
        className="w-full flex flex-row items-center justify-center relative">
        <TouchableOpacity onPress={goBack} className="absolute left-0 flex flex-row items-center gap-2">
          <ArrowLeft size={24} color={palette.icon} weight="bold" />
        </TouchableOpacity>
        <Text className="text-white light:text-[#0E0F0F] text-lg font-medium">
          {t('settings.offline_readiness.page_title')}
        </Text>
      </View>

      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={[{ paddingHorizontal: 8, paddingBottom: insets.bottom + 20, gap: 16 }, column]}>
        <View className="flex flex-row items-center rounded-lg" style={{ backgroundColor: palette.surface, padding: 14, gap: 10 }}>
          <ShieldCheck size={20} color={palette.icon} />
          <Text style={{ color: palette.textSecondary }} className="text-sm flex-1">
            {t('settings.offline_readiness.description')}
          </Text>
        </View>

        {!readiness && (
          <ActivityIndicator color={palette.icon} />
        )}

        {readiness?.components.map((component) => {
          const isBusy = busy === component.id;
          const downloadable = component.optional && !component.ready;
          return (
            <View key={component.id} className="flex flex-col rounded-lg" style={{ backgroundColor: palette.surface, padding: 14, gap: 10 }}>
              <View className="flex flex-row items-center justify-between" style={{ gap: 12 }}>
                <View className="flex-1">
                  <Text className="text-white light:text-[#0E0F0F] text-lg">{labelFor(component)}</Text>
                  <Text style={{ color: palette.textSecondary }} className="text-sm">
                    {component.ready
                      ? t('settings.offline_readiness.status_ready')
                      : t('settings.offline_readiness.status_missing')}
                    {component.size ? ` · ${component.size}` : ''}
                  </Text>
                </View>
                {component.optional && (
                  isBusy ? (
                    <ActivityIndicator color={palette.icon} />
                  ) : downloadable ? (
                    <TouchableOpacity
                      onPress={() => download(component)}
                      className="rounded-lg"
                      style={{ backgroundColor: palette.surfaceRaised, paddingHorizontal: 12, paddingVertical: 8 }}>
                      <Text className="text-white light:text-[#0E0F0F] text-sm">
                        {t('settings.offline_readiness.download')}
                      </Text>
                    </TouchableOpacity>
                  ) : (
                    <TouchableOpacity
                      onPress={() => remove(component)}
                      className="rounded-lg"
                      style={{ backgroundColor: palette.surfaceRaised, paddingHorizontal: 12, paddingVertical: 8 }}>
                      <Text className="text-white light:text-[#0E0F0F] text-sm">
                        {t('settings.offline_readiness.remove')}
                      </Text>
                    </TouchableOpacity>
                  )
                )}
              </View>
              <Text style={{ color: palette.textSecondary }} className="text-sm">
                {descriptionFor(component)}
              </Text>
            </View>
          );
        })}
      </ScrollView>
    </SafeView>
  );
}
