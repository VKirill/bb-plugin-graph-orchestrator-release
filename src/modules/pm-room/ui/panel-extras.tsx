import { useCallback, useId, useState } from "react";
import { experimental_Icon as BbIcon, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "@/src/contracts/rpc";
import { refusalWords } from "./run-words";
import { useAction, useTargetData } from "./target-data";

/** The corrections and the praise of the owner from their chats. What they accept, agents follow. */
export function MorningDigest(props: { projectId: string | null }): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const reading = useTargetData("digest", "", () => rpc.call("dreamerGetDigest", { limit: 6 }), "Не удалось загрузить сводку");
  const { data: digest, refresh } = reading;
  const action = useAction(props.projectId, "Не удалось выполнить действие");

  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if ((payload as { type?: unknown } | null)?.type === "dreamer.digest.updated") void refresh();
  }, [refresh]));

  const runDreamNow = (): void => {
    void action.run("dream", async () => {
      const { run, newProposals } = await rpc.call("dreamerRunNow", {
        trigger: "manual",
        ...(props.projectId === null ? {} : { projectId: props.projectId }),
        lookbackHours: 48,
        maxThreads: 25,
      });
      return { ok: true, notice: run.summary + " · новых предложений: " + String(newProposals.length) };
    }).then(refresh);
  };

  const decide = (proposalId: string, decision: "accept" | "reject"): void => {
    void action.run(proposalId, async () => {
      const answer = await rpc.call("dreamerDecideProposal", { proposalId, decision });
      return answer.ok
        ? { ok: true, notice: decision === "accept" ? "Предложение принято и применено." : "Предложение отклонено." }
        : { ok: false, error: refusalWords(answer) };
    }).then(refresh);
  };

  const pending = (digest?.proposals ?? []).filter((item) => item.status === "pending").slice(0, 4);

  return (
    <>
      <p className="go-sidebar-muted">Ваши правки и похвалы из чатов. Принятое агенты будут учитывать.</p>
      {digest?.latestRun ? <p className="go-sidebar-muted">{digest.latestRun.summary}</p> : null}
      {action.notice !== "" ? <p className="go-sidebar-notice" role="status">{action.notice}</p> : null}
      {action.error !== "" ? <div className="go-sidebar-error" role="alert">{action.error}</div> : null}
      {digest === null ? <p className="go-sidebar-muted">{reading.error === "" ? "Загружаем сводку…" : reading.error}</p> : pending.length === 0 ? (
        <p className="go-sidebar-muted">Новых предложений пока нет. Разбор идёт автоматически в 03:00.</p>
      ) : (
        <div className="go-sidebar-stack">
          {pending.map((item) => (
            <article className="go-sidebar-work-card" key={item.proposalId}>
              <div className="go-sidebar-work-head">
                <div>
                  <strong>{item.title}</strong>
                  <span>{item.summary}</span>
                </div>
              </div>
              <div className="go-sidebar-work-btns">
                <button
                  type="button"
                  className="go-sidebar-small-btn"
                  disabled={action.busy !== null}
                  onClick={() => decide(item.proposalId, "accept")}
                >
                  Принять
                </button>
                <button
                  type="button"
                  className="go-sidebar-small-btn"
                  disabled={action.busy !== null}
                  onClick={() => decide(item.proposalId, "reject")}
                >
                  Отклонить
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
      <button type="button" className="go-sidebar-secondary-btn" disabled={action.busy !== null} onClick={runDreamNow}>
        <BbIcon name="Sparkles" className="go-sidebar-inline-icon" aria-hidden="true" />
        <span>{action.busy === "dream" ? "Разбираем чаты…" : "Разобрать чаты сейчас"}</span>
      </button>
    </>
  );
}

/** The ways of working an agent may choose from, and the form for a new one. */
export function Playbooks(): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const reading = useTargetData("playbooks", "", () => rpc.call("playbookList", { status: "active" }), "Не удалось загрузить сценарии");
  const { refresh } = reading;
  const playbooks = reading.data ?? [];
  const action = useAction("playbooks", "Не удалось сохранить сценарий");
  const idBase = useId();
  const [creating, setCreating] = useState(false);
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  const [domain, setDomain] = useState("marketing");

  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if ((payload as { type?: unknown } | null)?.type === "playbooks.updated") void refresh();
  }, [refresh]));

  const createCustom = (): void => {
    void action.run("create", async () => {
      const cleanSlug = slug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
      const cleanTitle = title.trim();
      if (cleanSlug.length < 2 || cleanTitle === "") {
        return { ok: false, error: "Укажите латинский код (например, reels-pack) и название." };
      }
      // Saving replaces a scenario with the same code, a built-in one too. Switched-off ones hold their code as well.
      const taken = (await rpc.call("playbookList", {})).find((playbook) => playbook.slug === cleanSlug);
      if (taken !== undefined) {
        return { ok: false, error: "Код " + cleanSlug + " уже занят сценарием «" + taken.title + "». Придумайте другой." };
      }
      await rpc.call("playbookUpsert", {
        slug: cleanSlug,
        title: cleanTitle,
        description: "Пользовательский сценарий для направления " + domain + ".",
        domain: domain.trim() || "general",
        routeKind: "docs",
        baseWorkType: "content-post",
        triggerKeywords: [cleanSlug, domain.trim() || "general"],
        source: "owner",
        status: "active",
        stages: [
          {
            stageId: "execute",
            label: "Выполнение",
            role: "docs-writer",
            modelRole: "content-writer",
            promptTemplate: "Follow the custom playbook " + cleanTitle + " cleanly.",
            requiredSkills: [],
            gates: ["voice_review"],
          },
        ],
      });
      setSlug("");
      setTitle("");
      setCreating(false);
      return { ok: true, notice: "Сценарий «" + cleanTitle + "» добавлен." };
    }).then(refresh);
  };

  return (
    <>
      <p className="go-sidebar-muted">Открытый реестр маршрутов без лимита.</p>
      {action.notice !== "" ? <p className="go-sidebar-notice" role="status">{action.notice}</p> : null}
      {action.error !== "" ? <div className="go-sidebar-error" role="alert">{action.error}</div> : null}
      {reading.error !== "" ? <p className="go-sidebar-muted">{reading.error}</p> : null}
      <div className="go-sidebar-model-table">
        {playbooks.slice(0, 8).map((pb) => (
          <div className="go-sidebar-model-row" key={pb.playbookId}>
            <div className="go-sidebar-model-head">
              <div>
                <strong>{pb.title}</strong>
                <span>{pb.slug} · {pb.domain}</span>
              </div>
              <span className="go-sidebar-chip">{pb.stages.length} ш.</span>
            </div>
          </div>
        ))}
      </div>
      {creating ? (
        <div className="go-sidebar-form">
          <label htmlFor={idBase + "-slug"}>Код латиницей</label>
          <input id={idBase + "-slug"} type="text" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="reels-pack" />
          <label htmlFor={idBase + "-title"}>Название сценария</label>
          <input id={idBase + "-title"} type="text" value={title} onChange={(e) => setTitle(e.target.value)} />
          <label htmlFor={idBase + "-domain"}>Направление</label>
          <input id={idBase + "-domain"} type="text" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="marketing" />
          <div className="go-sidebar-work-btns">
            <button type="button" className="go-sidebar-primary-btn" disabled={action.busy !== null} onClick={createCustom}>
              {action.busy !== null ? "Сохраняем…" : "Сохранить"}
            </button>
            <button type="button" className="go-sidebar-small-btn" onClick={() => setCreating(false)}>
              Отмена
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="go-sidebar-secondary-btn" onClick={() => setCreating(true)}>
          + Добавить сценарий
        </button>
      )}
    </>
  );
}
