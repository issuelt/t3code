import {
  getReadAloudAway,
  scrollToReadAloud,
  subscribeReadAloudAway,
} from "@t3tools/client-runtime/read-aloud-follow";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { READ_ALOUD_SPEEDS } from "@t3tools/contracts/readAloud";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useEffect, useState, useSyncExternalStore } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { savePreferences } from "../../state/preferences.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { readAloudController } from "./playback.ts";
import { useReadAloudSettings } from "./ReadAloudButton.tsx";
import { alertReadAloudError } from "./readAloudView.ts";

const HEIGHT = 44;
const BARS = 24;
const BAR_WIDTH = 2;
const BAR_HEIGHT = 16;
const REST_HEIGHT = 3;
const SILENT: ReadonlyArray<number> = Array<number>(BARS).fill(0);
const CENTERED = { alignItems: "center", justifyContent: "center" } as const;

/** Stops the thread's reading when it closes or another thread shows; screens over it keep it. */
export function ReadAloudLeaveGuard(props: { readonly threadRef: ScopedThreadRef }) {
  const prefix = `${props.threadRef.environmentId}:${props.threadRef.threadId}:`;
  const focused = useIsFocused();
  useEffect(() => {
    const { id } = readAloudController.getSnapshot();
    if (focused && id !== null && !id.startsWith(prefix)) readAloudController.stop();
  }, [focused, prefix]);
  useEffect(
    () => () => {
      if (readAloudController.getSnapshot().id?.startsWith(prefix)) readAloudController.stop();
    },
    [prefix],
  );
  return null;
}

/** apps/mobile's ReadAloudBar above the composer: loudness, speed, pause, stop and the way back. */
export function ReadAloudBar(props: { readonly threadRef: ScopedThreadRef }) {
  const { id, status } = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  if (
    !id?.startsWith(`${props.threadRef.environmentId}:${props.threadRef.threadId}:`) ||
    status === "idle" ||
    status === "error"
  ) {
    return null;
  }
  return <Controls id={id} status={status} />;
}

function Controls(props: {
  readonly id: string;
  readonly status: "loading" | "playing" | "paused";
}) {
  const { id, status } = props;
  const theme = useTheme();
  const m = useMessages();
  const settings = useReadAloudSettings();
  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  const speedLabel = (speed: number) => m(msg`${{ speed: speedFormat.format(speed) }}×`);
  const away = useSyncExternalStore(subscribeReadAloudAway, getReadAloudAway);
  const reportError = () => alertReadAloudError(id);
  return (
    <GlassSurface
      cornerRadius={HEIGHT / 2}
      layout={{ height: HEIGHT, flexDirection: "row", alignItems: "center" }}
    >
      {status === "loading" ? (
        <View layout={{ width: HEIGHT, height: HEIGHT, ...CENTERED }}>
          <ActivityIndicator layout={{ width: 16, height: 16 }} />
        </View>
      ) : (
        <BarButton
          title={status === "playing" ? m(msg("Pause reading")) : m(msg("Resume reading"))}
          icon={status === "playing" ? "pause" : "play.fill"}
          onPress={() => {
            if (status === "playing") readAloudController.pause();
            else void readAloudController.resume().then(reportError);
          }}
        />
      )}
      <View layout={{ flex: 1, flexDirection: "row", alignItems: "center" }}>
        {away?.id === id ? (
          <Pressable
            onPress={scrollToReadAloud}
            layout={{ height: HEIGHT, flexDirection: "row", alignItems: "center", gap: 4 }}
          >
            <Icon
              name={away.side === "above" ? "arrow.up" : "arrow.down"}
              size={12}
              color={theme.icon}
            />
            <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
              {m(msg("Jump to current"))}
            </Text>
          </Pressable>
        ) : (
          <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {status === "loading"
              ? m(msg("Preparing to read"))
              : status === "paused"
                ? m(msg("Paused"))
                : m(msg("Reading aloud"))}
          </Text>
        )}
      </View>
      <Waveform playing={status === "playing"} />
      <View
        layout={{
          width: 64,
          height: HEIGHT,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: 4,
        }}
      >
        <Text fontSize={14} fontWeight="medium" color={theme.secondary} numberOfLines={1}>
          {speedLabel(settings.speed)}
        </Text>
        <Icon name="chevron.down" size={10} color={theme.iconMuted} />
        <MenuOverlay
          accessibilityTitle={m(msg("Playback speed"))}
          items={READ_ALOUD_SPEEDS.map((speed) => ({
            id: String(speed),
            title: speedLabel(speed),
            group: "",
            on: speed === settings.speed,
          }))}
          onSelect={(value) => {
            const speed = Number(value);
            if (speed === settings.speed) return;
            void savePreferences({ readAloud: { ...settings, speed } });
            void readAloudController.setSpeed(speed)?.then(reportError);
          }}
        />
      </View>
      <BarButton
        title={m(msg("Stop reading"))}
        icon="stop.fill"
        onPress={readAloudController.stop}
      />
    </GlassSurface>
  );
}

function BarButton(props: {
  readonly title: string;
  readonly icon: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityTitle={props.title}
      layout={{ width: HEIGHT, height: HEIGHT, ...CENTERED }}
    >
      <Icon name={props.icon} size={13} color={theme.secondary} />
    </Pressable>
  );
}

function Waveform(props: { readonly playing: boolean }) {
  const theme = useTheme();
  const [levels, setLevels] = useState(SILENT);
  useEffect(
    () =>
      readAloudController.subscribeLevel((level) =>
        setLevels((current) => [...current.slice(1), level]),
      ),
    [],
  );
  const shown = props.playing ? levels : SILENT;
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{ height: HEIGHT, flexDirection: "row", alignItems: "center", gap: 2 }}
    >
      {shown.map((level, index) => (
        <View
          // Bars are positional: index is the slot, its height the level shifting through it.
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          layout={{ width: BAR_WIDTH, height: Math.max(REST_HEIGHT, level * BAR_HEIGHT) }}
          style={{
            background: theme.foreground,
            cornerRadius: BAR_WIDTH / 2,
            opacity: 0.3 + level * 0.55,
          }}
        />
      ))}
    </View>
  );
}
