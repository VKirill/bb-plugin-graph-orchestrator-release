import { type FormEvent, type ReactNode, useId, useState } from "react";
import { UrlLink, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import {
  cardAboutTextSchema, cardAddressSchema, type CardChange, type CardLink, type CardLinkKind, cardLinkKindSchema, type CardRule, type CardRuleKind, cardRuleKindSchema,
  cardRuleTextSchema, type ProjectCard,
} from "@/src/contracts/project-card-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { keepDrafts } from "@/src/shared/kept-drafts";
import { PanelGroup } from "./panel-parts";
import { CARD_REFUSALS, LINK_KIND_WORDS, originWords, RULE_KIND_WORDS } from "./project-card-words";
import type { ProjectPassport } from "./project-passport";
import { CARD_SEARCH_PROMPT, cleanupPrompt } from "../models/ready-requests";
import { shownAddress } from "./shown-address";
import { useAction } from "./target-data";

/** What is being typed. Null for a field that is not open. */
interface CardDraft {
  about: string | null;
  link: { address: string; kind: CardLinkKind | null } | null;
  rule: { text: string; kind: CardRuleKind } | null;
}
const cardDrafts = keepDrafts<CardDraft>({ blank: { about: null, link: null, rule: null } });

interface Looks { buttonClass: string; mainButtonClass: string }

/** `at` is what the press was about: a line of the card by its id, or one of the fields. */
type Send = (at: string, change: CardChange, done?: () => void) => void;

interface Changes {
  isBusy: boolean;
  send: Send;
  /** What was refused last, and why. */
  refused: { at: string; why: string } | null;
}

function useCardChanges(place: { projectId: string; workspaceRoot: string; hostId: string }, { passport, reading }: Pick<AboutProjectProps, "passport" | "reading">): Changes {
  const rpc = useRpc<typeof rpcContract>();
  const action = useAction("card", "Не удалось сохранить");
  const [at, setAt] = useState("");
  const send: Send = (about, change, done) => {
    setAt(about);
    void action.run(about, async () => {
      const answer = await reading.write(
        () => rpc.call("pmChangeProjectCard", { ...place, change }), (reply) => (reply.ok ? { ...passport, card: reply.card } : null),
      );
      if (!answer.ok) {
        // The card on the screen is an old one then.
        if (answer.reasonCode === "not_on_the_card") void reading.refresh();
        return { ok: false, error: CARD_REFUSALS[answer.reasonCode] };
      }
      done?.();
      return { ok: true, notice: "" };
    });
  };
  return { isBusy: action.busy !== null, send, refused: action.error === "" ? null : { at, why: action.error } };
}

function Refusal({ at, refused }: { at: string; refused: Changes["refused"] }): React.JSX.Element | null {
  return refused?.at === at ? <div className="go-sidebar-error" role="alert">{refused.why}</div> : null;
}

/** Said before anything is sent: nothing the owner wrote is cut. */
function tooLong(text: string, schema: z.ZodString): string | null {
  const most = schema.maxLength;
  const long = text.trim().length;
  return most === null || long <= most ? null : "Слишком длинно: можно не больше " + String(most) + " знаков, а сейчас " + String(long) + ".";
}

/** A field of the card with its two buttons. */
function CardForm({ at, text, schema, save, isBusy, refused, onSave, onCancel, buttonClass, mainButtonClass, children }: Looks & Pick<Changes, "isBusy" | "refused"> & {
  at: string;
  text: string;
  schema: z.ZodString;
  save: string;
  onSave(text: string): void;
  onCancel(): void;
  children: ReactNode;
}): React.JSX.Element {
  const problem = tooLong(text, schema);
  const isReady = !isBusy && problem === null && text.trim() !== "";
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (isReady) onSave(text.trim());
  };
  return (
    <form className="go-sidebar-form" onSubmit={submit}>
      {children}
      {problem === null ? <Refusal at={at} refused={refused} /> : <div className="go-sidebar-error" role="alert">{problem}</div>}
      <div className="go-plan-buttons">
        <button type="submit" className={mainButtonClass} disabled={!isReady}>{save}</button>
        <button type="button" className={buttonClass} disabled={isBusy} onClick={onCancel}>Отмена</button>
      </div>
    </form>
  );
}

function Quiet({ label, name, isBusy, onPress }: { label: string; name: string; isBusy: boolean; onPress(): void }): React.JSX.Element {
  return <button type="button" className="go-setup-quiet" aria-label={name} disabled={isBusy} onClick={onPress}>{label}</button>;
}

/** A part of the card with its name, and what can be added to it. */
function CardPart({ title, add, children }: { title: string; add: { name: string; isBusy: boolean; onPress(): void } | null; children: ReactNode }): React.JSX.Element {
  return (
    <div className="go-about-part">
      <div className="go-panel-group-head">
        <h4>{title}</h4>
        {add === null ? null : <button type="button" aria-label={"+ добавить " + add.name} disabled={add.isBusy} onClick={add.onPress}>+ добавить</button>}
      </div>
      {children}
    </div>
  );
}

function LinkRow({ link, isBusy, send, refused }: Changes & { link: CardLink }): React.JSX.Element {
  const address = shownAddress(link.url);
  return (
    <li>
      <div>
        <small>{link.label ?? LINK_KIND_WORDS[link.kind]}</small>
        <UrlLink href={link.url}>{address}</UrlLink>
        {link.isNew ? <small className="go-about-new"><span>нашёл агент</span> <Quiet label="верно" name={"Верно: " + address} isBusy={isBusy} onPress={() => send(link.id, { do: "keep", id: link.id })} /></small> : null}
        <Refusal at={link.id} refused={refused} />
      </div>
      <Quiet label="убрать" name={"Убрать: " + address} isBusy={isBusy} onPress={() => send(link.id, { do: "remove", id: link.id })} />
    </li>
  );
}

/** A rule that was just taken off and may still stand in a file. `at` is its place among the lines of its group. */
interface LeftInFiles { rule: CardRule; at: number }

/** Not the id alone: a rule that is gone when it is pressed stands among the folded ones by then, and nobody would see why. */
const backOf = ({ id }: Pick<CardRule, "id">): string => "back:" + id;

function withLeft(rules: readonly CardRule[], left: readonly LeftInFiles[]): (CardRule | LeftInFiles)[] {
  const lines: (CardRule | LeftInFiles)[] = [...rules];
  for (const one of left) lines.splice(one.at, 0, one);
  return lines;
}

/** Who made it up or said it, and the file it was found in. */
function Origin({ rule, now }: { rule: CardRule; now: number }): React.JSX.Element {
  return (
    <small>
      {rule.state === "proposed" ? RULE_KIND_WORDS[rule.kind] + " · " : ""}{originWords(rule, now)}
      {rule.state === "proposed" && rule.origin.file !== null ? <> · <code className="go-mono">{rule.origin.file}</code></> : null}
    </small>
  );
}

function Rules({ title, says, lines, buttonClass, isBusy, send, refused, onAsk, onLeft, onAsked }: Changes & Pick<Looks, "buttonClass"> & {
  title: string;
  says?: string;
  lines: readonly (CardRule | LeftInFiles)[];
  onAsk: ((prompt: string) => void) | null;
  onLeft(left: LeftInFiles): void;
  onAsked(left: LeftInFiles): void;
}): React.JSX.Element | null {
  const id = useId();
  if (lines.length === 0) return null;
  return (
    <div role="group" aria-labelledby={id} className={says === undefined ? "go-about-rules" : "go-about-rules go-about-proposed"}>
      <strong id={id}>{title}</strong>
      {says === undefined ? null : <p>{says}</p>}
      <ul className="go-about-rows">
        {lines.map((line, at) => {
          if ("rule" in line) {
            const { rule } = line;
            return (
              <li key={"left:" + rule.id}>
                <div>
                  <small>{rule.text}</small>
                  <p>{rule.state === "holds" ? "Правило больше не действует." : "Предложение убрано."} В файлах оно ещё может остаться.</p>
                  {onAsk === null ? null : (
                    <button type="button" className={buttonClass} aria-label={"Вычистить из файлов: " + rule.text} onClick={() => { onAsk(cleanupPrompt(rule)); onAsked(line); }}>
                      Вычистить из файлов
                    </button>
                  )}
                </div>
              </li>
            );
          }
          const remove = (): void => send(line.id, { do: "remove", id: line.id }, () => { if (line.origin.file !== null) onLeft({ rule: line, at }); });
          const keep = (): void => send(line.id, { do: "keep", id: line.id });
          return (
            <li key={line.id}>
              <div>
                <span>{line.text}</span>
                <Origin rule={line} now={Date.now()} />
                <Refusal at={line.id} refused={refused} />
                {line.state === "holds" ? null : (
                  <div className="go-plan-buttons">
                    <button type="button" className={buttonClass} aria-label={"Оставить: " + line.text} disabled={isBusy} onClick={keep}>Оставить</button>
                    <button type="button" className={buttonClass} aria-label={"Убрать: " + line.text} disabled={isBusy} onClick={remove}>Убрать</button>
                  </div>
                )}
              </div>
              {line.state === "holds" ? <Quiet label="убрать" name={"Убрать: " + line.text} isBusy={isBusy} onPress={remove} /> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** What the owner took off, folded away, to bring back what was meant to stay. */
function TakenOff({ title, lines, isBusy, send, refused }: Changes & { title: string; lines: readonly { id: string; text: string }[] }): React.JSX.Element | null {
  return lines.length === 0 ? null : (
    <details className="go-setup-rest">
      <summary>{title}: {lines.length}</summary>
      <ul>
        {lines.map((line) => (
          <li key={line.id}>
            {line.text} <Quiet label="вернуть" name={"Вернуть: " + line.text} isBusy={isBusy} onPress={() => send(backOf(line), { do: "bring_back", id: line.id })} />
            <Refusal at={backOf(line)} refused={refused} />
          </li>
        ))}
      </ul>
    </details>
  );
}

function Card({ passport, card, place, reading, onAsk, buttonClass, mainButtonClass, children }: AboutProjectProps & {
  card: ProjectCard;
  place: { projectId: string; workspaceRoot: string; hostId: string };
}): React.JSX.Element {
  const id = useId();
  const key = JSON.stringify(place);
  const draft = cardDrafts.useDraft(key);
  const put = (part: Partial<CardDraft>): void => cardDrafts.keep(key, { ...cardDrafts.of(key), ...part });
  const changes = useCardChanges(place, { passport, reading });
  const { isBusy, send, refused } = changes;
  const { link: newLink, rule: newRule } = draft;
  const [left, setLeft] = useState<readonly LeftInFiles[]>([]);
  const looks = { buttonClass, mainButtonClass };

  const { about, links, rules, takenBack, removedLinks } = card;
  // One that came back is on the card itself.
  const gone = left.filter(({ rule }) => rules.every((one) => one.id !== rule.id));
  const proposed = rules.filter(({ state }) => state === "proposed");
  const goneProposals = gone.filter(({ rule }) => rule.state === "proposed");
  const ofRules = {
    ...changes, buttonClass, onLeft: (one: LeftInFiles) => setLeft((now) => [...now, one]), onAsked: (one: LeftInFiles) => setLeft((now) => now.filter((other) => other !== one)),
    onAsk: onAsk === null ? null : (prompt: string) => onAsk(prompt, { autoSubmit: true }),
  };
  const isOnScreen = (at: string): boolean => [
    ...(draft.about === null ? [] : ["about"]), ...(newLink === null ? [] : ["link"]), ...(newRule === null ? [] : ["rule"]), ...[...links, ...rules].map((one) => one.id), ...[...takenBack, ...removedLinks].map(backOf),
  ].includes(at);

  return (
    <PanelGroup
      title="О проекте"
      side={draft.about === null ? <button type="button" disabled={isBusy} onClick={() => put({ about: about ?? "" })}>{about === null ? "написать" : "изменить"}</button> : undefined}
    >
      <div className="go-panel-card">
        {refused === null || isOnScreen(refused.at) ? null : <Refusal at={refused.at} refused={refused} />}
        {draft.about !== null ? (
          <CardForm
            at="about" text={draft.about} schema={cardAboutTextSchema} save="Сохранить" isBusy={isBusy} refused={refused} {...looks} onCancel={() => put({ about: null })}
            onSave={(text) => send("about", { do: "write_about", text }, () => { if (cardDrafts.of(key).about?.trim() === text) put({ about: null }); })}
          >
            <label htmlFor={id + "-about"}>Что это за проект</label>
            <textarea id={id + "-about"} rows={4} value={draft.about} onChange={(event) => put({ about: event.target.value })} />
          </CardForm>
        ) : about === null
          ? <p className="go-sidebar-muted">Пока не написано, что это за проект. Хватит одной-двух фраз своими словами.</p>
          : <p>{about}</p>}
        {passport.inheritedFrom === null || !passport.wikiPaths.productMap.startsWith("../") ? null : (
          <p className="go-sidebar-muted">Карточка общая для всей программы в папке <code className="go-mono">{passport.inheritedFrom}</code>, а эта папка её часть.</p>
        )}

        <CardPart title="Ссылки" add={newLink !== null ? null : { name: "ссылку", isBusy, onPress: () => put({ link: { address: "", kind: null } }) }}>
          {newLink === null ? null : (
            <CardForm
              at="link" text={newLink.address} schema={cardAddressSchema} save="Добавить" isBusy={isBusy} refused={refused} {...looks} onCancel={() => put({ link: null })}
              onSave={(address) => send("link", { do: "add_link", address, ...(newLink.kind === null ? {} : { kind: newLink.kind }) },
                () => { if (cardDrafts.of(key).link?.address.trim() === address) put({ link: null }); })}
            >
              <label htmlFor={id + "-address"}>Адрес</label>
              <input
                id={id + "-address"} type="text" inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="site.ru или @my_bot"
                value={newLink.address} onChange={(event) => put({ link: { ...newLink, address: event.target.value } })}
              />
              <label htmlFor={id + "-link-kind"}>Что это</label>
              <select
                id={id + "-link-kind"} value={newLink.kind ?? ""}
                onChange={(event) => put({ link: { ...newLink, kind: cardLinkKindSchema.nullable().catch(null).parse(event.target.value) } })}
              >
                <option value="">Определить самому</option>
                {cardLinkKindSchema.options.map((kind) => <option key={kind} value={kind}>{LINK_KIND_WORDS[kind]}</option>)}
              </select>
            </CardForm>
          )}
          {links.length > 0 ? <ul className="go-about-rows">{links.map((link) => <LinkRow key={link.id} link={link} {...changes} />)}</ul>
            : newLink !== null ? null : <p className="go-sidebar-muted">Ссылок пока нет. Здесь удобно держать под рукой адреса сайта, бота и канала.</p>}
          <TakenOff title="Убранные ссылки" lines={removedLinks.map(({ id: of, url }) => ({ id: of, text: shownAddress(url) }))} {...changes} />
        </CardPart>

        <CardPart title="Правила" add={newRule !== null ? null : { name: "правило", isBusy, onPress: () => put({ rule: { text: "", kind: "never" } }) }}>
          {newRule === null ? null : (
            <CardForm
              at="rule" text={newRule.text} schema={cardRuleTextSchema} save="Добавить" isBusy={isBusy} refused={refused} {...looks} onCancel={() => put({ rule: null })}
              onSave={(text) => send("rule", { do: "add_rule", kind: newRule.kind, text }, () => { if (cardDrafts.of(key).rule?.text.trim() === text) put({ rule: null }); })}
            >
              <label htmlFor={id + "-rule"}>Правило</label>
              <textarea
                id={id + "-rule"} rows={2} placeholder="Одним предложением" value={newRule.text}
                onChange={(event) => put({ rule: { ...newRule, text: event.target.value } })}
              />
              <label htmlFor={id + "-rule-kind"}>Как понимать</label>
              <select
                id={id + "-rule-kind"} value={newRule.kind}
                onChange={(event) => put({ rule: { ...newRule, kind: cardRuleKindSchema.catch("never").parse(event.target.value) } })}
              >
                {cardRuleKindSchema.options.map((kind) => <option key={kind} value={kind}>{RULE_KIND_WORDS[kind]}</option>)}
              </select>
            </CardForm>
          )}
          <Rules
            title="Предлагает агент" says="Эти правила никого не останавливают, пока вы их не оставите." lines={withLeft(proposed, goneProposals)} {...ofRules}
          />
          {cardRuleKindSchema.options.map((kind) => (
            <Rules
              key={kind} title={RULE_KIND_WORDS[kind]} {...ofRules}
              lines={withLeft(rules.filter((rule) => rule.state === "holds" && rule.kind === kind), gone.filter(({ rule }) => rule.state === "holds" && rule.kind === kind))}
            />
          ))}
          {rules.length + gone.length > 0 || newRule !== null ? null : (
            <p className="go-sidebar-muted">Правил пока нет, и это нормально. Здесь будет то, чего агентам делать нельзя или о чём сначала нужно спросить вас.</p>
          )}
          <TakenOff title="Снятые правила" lines={takenBack} {...changes} />
        </CardPart>

        {onAsk === null || (links.length > 0 && rules.length > 0) ? null : (
          <button type="button" className={buttonClass} onClick={() => onAsk(CARD_SEARCH_PROMPT)}>Поискать в проекте</button>
        )}
        {children}
      </div>
    </PanelGroup>
  );
}

interface AboutProjectProps extends Looks {
  passport: PmGetProjectPassportOutput;
  reading: Pick<ProjectPassport, "write" | "refresh">;
  /** Writes a request into the chat. Null where there is none to write into. */
  onAsk: ((prompt: string, options?: { autoSubmit?: boolean }) => void) | null;
  /** What else is known about the project, below its card. */
  children: ReactNode;
}

/** What the project is, where it is found and what the owner allows, for the owner to read and correct. */
export function AboutProject(props: AboutProjectProps): React.JSX.Element {
  const { card, projectId, workspaceRoot, hostId } = props.passport;
  if (card === null || workspaceRoot === null || hostId === null) return <PanelGroup title="О проекте"><div className="go-panel-card">{props.children}</div></PanelGroup>;
  const place = { projectId, workspaceRoot, hostId };
  // What is under way for one folder has nothing to say about another one.
  return <Card key={JSON.stringify(place)} {...props} card={card} place={place} />;
}
