import { useId, useState } from "react";

/**
 * A text setting that is saved at once has to be finished first: with Enter or by leaving the field. What is being
 * typed stays here, also while the saved value changes elsewhere.
 */
export function TextSetting(props: {
  label: string;
  /** Stands beside the label. */
  mark?: React.ReactNode;
  value: string;
  placeholder?: string;
  /** What to know about the field while nothing is being typed. */
  note?: string;
  disabled: boolean;
  problemOf(text: string): string | null;
  onCommit(text: string): void;
}): React.JSX.Element {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? props.value;
  const problem = draft === null ? null : props.problemOf(draft.trim());

  const commit = (): void => {
    if (draft === null || problem !== null || props.disabled) return;
    setDraft(null);
    if (draft.trim() !== props.value) props.onCommit(draft.trim());
  };

  return (
    <div className="go-sidebar-field">
      <label htmlFor={id}>{props.label} {props.mark}</label>
      <input
        id={id}
        type="text"
        value={text}
        placeholder={props.placeholder}
        disabled={props.disabled}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        aria-invalid={problem !== null}
        aria-describedby={id + "-note"}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          } else if (event.key === "Escape") {
            setDraft(null);
          }
        }}
      />
      <small id={id + "-note"} role={problem === null ? undefined : "alert"}>
        {problem ?? (draft === null || draft.trim() === props.value ? props.note ?? "" : "Не сохранено. Нажмите Enter или выйдите из поля.")}
      </small>
    </div>
  );
}
