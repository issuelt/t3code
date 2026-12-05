import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";

function mountList(container: HTMLElement, names: readonly string[]) {
  const list = document.createElement("ul");
  list.style.cssText = "position: relative; margin: 0; padding: 0; width: 200px; list-style: none";
  const pressed: string[] = [];
  const rows = new Map<string, HTMLLIElement>();
  const add = (name: string) => {
    const row = document.createElement("li");
    row.style.height = "40px";
    const button = document.createElement("button");
    button.textContent = name;
    button.addEventListener("click", () => pressed.push(name));
    row.append(button);
    list.append(row);
    rows.set(name, row);
  };
  for (const name of names) add(name);
  container.append(list);
  const guard = createSidebarShiftGuard(list);
  return {
    pressed,
    guard,
    button: (name: string) => rows.get(name)!.querySelector("button")!,
    add,
    remove: (name: string) => rows.get(name)!.remove(),
    [Symbol.dispose]: () => guard.dispose(),
  };
}

// Fake timers would not do: the browser runner advances them with real time while a userEvent
// command runs, so a slow click could outlast the guard's window before its press lands.
function manualClock() {
  let now = 0;
  const spy = vi.spyOn(performance, "now").mockImplementation(() => now);
  return {
    advance: (ms: number) => void (now += ms),
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

// userEvent cannot hold the mouse, so `act` runs inside the real press, after the guard saw it.
function duringPress(act: () => void) {
  const listener = () => act();
  window.addEventListener("pointerdown", listener, { capture: true, once: true });
  return {
    [Symbol.dispose]: () => window.removeEventListener("pointerdown", listener, { capture: true }),
  };
}

describe("sidebar shift guard", () => {
  it("drops a press on a row that slid up on its own, then accepts it after the delay", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using clock = manualClock();

    list.remove("A");
    list.guard.update();
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual([]);

    clock.advance(500);
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["B"]);
  });

  it("keeps rows that did not move, or barely moved, clickable", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using _clock = manualClock();

    list.remove("C");
    list.button("A").closest("ul")!.style.paddingTop = "2px";
    list.guard.update();
    await userEvent.click(list.button("A"));
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["A", "B"]);
  });

  it("keeps rows clickable when an empty list first fills", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, []);
    using _clock = manualClock();

    list.add("A");
    list.add("B");
    list.guard.update();
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["B"]);
  });

  it("ignores empty-state placeholders when a list first fills", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, []);
    using _clock = manualClock();

    const ul = screen.container.querySelector("ul")!;
    const empty = document.createElement("li");
    empty.dataset.sidebarEmptyState = "";
    empty.style.height = "60px";
    ul.append(empty);
    list.guard.update();

    empty.remove();
    list.add("A");
    list.guard.update();
    await userEvent.click(list.button("A"));
    expect(list.pressed).toEqual(["A"]);
  });

  it("keeps rows appearing below existing top rows clickable, while guarding rows inserted into occupied space", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["Home"]);
    using clock = manualClock();

    list.add("A");
    list.guard.update();
    await userEvent.click(list.button("A"));
    expect(list.pressed).toEqual(["A"]);

    clock.advance(500);
    const ul = screen.container.querySelector("ul")!;
    const inserted = document.createElement("li");
    inserted.style.height = "40px";
    const insertedButton = document.createElement("button");
    insertedButton.textContent = "Urgent";
    insertedButton.addEventListener("click", () => list.pressed.push("Urgent"));
    inserted.append(insertedButton);
    ul.prepend(inserted);
    list.guard.update();
    await userEvent.click(insertedButton);
    expect(list.pressed).toEqual(["A"]);
  });

  it("guards a row appended into space another row just vacated in a back-to-back update", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B"]);
    using clock = manualClock();

    list.remove("A");
    list.guard.update();

    clock.advance(50);
    list.add("C");
    list.guard.update();

    await userEvent.click(list.button("C"));
    expect(list.pressed).toEqual([]);

    clock.advance(500);
    await userEvent.click(list.button("C"));
    expect(list.pressed).toEqual(["C"]);
  });

  it("lets the user act on the row their own press moved", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using _clock = manualClock();
    list.button("A").addEventListener("click", () => {
      list.remove("A");
      list.guard.update();
    });

    await userEvent.click(list.button("A"));
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["A", "B"]);
  });

  it("clears an earlier mark when the user's own input moves the row again", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C", "D"]);
    using _clock = manualClock();

    list.remove("A");
    list.guard.update();
    await userEvent.keyboard("{Escape}");
    list.remove("B");
    list.guard.update();
    await userEvent.click(list.button("C"));
    expect(list.pressed).toEqual(["C"]);
  });

  it("still guards a move that lands while the user types into a field", async () => {
    await using screen = await render(null);
    const field = document.createElement("input");
    screen.container.append(field);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using _clock = manualClock();

    field.focus();
    await userEvent.keyboard("x");
    list.remove("A");
    list.guard.update();
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual([]);
  });

  it("keeps a held press dropped until its release, whatever happens before", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using clock = manualClock();

    list.remove("A");
    list.guard.update();
    using _hold = duringPress(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift" }));
      const other = { bubbles: true, pointerId: 9 };
      screen.container.dispatchEvent(new PointerEvent("pointerdown", other));
      screen.container.dispatchEvent(new PointerEvent("pointerup", other));
      clock.advance(1_000);
    });
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual([]);
  });

  it("lets keyboard activation through while a dropped press is held", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using _clock = manualClock();

    list.remove("A");
    list.guard.update();
    list
      .button("B")
      .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 9 }));
    list.button("C").focus();
    await userEvent.keyboard("{Enter}");
    expect(list.pressed).toEqual(["C"]);
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    expect(
      list
        .button("C")
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
    ).toBe(true);
  });

  it("ends a dropped press the browser cancels", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using clock = manualClock();

    list.remove("A");
    list.guard.update();
    const touch = { bubbles: true, pointerId: 9, pointerType: "touch" };
    list.button("B").dispatchEvent(new PointerEvent("pointerdown", touch));
    list.button("B").dispatchEvent(new PointerEvent("pointercancel", touch));
    clock.advance(500);
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["B"]);
  });
});
