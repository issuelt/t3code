import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import { expect, it, vi } from "vite-plus/test";

import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { render } from "../../../test/render";
import type { ChatComposerHandle } from "./ChatComposer";
import { useChatShortcuts } from "./useChatShortcuts";

const shortcutContext = {
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: true,
  isDesktop: false,
  modelPickerOpen: false,
};

function Chat(props: { menuOpen: boolean; navigated: () => void; filePicker: () => void }) {
  useChatShortcuts({
    enabled: true,
    keybindings: compileResolvedKeybindingsConfig([
      { key: "ctrl+p", command: "filePicker.toggle" satisfies KeybindingCommand },
    ]),
    scriptKeybindings: [],
    getShortcutContext: () => ({ ...shortcutContext, composerFocus: true, composerEmpty: true }),
    threadFindActive: false,
    threadFindKey: "env-1:thread-1",
    composerRef: {
      current: {
        handleMenuNavigationKey: (event: KeyboardEvent) => {
          if (!props.menuOpen || event.key !== "p" || !event.ctrlKey) return false;
          props.navigated();
          return true;
        },
        insertTextAtEnd: () => true,
        isModelPickerOpen: () => false,
        toggleModelPicker: () => {},
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: { "filePicker.toggle": () => props.filePicker() },
    fallback: () => undefined,
  });
  return null;
}

const options = { router: false } as const;

it("gives composer menu navigation priority over global Control+P only while handled", async () => {
  const navigated = vi.fn();
  const filePicker = vi.fn();
  await using screen = await render(
    <Chat menuOpen navigated={navigated} filePicker={filePicker} />,
    options,
  );
  const press = () => {
    const event = new KeyboardEvent("keydown", { key: "p", ctrlKey: true, cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  };
  press();
  expect(navigated).toHaveBeenCalledTimes(1);
  expect(filePicker).not.toHaveBeenCalled();
  await screen.rerender(<Chat menuOpen={false} navigated={navigated} filePicker={filePicker} />);
  press();
  expect(navigated).toHaveBeenCalledTimes(1);
  expect(filePicker).toHaveBeenCalledTimes(1);
});
