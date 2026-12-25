/** What the tabs of the side panel are built of. */
import { useState } from "react";
import { plural } from "./run-words";

export interface Step {
  key: string;
  title: string;
  state: "done" | "now" | "ahead";
  note?: string;
}

export function PanelGroup({ title, side, children }: { title: string; side?: React.ReactNode; children: React.ReactNode }): React.JSX.Element {
  return (
    <section className="go-panel-group" aria-label={title}>
      <div className="go-panel-group-head"><h3>{title}</h3>{side === undefined ? null : <span>{side}</span>}</div>
      {children}
    </section>
  );
}

/** One line until it is opened. What is inside is built, and read from the hub, only then. */
export function Fold({ title, side, children }: { title: string; side?: string; children(): React.ReactNode }): React.JSX.Element {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <details className="go-panel-fold" onToggle={(event) => { if (event.target === event.currentTarget) setIsOpen(event.currentTarget.open); }}>
      <summary><span>{title}</span>{side === undefined ? null : <span>{side}</span>}</summary>
      {isOpen ? <div className="go-panel-fold-body">{children()}</div> : null}
    </details>
  );
}

export function ProgressBar({ done, total, label }: { done: number; total: number; label: string }): React.JSX.Element {
  return (
    <div className="go-plan-bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
      <span style={{ inlineSize: String(Math.round((done / Math.max(1, total)) * 100)) + "%" }} />
    </div>
  );
}

const DONE_SHOWN = 4;
const AHEAD_SHOWN = 3;
const MARKS: Record<Step["state"], { mark: string; words: string }> = {
  done: { mark: "✓", words: "сделано" }, now: { mark: "●", words: "в работе" }, ahead: { mark: "○", words: "впереди" },
};

function StepRows({ steps }: { steps: readonly Step[] }): React.JSX.Element {
  return (
    <ul className="go-panel-steps">
      {steps.map(({ key, title, state, note }) => (
        <li key={key} className={"go-panel-step-" + state}>
          <i role="img" aria-label={MARKS[state].words}>{MARKS[state].mark}</i>
          <span>{title}{note === undefined ? null : <small> — {note}</small>}</span>
        </li>
      ))}
    </ul>
  );
}

/** What is done, what is at work and what comes next. A long list keeps its ends folded, so that the present is in sight. */
export function StepList({ steps, one, few, many }: { steps: readonly Step[]; one: string; few: string; many: string }): React.JSX.Element | null {
  if (steps.length === 0) return null;
  const [done, now, ahead] = (["done", "now", "ahead"] as const).map((state) => steps.filter((step) => step.state === state)) as [Step[], Step[], Step[]];
  // To fold a single line away would take a line too.
  const earlier = done.length > DONE_SHOWN + 1 ? done.slice(0, -DONE_SHOWN) : [];
  const later = ahead.length > AHEAD_SHOWN + 1 ? ahead.slice(AHEAD_SHOWN) : [];
  return (
    <div className="go-panel-step-list">
      {earlier.length === 0 ? null : <details><summary>сделано раньше: {plural(earlier.length, one, few, many)}</summary><StepRows steps={earlier} /></details>}
      <StepRows steps={[...done.slice(earlier.length), ...now, ...ahead.slice(0, ahead.length - later.length)]} />
      {later.length === 0 ? null : <details><summary>и ещё {plural(later.length, one, few, many)} впереди</summary><StepRows steps={later} /></details>}
    </div>
  );
}

/** The same for a plan and for a run by itself. */
export function WorkCard({ title, steps, stepsAre, children, foot }: {
  title: string;
  steps: readonly Step[];
  /** What one of the steps is called: one, few, many. */
  stepsAre: readonly [string, string, string];
  children: React.ReactNode;
  foot: React.ReactNode;
}): React.JSX.Element {
  const [one, few, many] = stepsAre;
  const done = steps.filter(({ state }) => state === "done").length;
  return (
    <article className="go-panel-card" aria-label={title}>
      <header className="go-panel-title"><strong>{title}</strong>{steps.length === 0 ? null : <span>{done} из {steps.length}</span>}</header>
      {steps.length === 0 ? null : <ProgressBar done={done} total={steps.length} label={"Сделано " + String(done) + " из " + String(steps.length)} />}
      {children}
      <StepList steps={steps} one={one} few={few} many={many} />
      {foot}
    </article>
  );
}

/** One line that leads somewhere. */
export function WorkLine({ title, facts, onOpen }: { title: string; facts: string; onOpen: (() => void) | null }): React.JSX.Element {
  const text = <span><strong>{title}</strong><small>{facts}</small></span>;
  return onOpen === null ? <div className="go-panel-line">{text}</div>
    : <button type="button" className="go-panel-line" onClick={onOpen}>{text}<span aria-hidden="true">›</span></button>;
}
