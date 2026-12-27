import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  cancelSpeechSynthesisModelDownload,
  downloadSpeechSynthesisModel,
  isSpeechModelBusyError,
  removeSpeechSynthesisModel,
  speechModelDownloadErrorDetail,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CloudSpeechSynthesisProvider,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  READ_ALOUD_LABELS,
  READ_ALOUD_SPEEDS,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
  WORD_TIMING_MODEL_ID,
} from "@t3tools/contracts/readAloud";
import { CLOUD_SPEECH_PROVIDER_NAMES } from "@t3tools/contracts/speech";
import { foldSearchText } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { TextInput, View } from "nitro-ui-renderer";
import { useEffect, useState, useSyncExternalStore } from "react";

import { type MessageResolver, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import { savePreferences } from "../../state/preferences.ts";
import { readAloudCatalogAtom, readAloudConnectionAtom } from "../../state/readAloudCatalog.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { runSpeech } from "../../state/voice.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { chooseOption, confirmAlert } from "../../ui/uikit.ts";
import { readAloudController, systemVoices } from "../readAloud/playback.ts";
import { useReadAloudSettings } from "../readAloud/ReadAloudButton.tsx";
import {
  ActionRow,
  ChoiceRow,
  ConfirmRow,
  Note,
  SettingsPage,
  TextBlock,
  ToggleRow,
} from "./controls.tsx";

const PREVIEW_ID = "preview";
const SHOWN_CHOICES = 30;

type Install = NonNullable<SpeechSynthesisCatalog["wordTimingModel"]>;

const systemVoicesAtom = Atom.make(Effect.promise(systemVoices));
const noVoicesAtom: typeof systemVoicesAtom = Atom.make(Effect.succeed([]));

function changeReadAloud(settings: ReadAloudSettings, patch: Partial<ReadAloudSettings>) {
  readAloudController.stop();
  void savePreferences({ readAloud: { ...settings, ...patch } });
}

/** The chosen provider's catalog; empty for the phone's own voices, which have none. */
function useCatalog(settings: ReadAloudSettings) {
  const { environmentId, provider } = settings;
  const atom =
    provider === "off" || provider === "system"
      ? readAloudCatalogAtom(null, "local")
      : readAloudCatalogAtom(environmentId, provider);
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const value = AsyncResult.getOrElse(result, () => null);
  return {
    catalog: value?.catalog ?? EMPTY_SPEECH_SYNTHESIS_CATALOG,
    keys: value?.keys ?? null,
    failed: AsyncResult.isFailure(result),
    refreshing: result.waiting,
    refresh,
  };
}

function useEnvironmentLabel(environmentId: EnvironmentId | null): string | undefined {
  return useAtomValue(environmentPresentations.presentationsAtom, (presentations) =>
    environmentId === null ? undefined : presentations.get(environmentId)?.entry.target.label,
  );
}

function providerDetail(
  settings: ReadAloudSettings,
  environment: string | undefined,
  m: MessageResolver,
): string {
  if (settings.provider === "off") return m(msg({ context: "read aloud disabled" })`Off`);
  if (settings.provider === "system") return m(msg("System voices"));
  if (settings.provider === "local") return environment ?? m(msg("Unavailable environment"));
  return m(
    msg`${{ provider: READ_ALOUD_LABELS[settings.provider] }} via ${{ environment: environment ?? m(msg("unavailable environment")) }}`,
  );
}

/** A model or voice list's row for the current choice. */
function useVoices(settings: ReadAloudSettings, catalog: SpeechSynthesisCatalog) {
  // Asking for them starts the phone's speech engine, so only that provider does.
  const systemAtom = settings.provider === "system" ? systemVoicesAtom : noVoicesAtom;
  const system = AsyncResult.getOrElse(useAtomValue(systemAtom), () => []);
  const model = catalog.models.find(({ id }) => id === (settings.model || catalog.defaultModel));
  return settings.provider === "system"
    ? system.map(({ id, name }) => ({ id, name }))
    : (model?.voices ?? []).map((id) => ({ id, name: model?.voiceNames?.[id] ?? id }));
}

/** apps/mobile's Read aloud settings, on a page of their own under Voice. */
export function ReadAloudScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const settings = useReadAloudSettings();
  const environment = useEnvironmentLabel(settings.environmentId);
  const prepared = useAtomValue(readAloudConnectionAtom(settings.environmentId));
  const canManage = useEnvironmentScope(settings.environmentId, AuthSettingsWriteScope);
  const { catalog, keys, failed, refreshing, refresh } = useCatalog(settings);
  const voices = useVoices(settings, catalog);
  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  const speedLabel = (speed: number) => m(msg`${{ speed: speedFormat.format(speed) }}×`);
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const previewing = state.id === PREVIEW_ID && state.status !== "error";
  // The preview belongs to this page, so leaving it stops the sample.
  useEffect(
    () => () => {
      if (readAloudController.getSnapshot().id === PREVIEW_ID) readAloudController.stop();
    },
    [],
  );
  const { provider } = settings;
  const change = (patch: Partial<ReadAloudSettings>) => changeReadAloud(settings, patch);
  const model = catalog.models.find(({ id }) => id === (settings.model || catalog.defaultModel));
  const chooseSpeed = async () => {
    const chosen = await chooseOption(
      m(msg("Speed")),
      READ_ALOUD_SPEEDS.map((speed) => ({
        title: speedLabel(speed),
        selected: speed === settings.speed,
      })),
    );
    const speed = READ_ALOUD_SPEEDS[chosen];
    if (speed !== undefined && speed !== settings.speed) change({ speed });
  };
  const keyProvider = catalog.apiKeyProvider;
  const missingKey = keyProvider !== null && keys?.[keyProvider] === false;
  const environmentName = environment ?? m(msg("This environment"));
  const problem = missingKey
    ? canManage
      ? m(
          msg`${{ environment: environmentName }} has no ${{ company: CLOUD_SPEECH_PROVIDER_NAMES[keyProvider] }} API key. Add one under Speech API key.`,
        )
      : m(
          msg`${{ environment: environmentName }} has no ${{ company: CLOUD_SPEECH_PROVIDER_NAMES[keyProvider] }} API key. Ask an administrator there to add one.`,
        )
    : failed
      ? m(
          msg(
            "Could not load speech models. Check the environment connection and speech server setup.",
          ),
        )
      : (catalog.error ?? (state.id === PREVIEW_ID ? state.error : undefined));
  return (
    <SettingsPage>
      <GroupedSection
        footer={m(
          msg(
            "Hosted providers receive response text through your selected environment, use API billing, and share keys with dictation. A local model runs on that environment. Playback stops when you leave the thread.",
          ),
        )}
        problem={problem}
      >
        <GroupedRow
          title={m(msg("Speech provider"))}
          subtitle={providerDetail(settings, environment, m)}
          chevron
          onPress={() => navigation.push("ReadAloudProvider")}
        />
        {provider !== "off" && catalog.supportsModelSelection && catalog.models.length > 0 ? (
          <GroupedRow
            title={m(msg({ context: "text-to-speech model setting" })`Model`)}
            subtitle={model?.name ?? (settings.model || m(msg("Choose a model")))}
            chevron
            onPress={() => navigation.push("ReadAloudChoice", { kind: "model" })}
          />
        ) : null}
        {provider === "system" ||
        (provider !== "off" && catalog.supportsVoiceSelection && catalog.models.length > 0) ? (
          <GroupedRow
            title={m(msg({ context: "the speaker voice used to read text aloud" })`Voice`)}
            subtitle={
              voices.find(({ id }) => id === settings.voice)?.name ??
              (settings.voice || m(msg({ context: "default voice" })`Default`))
            }
            chevron
            onPress={() => navigation.push("ReadAloudChoice", { kind: "voice" })}
          />
        ) : null}
        {provider === "off" ? null : (
          <>
            <GroupedRow
              title={m(msg("Speed"))}
              subtitle={speedLabel(settings.speed)}
              onPress={() => void chooseSpeed()}
            />
            <ToggleRow
              title={m(msg("Background playback"))}
              value={settings.backgroundPlayback}
              onChange={(backgroundPlayback) => change({ backgroundPlayback })}
            />
            <ToggleRow
              title={m(msg("Skip code blocks"))}
              value={settings.skipCodeBlocks}
              onChange={(skipCodeBlocks) => change({ skipCodeBlocks })}
            />
            <ActionRow
              icon={previewing ? "stop.fill" : "speaker.wave.2"}
              title={previewing ? m(msg("Stop preview")) : m(msg("Play preview"))}
              onPress={() => {
                if (previewing) return readAloudController.stop();
                void readAloudController.start(
                  PREVIEW_ID,
                  m(msg("This is T3 Code. Your agent’s response is ready to read aloud.")),
                  settings,
                );
              }}
            />
          </>
        )}
      </GroupedSection>
      {prepared !== null && provider === "local" && model?.install ? (
        <ModelSection
          key={`${settings.environmentId}:${model.id}`}
          prepared={prepared}
          modelId={model.id}
          install={model.install}
          canManage={canManage}
          refreshing={refreshing}
          refresh={refresh}
          title={m(msg("Local model"))}
          footer={m(
            msg("Runs on the selected environment, so replies are read without leaving it."),
          )}
          labels={{
            download: m(msg`Download ${{ name: model.name }}`),
            cancel: m(msg`Cancel ${{ name: model.name }} download`),
            remove: m(msg`Remove ${{ name: model.name }}`),
          }}
        />
      ) : null}
      {prepared !== null && provider !== "off" && catalog.wordTimingModel ? (
        <ModelSection
          key={`${settings.environmentId}:${WORD_TIMING_MODEL_ID}`}
          prepared={prepared}
          modelId={WORD_TIMING_MODEL_ID}
          install={catalog.wordTimingModel}
          canManage={canManage}
          refreshing={refreshing}
          refresh={refresh}
          title={m(msg("Word timing"))}
          footer={m(
            msg(
              "Follows each spoken word exactly and starts reading right at the word you pick. Without it, the highlight is estimated. The model is for non-commercial use only.",
            ),
          )}
          labels={{
            download: m(msg("Download the word timing model")),
            cancel: m(msg("Cancel word timing download")),
            remove: m(msg("Delete the word timing model")),
          }}
        />
      ) : null}
      {prepared !== null && keyProvider !== null && canManage ? (
        <GroupedSection
          footer={
            missingKey ? undefined : m(msg("Read aloud uses the key already saved for dictation."))
          }
        >
          <GroupedRow
            title={m(msg("Speech API key"))}
            subtitle={CLOUD_SPEECH_PROVIDER_NAMES[keyProvider]}
            chevron
            onPress={() => navigation.push("CloudVoice", { environmentId: prepared.environmentId })}
          />
        </GroupedSection>
      ) : null}
    </SettingsPage>
  );
}

/** A model the environment downloads: get it, stop getting it, or delete it. */
function ModelSection(props: {
  readonly prepared: PreparedConnection;
  readonly modelId: string;
  readonly install: Install;
  readonly canManage: boolean;
  readonly refreshing: boolean;
  readonly refresh: () => void;
  readonly title: string;
  readonly footer: string;
  readonly labels: { readonly download: string; readonly cancel: string; readonly remove: string };
}) {
  const m = useMessages();
  const { prepared, modelId, install, refresh, refreshing, labels } = props;
  const [requested, setRequested] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const downloading = requested || install.state === "downloading" || install.state === "verifying";
  // Waits for the catalog on its way; refreshing again would start it over.
  useEffect(() => {
    if (!downloading || refreshing) return;
    const timer = setTimeout(refresh, 1_000);
    return () => clearTimeout(timer);
  }, [downloading, refreshing, refresh]);
  const run = async (action: "download" | "cancel" | "remove") => {
    setError(undefined);
    if (action === "download") setRequested(true);
    try {
      await runSpeech(
        action === "download"
          ? downloadSpeechSynthesisModel(prepared, modelId)
          : action === "cancel"
            ? cancelSpeechSynthesisModelDownload(prepared, modelId)
            : removeSpeechSynthesisModel(prepared, modelId),
      );
    } catch (cause) {
      setError(
        isSpeechModelBusyError(cause)
          ? m(
              msg(
                "Only one model can be downloaded or changed at a time. Wait for the current one to finish, then try again.",
              ),
            )
          : action === "download"
            ? (speechModelDownloadErrorDetail(cause) ??
              m(
                msg(
                  "Could not download the model. Check the environment’s connection and disk space.",
                ),
              ))
            : m(msg("Could not change the model. Try again.")),
      );
    }
    setRequested(false);
    refresh();
  };
  const percent =
    install.downloaded === undefined ? 0 : Math.round((install.downloaded / install.size) * 100);
  return (
    <GroupedSection title={props.title} footer={props.footer} problem={error}>
      {downloading ? (
        <ActionRow
          icon="xmark"
          title={labels.cancel}
          line={
            install.state === "verifying"
              ? m(msg("Verifying…"))
              : m(msg`${{ percent }}% downloaded`)
          }
          disabled={!props.canManage}
          onPress={() => void run("cancel")}
        />
      ) : install.state === "installed" ? (
        <ConfirmRow
          icon="trash"
          title={labels.remove}
          confirmTitle={labels.remove}
          detail={m(msg("Installed"))}
          destructive
          disabled={!props.canManage}
          onConfirm={() => void run("remove")}
        />
      ) : (
        <ActionRow
          icon="arrow.down"
          title={labels.download}
          line={m(msg`${{ size: Math.round(install.size / 1024 / 1024) }} MB`)}
          disabled={!props.canManage}
          onPress={() => void run("download")}
        />
      )}
    </GroupedSection>
  );
}

/** Where speech is made: nowhere, on the phone, or on an environment by a local or hosted model. */
export function ReadAloudProviderScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const settings = useReadAloudSettings();
  const symbolOf = useEnvironmentSymbol();
  const environments = [...useAtomValue(environmentPresentations.presentationsAtom).values()].map(
    ({ entry }) => entry.target,
  );
  const choose = (provider: ReadAloudSettings["provider"], environmentId: EnvironmentId | null) => {
    if (settings.provider !== provider || settings.environmentId !== environmentId) {
      changeReadAloud(settings, { provider, environmentId, model: "", voice: "" });
    }
    navigation.goBack();
  };
  const chooseCloud = async (
    provider: CloudSpeechSynthesisProvider,
    environment: { readonly environmentId: EnvironmentId; readonly label: string },
  ) => {
    const chosen =
      settings.provider === provider && settings.environmentId === environment.environmentId;
    const confirmed =
      chosen ||
      (await confirmAlert({
        title: m(msg`Read replies aloud with ${{ name: READ_ALOUD_LABELS[provider] }}?`),
        message: m(
          msg`Replies you play are sent to ${{ company: CLOUD_SPEECH_PROVIDER_NAMES[provider] }} through ${{ environment: environment.label }}, which bills its API key. The key is shared with dictation.`,
        ),
        confirmTitle: m(msg`Use ${{ provider: READ_ALOUD_LABELS[provider] }}`),
      }));
    if (confirmed) choose(provider, environment.environmentId);
  };
  return (
    <SettingsPage>
      <GroupedSection>
        <ChoiceRow
          title={m(msg({ context: "read aloud disabled" })`Off`)}
          selected={settings.provider === "off"}
          onPress={() => choose("off", null)}
        />
        <ChoiceRow
          title={m(msg("System voices"))}
          selected={settings.provider === "system"}
          onPress={() => choose("system", null)}
        />
      </GroupedSection>
      {environments.length > 0 ? (
        <GroupedSection title={m(msg("On an environment"))}>
          {environments.map(({ environmentId, label }) => (
            <ChoiceRow
              key={environmentId}
              icon={symbolOf(environmentId)}
              title={label}
              selected={settings.provider === "local" && settings.environmentId === environmentId}
              onPress={() => choose("local", environmentId)}
            />
          ))}
        </GroupedSection>
      ) : null}
      {environments.map((environment) => (
        <GroupedSection
          key={environment.environmentId}
          title={m(msg`Cloud via ${{ environment: environment.label }}`)}
        >
          {CloudSpeechSynthesisProvider.literals.map((provider) => (
            <ChoiceRow
              key={provider}
              title={READ_ALOUD_LABELS[provider]}
              selected={
                settings.provider === provider &&
                settings.environmentId === environment.environmentId
              }
              onPress={() => void chooseCloud(provider, environment)}
            />
          ))}
        </GroupedSection>
      ))}
    </SettingsPage>
  );
}

/** Picks the speech model or voice from a list that can be long. */
export function ReadAloudChoiceScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { kind } = useRoute().params as SettingsRoutes["ReadAloudChoice"];
  const settings = useReadAloudSettings();
  const { catalog } = useCatalog(settings);
  const voices = useVoices(settings, catalog);
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const choices: ReadonlyArray<{ id: string; name: string; description?: string }> =
    kind === "voice"
      ? [{ id: "", name: m(msg({ context: "default voice" })`Default`) }, ...voices]
      : catalog.models.map(({ id, name, install, recommended }) => ({
          id,
          name,
          ...(install === undefined
            ? { description: id }
            : recommended
              ? { description: m(msg("Recommended")) }
              : {}),
        }));
  const needle = foldSearchText(query.trim());
  const matches = choices.filter(({ id, name }) =>
    foldSearchText(`${name} ${id}`).includes(needle),
  );
  const shown = showAll ? matches : matches.slice(0, SHOWN_CHOICES);
  const selected = kind === "voice" ? settings.voice : settings.model || catalog.defaultModel;
  const search = kind === "voice" ? m(msg("Search voices")) : m(msg("Search speech models"));
  const count = matches.length;
  const choose = (id: string) => {
    changeReadAloud(settings, kind === "voice" ? { voice: id } : { model: id, voice: "" });
    navigation.goBack();
  };
  if (kind === "voice" && voices.length === 0) {
    // A provider that names no voices takes one by its id.
    return (
      <SettingsPage>
        <GroupedSection>
          <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 6, paddingBottom: 6 }}>
            <TextInput
              defaultValue={settings.voice}
              placeholder={m(msg("Default voice"))}
              onTextChanged={({ text }) => changeReadAloud(settings, { voice: text.trim() })}
              layout={{ height: 44 }}
            />
          </View>
        </GroupedSection>
        <Note>{m(msg("Read-aloud voice"))}</Note>
      </SettingsPage>
    );
  }
  return (
    <SettingsPage lazy>
      <GroupedSection key="choices">
        <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 6, paddingBottom: 6 }}>
          <TextInput
            defaultValue=""
            placeholder={search}
            onTextChanged={({ text }) => setQuery(text)}
            layout={{ height: 44 }}
          />
        </View>
        {shown.map(({ id, name, description }) => (
          <ChoiceRow
            key={id}
            title={name}
            {...(description === undefined ? {} : { description })}
            selected={id === selected}
            onPress={() => choose(id)}
          />
        ))}
        {count === 0 ? (
          <TextBlock
            lines={[
              kind === "voice" ? m(msg("No voice matches.")) : m(msg("No speech model matches.")),
            ]}
          />
        ) : count > shown.length ? (
          <ActionRow
            icon="chevron.down"
            title={
              kind === "voice"
                ? m(
                    msg`${plural({ count }, { one: part`Show all ${{ count }} voices`, other: part`Show all ${{ count }} voices` })}`,
                  )
                : m(
                    msg`${plural({ count }, { one: part`Show all ${{ count }} models`, other: part`Show all ${{ count }} models` })}`,
                  )
            }
            onPress={() => setShowAll(true)}
          />
        ) : null}
      </GroupedSection>
    </SettingsPage>
  );
}
