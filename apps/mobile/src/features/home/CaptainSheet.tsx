import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useAppActive } from "../../lib/appState";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import type { CaptainPanelTarget } from "./captainClient";
import { useCaptainUI } from "./CaptainControls";
import { CaptainPanel } from "./CaptainPanel";

export function CaptainSheet({ route }: StaticScreenProps<CaptainPanelTarget>) {
  const navigation = useNavigation();
  const active = useAppActive();
  const focused = useIsFocused();
  const insets = useSafeAreaInsets();
  const ui = useCaptainUI();
  const title = ui.copy[route.params.mode];
  const close = () => {
    if (navigation.isFocused()) navigation.goBack();
  };
  const content = (
    <NativeScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        paddingTop: 12,
        paddingBottom: (Platform.OS === "ios" ? 0 : insets.bottom) + 16,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      {active && focused ? (
        <CaptainPanel
          key={JSON.stringify(route.params)}
          {...ui}
          params={route.params}
          close={close}
        />
      ) : null}
    </NativeScrollView>
  );
  return (
    <View className="flex-1 bg-sheet" collapsable={false}>
      {Platform.OS === "ios" ? (
        <>
          <SheetHeader presentation="native" title={title} onClose={close} />
          {content}
        </>
      ) : (
        <>
          <AppBar sheet title={title} hideBottomBorder onBack={close} />
          <ScreenContent>{content}</ScreenContent>
        </>
      )}
    </View>
  );
}
