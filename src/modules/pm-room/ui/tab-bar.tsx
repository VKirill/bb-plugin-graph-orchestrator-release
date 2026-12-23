import { useRef } from "react";

export interface Tab<Id extends string> {
  id: Id;
  label: string;
  /** A small number beside the name, and the name in words for whoever does not see it. */
  count?: { value: number; says: string } | undefined;
}

/** A row of tabs. Arrows, Home and End choose the neighbour and take the focus along. */
export function TabBar<Id extends string>(props: {
  label: string;
  tabs: readonly Tab<Id>[];
  active: Id;
  /** The name of a tab is `<idBase>-tab-<id>`; its panel refers to it. */
  idBase: string;
  panelId?: string;
  onSelect(id: Id): void;
  className: string;
  tabClass: string;
  activeTabClass: string;
}): React.JSX.Element {
  const { tabs, active, idBase } = props;
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (event: React.KeyboardEvent, index: number): void => {
    const last = tabs.length - 1;
    const next = event.key === "ArrowRight" ? (index === last ? 0 : index + 1)
      : event.key === "ArrowLeft" ? (index === 0 ? last : index - 1)
        : event.key === "Home" ? 0 : event.key === "End" ? last : null;
    if (next === null) return;
    event.preventDefault();
    props.onSelect(tabs[next]!.id);
    buttons.current[next]?.focus();
  };
  return (
    <div className={props.className} role="tablist" aria-label={props.label}>
      {tabs.map(({ id, label, count }, index) => (
        <button
          key={id}
          ref={(element) => { buttons.current[index] = element; }}
          type="button"
          role="tab"
          id={idBase + "-tab-" + id}
          aria-selected={id === active}
          aria-controls={props.panelId}
          aria-label={count?.says}
          tabIndex={id === active ? 0 : -1}
          className={props.tabClass + (id === active ? " " + props.activeTabClass : "")}
          onClick={() => props.onSelect(id)}
          onKeyDown={(event) => move(event, index)}
        >
          {label}{count === undefined ? null : <span className="go-tab-count">{count.value}</span>}
        </button>
      ))}
    </div>
  );
}
