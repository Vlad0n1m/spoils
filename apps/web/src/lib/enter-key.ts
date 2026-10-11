import type { KeyboardEvent } from "react";

/**
 * Enter in a text field runs `action`, with no <form> around it: the iDos Games frame is sandboxed
 * without allow-forms, where a form submit is dropped without a sound (FTUE 11.10: Friends Add, the
 * link code, Add email and Market Sell did nothing there). Those fields call their action from the
 * button's click and from this key handler instead. An Enter that confirms an IME composition is left
 * alone.
 */
export function onEnterKey(action: () => void) {
  return (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    action();
  };
}
