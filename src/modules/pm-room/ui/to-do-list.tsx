import type { ToDo } from "./to-do";

/** Each line can be begun: its button writes a ready sentence into the chat, and the owner sends it. */
export function ToDoList({ items, promptAvailable, onPrompt }: {
  items: readonly ToDo[];
  promptAvailable: boolean;
  onPrompt(text: string): void;
}): React.JSX.Element | null {
  if (items.length === 0) return null;
  return (
    <ul className="go-panel-rows">
      {items.map(({ id, title, says, request }) => (
        <li key={id}>
          <span><strong>{title}</strong><small>{says}</small></span>
          <button type="button" className="go-sidebar-small-btn" aria-label={"Взять в работу: " + title} disabled={!promptAvailable} onClick={() => onPrompt(request)}>
            Взять в работу
          </button>
        </li>
      ))}
    </ul>
  );
}
