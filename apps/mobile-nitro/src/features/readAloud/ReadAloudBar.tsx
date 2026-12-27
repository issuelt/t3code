import {
  getReadAloudAway,
  scrollToReadAloud,
  subscribeReadAloudAway,
} from "@t3tools/client-runtime/read-aloud-follow";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { READ_ALOUD_SPEEDS } from "@t3tools/contracts/readAloud";
import { LevelMeterView } from "app-t3uikit";
import { msg } from "gt-i18n";
import {
  registerView,
  type SharedViewProps,
  Text,
  View,
  viewPropsSetters,
} from "nitro-ui-renderer";
import { useEffect, useRef, useSyncExternalStore } from "react";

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
/** Room for the 24 bars HybridLevelMeterView draws, 2 dp wide and 2 dp apart. */
const METER = { width: 94, height: 16 } as const;
const CENTERED = { alignItems: "center", justifyContent: "center" } as const;

interface LevelMeterProps extends SharedViewProps {
  color?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    LevelMeterView: { view: LevelMeterView; props: LevelMeterProps };
  }
}

const NativeLevelMeter = registerView("LevelMeterView", () => new LevelMeterView(), {
  ...viewPropsSetters,
  color: (view, value) => {
    view.color = value ?? "";
  },
});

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
  const { playing } = props;
  const theme = useTheme();
  const meter = useRef<LevelMeterView>(null);
  // Outside React, so a level, which comes 20 times a second, renders and lays out nothing.
  useEffect(() => {
    if (!playing) return;
    const view = meter.current;
    const stop = readAloudController.subscribeLevel((level) => view?.push(level));
    return () => {
      stop();
      view?.clear();
    };
  }, [playing]);
  return <NativeLevelMeter ref={meter} color={theme.foreground} layout={METER} />;
}
