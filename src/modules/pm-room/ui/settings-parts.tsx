/** What a row of the settings is built of: a name, what follows from it, and one control. */

/** Marks a value that differs here from the common settings, or would if those changed. */
export function OwnMark({ shown }: { shown: boolean }): React.JSX.Element | null {
  return shown ? <span className="go-sidebar-own">своё</span> : null;
}

export function SettingRow({ name, says, isOwn = false, labelFor, isWide = false, children }: {
  name: string;
  says?: string | undefined;
  isOwn?: boolean | undefined;
  /** The id of the field. Without one the control carries the name itself. */
  labelFor?: string;
  /** The control stands below, over the whole width. */
  isWide?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const title = <>{name} <OwnMark shown={isOwn} /></>;
  return (
    <div className={isWide ? "go-set-row go-set-row-wide" : "go-set-row"}>
      <div>
        {labelFor === undefined ? <strong>{title}</strong> : <label htmlFor={labelFor}>{title}</label>}
        {says === undefined ? null : <p>{says}</p>}
      </div>
      {children}
    </div>
  );
}

export function Segmented<Value extends string>({ name, value, options, disabled, onChange }: {
  name: string; value: Value; options: readonly (readonly [value: Value, words: string])[]; disabled: boolean; onChange(value: Value): void;
}): React.JSX.Element {
  return (
    <div className="go-set-segments" role="group" aria-label={name}>
      {options.map(([option, words]) => (
        <button key={option} type="button" aria-pressed={option === value} disabled={disabled} onClick={() => { if (option !== value) onChange(option); }}>{words}</button>
      ))}
    </div>
  );
}

export function Stepper({ name, value, least, most, disabled, onChange }: {
  name: string; value: number; least: number; most: number; disabled: boolean; onChange(value: number): void;
}): React.JSX.Element {
  return (
    <div className="go-sidebar-stepper" role="group" aria-label={name}>
      <button type="button" aria-label={name + ": меньше"} disabled={disabled || value <= least} onClick={() => onChange(Math.max(least, value - 1))}>−</button>
      <strong>{value}</strong>
      <button type="button" aria-label={name + ": больше"} disabled={disabled || value >= most} onClick={() => onChange(Math.min(most, value + 1))}>+</button>
    </div>
  );
}

export function Switch({ name, isOn, disabled, onChange }: { name: string; isOn: boolean; disabled: boolean; onChange(isOn: boolean): void }): React.JSX.Element {
  return <button type="button" role="switch" className="go-set-switch" aria-checked={isOn} aria-label={name} disabled={disabled} onClick={() => onChange(!isOn)}><span /></button>;
}
