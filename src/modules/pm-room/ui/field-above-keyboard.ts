import { type RefObject, useEffect, useRef } from "react";

/** For a text field inside a chat: BB keeps its own message field above the keyboard of a phone, and that one would cover it. */
export function useFieldAboveKeyboard(): RefObject<HTMLTextAreaElement | null> {
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const showField = (): void => {
      // In the frame of the resize BB puts the chat back to where it was, so this comes after it.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (field.current !== null && document.activeElement === field.current) field.current.scrollIntoView({ block: "start" });
      }));
    };
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", showField);
    return () => viewport?.removeEventListener("resize", showField);
  }, []);
  return field;
}
